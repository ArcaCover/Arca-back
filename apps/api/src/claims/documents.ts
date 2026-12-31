import { randomUUID } from 'node:crypto';
import { can, ClaimDocumentFields, type ClaimDocumentLink, type ClaimDocumentReceipt, type ClaimState, type Permission,
  type Role } from '@arca/contracts';
import { WindowLimiter } from '../http/rate-limit.js';
import type { AppUser } from '../webapp/auth.js';
import { asUuid } from '../webapp/common.js';
import { fail, WebappFailure } from '../webapp/failure.js';
import { claimsConfig } from './config.js';
import { refuse } from './failure.js';
import { documentName, sniff } from './file-type.js';
import { isOpen } from './machine.js';
import type { ClaimsDeps } from './services.js';
import { ClaimDocumentLimit, ClaimMoveRefused, documentCap, type ClaimBundle, type ClaimDocumentRecord } from './types.js';

// Per process, like every limit of the webapp (DN-13 §7.4). Each upload holds its file in memory, so few go at once: one for each side
// of an organization, and never all of them for the firms, so one is always left for ARCA.
const UPLOADS_AT_ONCE = 3;
const FIRM_UPLOADS_AT_ONCE = 2;
const UPLOADS_PER_HOUR = 30;
const HOUR_MS = 3_600_000;
const BUSY_RETRY_SECONDS = 10;
/** Without a byte for this long, an upload ends and leaves its place. */
const IDLE_MS = 30_000;
/** What a form weighs beside its file. With the largest file it stays under the 21 MB the proxy lets through (deploy/Caddyfile). */
export const FORM_OVERHEAD_BYTES = 16 * 1024;
const PURGED_PER_RUN = 100;
/** Where the firm itself brings a demand: its report, or the conversion of a circumstance. Later ones reach ARCA, which records them. */
const FIRM_DEMAND: readonly ClaimState[] = ['draft', 'circumstance_noted'];

type Uploader = { type: 'insured' | 'operations'; userId: string };
const nameOf = (error: unknown) => error instanceof Error ? error.name : 'unknown error';
const tooLarge = (max: number) => refuse('claim_file_too_large', `A file can be up to ${Math.floor(max / 1024 / 1024)} MB`);
const badForm = () => fail('invalid_request', 'Send one file, with its purpose, as a form');
const busy = (message: string) => new WebappFailure('rate_limited', message, BUSY_RETRY_SECONDS);
const notNow = () => refuse('claim_move_refused', 'This claim does not take this document now');

/** The files of a claim (DN-15 §7). The upload reads the request itself: the size is cut while the body arrives, not after. */
export class ClaimDocumentsService {
  private readonly limiter: WindowLimiter;
  /** Who is sending a file now, by side and organization. */
  private readonly arriving = new Set<string>();
  constructor(protected readonly deps: ClaimsDeps) { this.limiter = new WindowLimiter(HOUR_MS, deps.clock); }
  /** How many are arriving now. */
  get uploading() { return this.arriving.size; }
  /** Forgets the uploads of the last hour. The debug reset uses it; production never calls it. */
  clearLimits(): void { this.limiter.clear(); }

  async uploadAsFirm(user: AppUser, orgId: string, claimId: string, request: Request): Promise<ClaimDocumentReceipt> {
    const { role, bundle } = await this.firmClaim(user, orgId, claimId, 'claims.contribute');
    const noDemand = !can(role, 'claims.open') ? fail('forbidden', 'Your role only answers what ARCA asks for')
      : FIRM_DEMAND.includes(bundle.claim.state) ? null : notNow();
    return this.upload({ type: 'insured', userId: user.userId }, bundle, noDemand, request);
  }
  async uploadAsStaff(user: AppUser, claimId: string, request: Request): Promise<ClaimDocumentReceipt> {
    const { claim } = await this.deps.staff.requireContent(user, claimId);
    return this.upload({ type: 'operations', userId: user.userId }, await this.bundleOf(claim.id), isOpen(claim.state) ? null : notNow(), request);
  }

  async removeAsFirm(user: AppUser, orgId: string, claimId: string, documentId: string): Promise<void> {
    const { bundle } = await this.firmClaim(user, orgId, claimId, 'claims.open');
    const id = asUuid(documentId);
    let removed: ClaimDocumentRecord | null;
    try { removed = id ? await this.deps.claims.removeDraftDocument(bundle.claim.id, id) : null; } catch (error) {
      if (error instanceof ClaimMoveRefused) throw refuse('claim_move_refused', 'A document can be removed only before the report is sent');
      throw error;
    }
    if (!removed) throw fail('not_found', 'Document not found');
    await this.discard(removed.object_path);
  }

  async linkAsFirm(user: AppUser, orgId: string, claimId: string, documentId: string): Promise<ClaimDocumentLink> {
    const { bundle } = await this.firmClaim(user, orgId, claimId, 'claims.read_detail');
    return this.link({ type: 'insured', userId: user.userId }, bundle, documentId);
  }
  async linkAsStaff(user: AppUser, claimId: string, documentId: string): Promise<ClaimDocumentLink> {
    const { claim } = await this.deps.staff.requireContent(user, claimId);
    return this.link({ type: 'operations', userId: user.userId }, await this.bundleOf(claim.id), documentId);
  }

  /**
   * The files whose retention period is over: the file goes, the row stays. Zero, always, without a period. The file goes first, so a
   * run cut between the two does it again; a file that fails waits for the next run.
   */
  async purgeExpired(now: number): Promise<number> {
    const { claims, documents, retentionDays } = this.deps;
    if (retentionDays === null) return 0;
    let purged = 0;
    for (const { document } of await claims.documentsOfClosedBefore(new Date(now - retentionDays * 24 * HOUR_MS).toISOString(), PURGED_PER_RUN)) {
      try {
        await documents.remove(document.object_path);
        await claims.markDocumentPurged(document.id, new Date(now).toISOString());
        purged += 1;
      } catch (error) { console.error(`[claims] document ${document.id} not purged (${nameOf(error)})`); }
    }
    return purged;
  }

  /** The firm's claim, for a role with the permission. One that was never sent is only of those who report. */
  private async firmClaim(user: AppUser, orgId: string, claimId: string, permission: Permission): Promise<{ role: Role; bundle: ClaimBundle }> {
    const { org, role } = await this.deps.orgAccess.authorize(user, orgId, permission, { payment: false });
    const id = asUuid(claimId);
    const bundle = id && await this.deps.claims.bundle(id);
    if (!bundle || bundle.claim.org_id !== org.id || (bundle.claim.case_seq === null && !can(role, 'claims.open'))) {
      throw fail('not_found', 'Claim not found');
    }
    return { role, bundle };
  }
  private async bundleOf(claimId: string): Promise<ClaimBundle> {
    const bundle = await this.deps.claims.bundle(claimId);
    if (!bundle) throw fail('not_found', 'Claim not found');
    return bundle;
  }

  /** `noDemand`: why this person cannot bring a demand now, or null. What the claim cannot take at all is refused before its body is read. */
  private async upload(by: Uploader, { claim, requests }: ClaimBundle, noDemand: WebappFailure | null,
    request: Request): Promise<ClaimDocumentReceipt> {
    const asked = requests.find(row => row.status === 'open')?.items.filter(item => item.kind === 'document').map(item => item.id) ?? [];
    if (noDemand && !asked.length) throw notNow();
    const config = claimsConfig(claim.config_version);
    const max = config.documentMaxBytes;
    if (Number(request.headers.get('content-length')) > max + FORM_OVERHEAD_BYTES) throw tooLarge(max);
    // The firm and ARCA count apart, at once and in the hour: neither can leave the other without uploads.
    const sender = `${by.type}:${claim.org_id}`;
    if (this.arriving.has(sender)) throw busy('Another file is still arriving; try again when it is done');
    const firms = [...this.arriving].filter(key => key.startsWith('insured:')).length;
    if (this.arriving.size >= UPLOADS_AT_ONCE || (by.type === 'insured' && firms >= FIRM_UPLOADS_AT_ONCE)) {
      throw busy('Other files are arriving; try again in a moment');
    }
    const { allowed, retryAfter } = this.limiter.check([[sender, UPLOADS_PER_HOUR]]);
    if (!allowed) throw new WebappFailure('rate_limited', 'Too many files in the last hour; try again later', retryAfter);
    this.arriving.add(sender);
    try {
      const { fields, file } = await readForm(request, max);
      if (fields.purpose === 'demand' && noDemand) throw noDemand;
      const itemId = fields.purpose === 'info' ? fields.itemId.toLowerCase() : null;
      if (itemId && !asked.includes(itemId)) throw notNow();
      if (file.size > max) throw tooLarge(max);
      const bytes = new Uint8Array(await file.arrayBuffer());
      const type = sniff(bytes);
      if (!type) throw refuse('claim_file_type', bytes.length ? 'Send a PDF, a DOCX, a JPEG or a PNG' : 'The file is empty');
      const document: ClaimDocumentRecord = { id: randomUUID(), claim_id: claim.id, purpose: fields.purpose, item_id: itemId,
        name: documentName(file.name, type), content_type: type, size_bytes: bytes.length, object_path: randomUUID(),
        uploaded_at: new Date(this.deps.clock()).toISOString(), uploaded_by: by.userId, uploaded_by_type: by.type, purged_at: null };
      await this.store(document, bytes, config.documentsMax);
      return { id: document.id, name: document.name, contentType: type, sizeBytes: bytes.length, uploadedAt: document.uploaded_at };
    } finally { this.arriving.delete(sender); }
  }
  /** The file first and its row after, so a row always has its file. Without a row, the file goes. */
  private async store(document: ClaimDocumentRecord, bytes: Uint8Array, limit: number): Promise<void> {
    try {
      await this.deps.documents.put(document.object_path, bytes, document.content_type);
      await this.deps.claims.addDocument(document, limit);
    } catch (error) {
      const refused = error instanceof ClaimDocumentLimit || error instanceof ClaimMoveRefused;
      // An answer lost on its way may have left the row written, and then its file stays. Not knowing, the file stays too.
      const stored = refused ? false : await this.deps.claims.bundle(document.claim_id)
        .then(bundle => bundle!.documents.some(row => row.id === document.id), () => null);
      if (stored) return;
      if (stored === false) await this.discard(document.object_path);
      else console.error(`[claims] file ${document.object_path} may have no document`);
      if (error instanceof ClaimDocumentLimit) throw refuse('claim_file_limit', `There can be up to ${documentCap(document, limit)} files here`
        + (document.purpose === 'info' ? ', with a place kept for each document still missing' : ''));
      throw refused ? notNow() : error;
    }
  }
  /** A file no row names. What failed already has its answer, so one left behind is only said in the log. */
  private async discard(path: string): Promise<void> {
    try { await this.deps.documents.remove(path); } catch (error) { console.error(`[claims] file ${path} left behind (${nameOf(error)})`); }
  }

  /** The access is written before the link exists: with no row there is no link. */
  private async link(by: Uploader, { claim, documents }: ClaimBundle, documentId: string): Promise<ClaimDocumentLink> {
    const document = documents.find(row => row.id === asUuid(documentId));
    if (!document) throw fail('not_found', 'Document not found');
    if (document.purged_at !== null) throw fail('gone', 'This file was removed at the end of its retention period');
    const seconds = claimsConfig(claim.config_version).documentLinkSeconds, now = this.deps.clock();
    await this.deps.claims.logDocumentAccess({ id: randomUUID(), claim_id: claim.id, document_id: document.id, user_id: by.userId,
      actor_type: by.type, at: new Date(now).toISOString() });
    return { url: await this.deps.documents.link(document.object_path, document.name, seconds),
      expiresAt: new Date(now + seconds * 1000).toISOString() };
  }
}

/** The form of an upload. Its body is counted as it arrives and dropped at the limit, whatever size it declared. */
async function readForm(request: Request, max: number): Promise<{ fields: ClaimDocumentFields; file: File }> {
  const type = request.headers.get('content-type') ?? '';
  const reader = /^multipart\/form-data\b/i.test(type) ? request.body?.getReader() : undefined;
  if (!reader) throw badForm();
  const chunks: Uint8Array[] = [];
  const stop = () => { void reader.cancel().catch(() => {}); };
  let silent = false;
  // Cancelling ends the read that waits.
  const idle = setTimeout(() => { silent = true; stop(); }, IDLE_MS);
  try {
    for (let size = 0; ;) {
      // A connection that drops has nobody left to answer.
      const { done, value } = await reader.read().catch(() => { throw badForm(); });
      if (silent) throw fail('invalid_request', 'The file stopped arriving; send it again');
      if (done) break;
      idle.refresh();
      size += value.byteLength;
      if (size > max + FORM_OVERHEAD_BYTES) {
        stop();
        throw tooLarge(max);
      }
      chunks.push(value);
    }
  } finally { clearTimeout(idle); }
  const form = await new Response(Buffer.concat(chunks), { headers: { 'Content-Type': type } }).formData().catch(() => { throw badForm(); });
  const { file, ...rest } = Object.fromEntries(form.entries());
  const fields = ClaimDocumentFields.safeParse(rest);
  if (!(file instanceof File) || !fields.success || [...form.keys()].length !== Object.keys(rest).length + 1) throw badForm();
  return { fields: fields.data, file };
}
