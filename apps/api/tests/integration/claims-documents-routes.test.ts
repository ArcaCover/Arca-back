import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLAIM_FILE_MAX_BYTES, CLAIM_FILES_MAX, ClaimDocumentLink, ClaimDocumentReceipt, EMPTY_FNOL, type ClaimInfoKind } from '@arca/contracts';
import { CLAIMS_CONFIG } from '../../src/claims/config.js';
import { movePatch, policyForReport, submission } from '../../src/claims/lifecycle.js';
import { ARCA_DEMAND_FILES_MAX, ClaimDocumentLimit, type ClaimRecord } from '../../src/claims/types.js';
import { claimsHarness, fullReport, type ClaimsHarness, type Firm, type Person } from '../fixtures/claims.js';

afterEach(() => { vi.restoreAllMocks(); });
const HOUR = 3_600_000;
const PDF = '%PDF-1.7 the demand';

/** A draft of the firm, straight in the store: what is under test here is its files, not how it is reported. */
async function draft(h: ClaimsHarness, firm: Firm): Promise<ClaimRecord> {
  const at = h.at();
  return h.repository.create({ id: randomUUID(), org_id: firm.orgId, state: 'draft', config_version: CLAIMS_CONFIG.version, revision: 1,
    firm_revision: 1, created_by: firm.owner.user.userId, created_at: at, updated_at: at, report: EMPTY_FNOL, case_seq: null, case_number: null,
    reported_at: null, policy_id: null, policy_number: null, policy_effective_from: null, policy_effective_to: null, policy_limit_cents: null,
    insured_name: null, days_since_awareness: null, late_notice: false, out_of_period: false, reporting_ends_on: null, converted_at: null,
    urgent: false, on_hold_since: null, assigned_to: null, confirmed_category: null,
    narrative: { incidentDescription: '', aiOutputDescription: '', aiHowUsed: '', harmDescription: '', affectedMatterRef: '' },
    coverage: { inForce: null, withinPeriod: null, withinRetro: null, triggered: [], reservationOfRights: false }, reserve_cents: null,
    investigation: { causation: { system: '', input: '', output: '', howUsed: '', reviewProcess: '', linkToHarm: '' }, forensicVendor: null },
    response: { arcaControlsDefense: false, counselAssigned: null, approvedCosts: [] }, settlement: null, payable: null, outcome: null,
    loss_lessons: null, resolved_at: null, closed_at: null, closes_on: null, review_reason: null, review_requested_at: null,
    human_contact_due_at: null, coverage_due_at: null, coverage_paused_at: null, last_update_at: at });
}
async function sent(h: ClaimsHarness, firm: Firm, demand = true): Promise<ClaimRecord> {
  const claim = await draft(h, firm);
  if (demand) await h.attach(claim.id, firm.owner);
  const report = fullReport(demand ? {} : { demand: { exists: false, kind: null, receivedDate: null } });
  return h.repository.apply({ claimId: claim.id, revision: claim.firm_revision, at: h.at(), actor: { type: 'insured', userId: firm.owner.user.userId },
    ...submission(claim, report, policyForReport(h.policies, '2027-01-15')!, 'Smith & Co', h.clock()) });
}
/** ARCA asks, with one item of each kind. */
async function asked(h: ClaimsHarness, claim: ClaimRecord, lead: Person) {
  const item = (kind: ClaimInfoKind) => ({ id: randomUUID(), kind, prompt: `A ${kind}` });
  const written = item('answer'), document = item('document');
  const request = { id: randomUUID(), due_date: '2027-02-01', items: [written, document] };
  await h.repository.apply({ claimId: claim.id, revision: claim.revision, at: h.at(), actor: { type: 'operations', userId: lead.user.userId },
    moves: [{ to: 'info_requested', by: 'actor', note: null }], patch: movePatch(claim, ['info_requested'], h.clock()), openRequest: request });
  return { written: written.id, document: document.id };
}
const withdraw = (h: ClaimsHarness, firm: Firm, claim: ClaimRecord) => h.repository.apply({ claimId: claim.id, revision: claim.firm_revision, at: h.at(),
  actor: { type: 'insured', userId: firm.owner.user.userId }, moves: [{ to: 'withdrawn', by: 'actor', note: null }],
  patch: movePatch(claim, ['withdrawn'], h.clock()) });

function form(fields: Record<string, string> = { purpose: 'demand' }, content: string | Uint8Array<ArrayBuffer> = PDF, name = 'demand.pdf',
  type = 'application/pdf') {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.append(key, value);
  data.append('file', new File([content], name, { type }));
  return data;
}
const firmPath = (firm: Firm, claim: ClaimRecord, orgId = firm.orgId) => `/orgs/${orgId}/claims/${claim.id}/documents`;
const opsPath = (claim: ClaimRecord) => `/admin/claims/${claim.id}/documents`;
/** Nothing was kept: neither a row nor a file. */
async function untouched(h: ClaimsHarness, claim: ClaimRecord, before = 0) {
  expect((await h.repository.bundle(claim.id))!.documents).toHaveLength(before);
  expect(h.documents.size).toBe(before);
}
/** A request whose body can be pulled chunk by chunk, to see how much of it is read. */
function streamed(path: string, token: string, chunks: number, headers: Record<string, string> = {}, chunk = new Uint8Array(1024 * 1024)) {
  const seen = { pulled: 0 };
  const body = new ReadableStream<Uint8Array>({ pull(controller) {
    if (seen.pulled === chunks) return controller.close();
    seen.pulled += 1;
    controller.enqueue(chunk);
  } }, { highWaterMark: 0 });
  const request = new Request(`http://api.example${path}`, { method: 'POST', body, duplex: 'half',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'multipart/form-data; boundary=x', ...headers } } as RequestInit);
  return { seen, request };
}

describe('uploading as the firm', () => {
  it('keeps the file, under a random path and the type its bytes have', async () => {
    const h = claimsHarness(), firm = await h.firm(), claim = await draft(h, firm);
    const { status, body } = await h.call('POST', firmPath(firm, claim), firm.owner.token,
      form({ purpose: 'demand' }, PDF, '../../Demand\r\n.pdf', 'image/png'));
    expect(status).toBe(201);
    expect(ClaimDocumentReceipt.parse(body)).toEqual({ id: body.id, name: 'Demand.pdf', contentType: 'application/pdf', sizeBytes: PDF.length,
      uploadedAt: h.at() });
    const [row] = (await h.repository.bundle(claim.id))!.documents;
    expect(row).toMatchObject({ id: body.id, purpose: 'demand', item_id: null, uploaded_by: firm.owner.user.userId, uploaded_by_type: 'insured' });
    expect(row!.object_path).not.toContain(body.id);
    expect(row!.object_path).not.toMatch(/demand/i);
    const url = new URL(await h.documents.link(row!.object_path, 'x', 60));
    expect(new TextDecoder().decode(h.documents.open(url.pathname.split('/').at(-1)!)!.bytes)).toBe(PDF);
  });

  it('refuses by who asks before reading a single byte', async () => {
    const h = claimsHarness(), firm = await h.firm(), other = await h.firm('other'), claim = await draft(h, firm);
    const cases: Array<[string, Person, number]> = [[firmPath(firm, claim), firm.viewer, 403], [firmPath(firm, claim), firm.member, 404],
      [firmPath(firm, claim), other.owner, 404], [firmPath(firm, claim, other.orgId), other.owner, 404], [opsPath(claim), firm.owner, 403]];
    for (const [path, who, status] of cases) {
      const { request, seen } = streamed(path, who.token, 1);
      expect((await h.app.request(request)).status, `${who.user.email} ${path}`).toBe(status);
      expect(seen.pulled).toBe(0);
    }
    // The proxy lets 21 MB through on these two paths to anyone, signed in or not.
    for (const path of [firmPath(firm, claim), opsPath(claim)]) {
      const { request, seen } = streamed(path, 'not-a-session', 1);
      expect((await h.app.request(request)).status).toBe(401);
      expect(seen.pulled).toBe(0);
    }
    await untouched(h, claim);
  });

  it('refuses by the state before reading a single byte', async () => {
    const h = claimsHarness(), firm = await h.firm();
    // Once sent, a demand reaches ARCA through ARCA, and nothing was asked for.
    const active = await sent(h, firm), withdrawn = await withdraw(h, firm, await sent(h, firm, false));
    for (const claim of [active, withdrawn]) for (const who of [firm.owner, firm.member]) {
      const { request, seen } = streamed(firmPath(firm, claim), who.token, 1);
      const response = await h.app.request(request);
      expect([response.status, (await response.json() as { error: string }).error]).toEqual([409, 'claim_move_refused']);
      expect(seen.pulled).toBe(0);
    }
    expect((await h.call('POST', firmPath(firm, await sent(h, firm, false)), firm.admin.token, form())).status).toBe(201);
  });

  it('takes from a member only what the open request asks for', async () => {
    const h = claimsHarness(), firm = await h.firm(), lead = await h.staff('lead@arca.example', 'claims_lead');
    const claim = await sent(h, firm), items = await asked(h, claim, lead);
    const send = (who: Person, fields: Record<string, string>) => h.call('POST', firmPath(firm, claim), who.token, form(fields));
    expect(await send(firm.member, { purpose: 'demand' })).toMatchObject({ status: 403 });
    expect(await send(firm.member, { purpose: 'info', itemId: items.written })).toMatchObject({ status: 409, body: { error: 'claim_move_refused' } });
    expect(await send(firm.member, { purpose: 'info', itemId: randomUUID() })).toMatchObject({ status: 409 });
    await untouched(h, claim, 1);
    expect(await send(firm.member, { purpose: 'info', itemId: items.document.toUpperCase() })).toMatchObject({ status: 201 });
    expect((await h.repository.bundle(claim.id))!.documents.at(-1)).toMatchObject({ purpose: 'info', item_id: items.document });
  });

  it('refuses a form that is not the contract\'s', async () => {
    const h = claimsHarness(), firm = await h.firm(), claim = await draft(h, firm);
    const noFile = new FormData(); noFile.append('purpose', 'demand');
    const twoFiles = form(); twoFiles.append('file', new File([PDF], 'b.pdf'));
    const textFile = new FormData(); textFile.append('purpose', 'demand'); textFile.append('file', 'not a file');
    for (const data of [noFile, twoFiles, textFile, form({}), form({ purpose: 'demand', itemId: randomUUID() }), form({ purpose: 'info' }),
      form({ purpose: 'demand', extra: '1' }), form({ purpose: 'other' })]) {
      expect(await h.call('POST', firmPath(firm, claim), firm.owner.token, data)).toMatchObject({ status: 400, body: { error: 'invalid_request' } });
    }
    expect((await h.call('POST', firmPath(firm, claim), firm.owner.token, { purpose: 'demand' })).status).toBe(400);
    expect((await h.app.request(streamed(firmPath(firm, claim), firm.owner.token, 1).request)).status).toBe(400);
    await untouched(h, claim);
  });

  it('refuses a program renamed to .pdf and an empty file', async () => {
    const h = claimsHarness(), firm = await h.firm(), claim = await draft(h, firm);
    for (const content of ['MZ\x90\0 a program', '']) {
      expect(await h.call('POST', firmPath(firm, claim), firm.owner.token, form({ purpose: 'demand' }, content)))
        .toMatchObject({ status: 415, body: { error: 'claim_file_type' } });
    }
    await untouched(h, claim);
  });

  it('accepts a file of exactly 20 MB and refuses one byte more', async () => {
    const h = claimsHarness(), firm = await h.firm(), claim = await draft(h, firm);
    const sized = (size: number) => { const bytes = new Uint8Array(size); bytes.set(new TextEncoder().encode('%PDF-')); return bytes; };
    expect((await h.call('POST', firmPath(firm, claim), firm.owner.token, form({ purpose: 'demand' }, sized(CLAIM_FILE_MAX_BYTES)))).status).toBe(201);
    expect(await h.call('POST', firmPath(firm, claim), firm.owner.token, form({ purpose: 'demand' }, sized(CLAIM_FILE_MAX_BYTES + 1))))
      .toMatchObject({ status: 413, body: { error: 'claim_file_too_large' } });
    await untouched(h, claim, 1);
  });

  it('refuses a declared size over the limit unread, and cuts one that lies while it arrives', async () => {
    const h = claimsHarness(), firm = await h.firm(), claim = await draft(h, firm);
    const declared = streamed(firmPath(firm, claim), firm.owner.token, 200, { 'Content-Length': String(200 * 1024 * 1024) });
    expect((await h.app.request(declared.request)).status).toBe(413);
    expect(declared.seen.pulled).toBe(0);
    for (const headers of [undefined, { 'Content-Length': '100' }]) {
      const lying = streamed(firmPath(firm, claim), firm.owner.token, 200, headers);
      const response = await h.app.request(lying.request);
      expect([response.status, (await response.json() as { error: string }).error]).toEqual([413, 'claim_file_too_large']);
      expect(lying.seen.pulled).toBe(21);
    }
    await untouched(h, claim);
  });

  it('answers over a real connection to a body that never ends', async () => {
    const h = claimsHarness(), firm = await h.firm(), claim = await draft(h, firm);
    const server = await new Promise<ReturnType<typeof serve>>(resolve => {
      const started = serve({ port: 0, hostname: '127.0.0.1', fetch: h.app.fetch }, () => resolve(started));
    });
    try {
      const status = await new Promise<number>((resolve, reject) => {
        const request = httpRequest({ port: (server.address() as AddressInfo).port, host: '127.0.0.1', method: 'POST', path: firmPath(firm, claim),
          headers: { Authorization: `Bearer ${firm.owner.token}`, 'Content-Type': 'multipart/form-data; boundary=x' } }, response => {
          response.resume();
          resolve(response.statusCode!);
        });
        let answered = false;
        request.on('response', () => { answered = true; request.destroy(); });
        request.on('error', error => { if (!answered) reject(error); });
        const chunk = Buffer.alloc(256 * 1024);
        const write = () => { while (!answered && !request.destroyed && request.write(chunk)); };
        request.on('drain', write);
        write();
      });
      expect(status).toBe(413);
    } finally { server.close(); }
  });

  it('keeps ten documents of the demand, and the eleventh leaves no file behind', async () => {
    const h = claimsHarness(), firm = await h.firm(), claim = await draft(h, firm);
    for (let n = 0; n < CLAIM_FILES_MAX; n++) expect((await h.call('POST', firmPath(firm, claim), firm.owner.token, form())).status).toBe(201);
    expect(await h.call('POST', firmPath(firm, claim), firm.owner.token, form())).toMatchObject({ status: 409, body: { error: 'claim_file_limit' } });
    await untouched(h, claim, CLAIM_FILES_MAX);
  });
});

describe('when storing fails halfway', () => {
  it('leaves no file without its row, whichever of the two fails', async () => {
    const h = claimsHarness(), firm = await h.firm(), claim = await draft(h, firm);
    const put = h.documents.put.bind(h.documents);
    // Stored, and then the answer was lost. The app around these routes turns it into a 500.
    vi.spyOn(h.documents, 'put').mockImplementationOnce(async (...args) => { await put(...args); throw new Error('timeout'); });
    await expect(h.call('POST', firmPath(firm, claim), firm.owner.token, form())).rejects.toThrow('timeout');
    await untouched(h, claim);
    vi.spyOn(h.repository, 'addDocument').mockRejectedValueOnce(new Error('timeout'));
    await expect(h.call('POST', firmPath(firm, claim), firm.owner.token, form())).rejects.toThrow('timeout');
    await untouched(h, claim);
  });
  it('keeps the file of a row that was written although its answer was lost', async () => {
    const h = claimsHarness(), firm = await h.firm(), claim = await draft(h, firm);
    const add = h.repository.addDocument.bind(h.repository);
    vi.spyOn(h.repository, 'addDocument').mockImplementationOnce(async (...args) => { await add(...args); throw new Error('timeout'); });
    expect((await h.call('POST', firmPath(firm, claim), firm.owner.token, form())).status).toBe(201);
    await untouched(h, claim, 1);
  });
  it('refuses a document whose request ended while it was arriving', async () => {
    const h = claimsHarness(), firm = await h.firm(), claim = await sent(h, firm, false);
    const put = h.documents.put.bind(h.documents);
    vi.spyOn(h.documents, 'put').mockImplementationOnce(async (...args) => { await put(...args); await withdraw(h, firm, claim); });
    expect(await h.call('POST', firmPath(firm, claim), firm.owner.token, form())).toMatchObject({ status: 409, body: { error: 'claim_move_refused' } });
    await untouched(h, claim);
  });
});

describe('the limits of the uploads', () => {
  /** An upload that sent its headers and waits: its body is written by the test. */
  function stalled(h: ClaimsHarness, path: string, who: Person) {
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const answer = Promise.resolve(h.app.request(new Request(`http://api.example${path}`, { method: 'POST', duplex: 'half',
      body: new ReadableStream<Uint8Array>({ start: controller => { body = controller; } }),
      headers: { Authorization: `Bearer ${who.token}`, 'Content-Type': 'multipart/form-data; boundary=x' } } as RequestInit)));
    return { body, answer };
  }
  const arriving = (h: ClaimsHarness, count: number) => vi.waitFor(() => expect(h.claims.documents.uploading).toBe(count));

  it('one at a time for a firm, two for all of them and three in all, so ARCA always has one', async () => {
    const h = claimsHarness(), lead = await h.staff('lead@arca.example', 'claims_lead');
    const [first, second, third] = [await h.firm('first'), await h.firm('second'), await h.firm('third')];
    const [a, b, c] = [await draft(h, first), await draft(h, second), await draft(h, third)];
    const active = await sent(h, first, false), another = await sent(h, second, false);
    const send = (path: string, who: Person) => h.app.request(path, { method: 'POST', body: form(), headers: { Authorization: `Bearer ${who.token}` } });

    const one = stalled(h, firmPath(first, a), first.owner);
    await arriving(h, 1);
    const same = await send(firmPath(first, await draft(h, first)), first.admin);
    expect([same.status, await same.json()]).toEqual([429, { error: 'rate_limited', message: 'Another file is still arriving; try again when it is done' }]);
    expect(Number(same.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect((await send(firmPath(second, b), second.owner)).status).toBe(201);

    const two = stalled(h, firmPath(second, b), second.owner);
    await arriving(h, 2);
    expect((await send(firmPath(third, c), third.owner)).status).toBe(429);
    expect((await send(opsPath(active), lead)).status).toBe(201);
    const ours = stalled(h, opsPath(active), lead);
    await arriving(h, 3);
    for (const claim of [active, another]) expect((await send(opsPath(claim), lead)).status).toBe(429);

    // A slot comes back however its upload ended.
    one.body.close(); two.body.error(new Error('the connection dropped')); ours.body.close();
    expect((await Promise.all([one.answer, two.answer, ours.answer])).map(response => response.status)).toEqual([400, 400, 400]);
    expect(h.claims.documents.uploading).toBe(0);
    for (const [path, who] of [[firmPath(first, a), first.owner], [firmPath(third, c), third.owner], [opsPath(another), lead]] as const) {
      expect((await send(path, who)).status).toBe(201);
    }
  });
  it('thirty seconds without a byte end an upload and free its slot, and a slow one goes on', async () => {
    const h = claimsHarness(), firm = await h.firm(), claim = await draft(h, firm);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { body, answer } = stalled(h, firmPath(firm, claim), firm.owner);
      const settle = () => vi.advanceTimersByTimeAsync(0);
      for (let n = 0; n < 20 && !h.claims.documents.uploading; n++) await new Promise(resolve => setImmediate(resolve));
      for (let n = 0; n < 3; n++) {
        await vi.advanceTimersByTimeAsync(29_000);
        body.enqueue(new Uint8Array([45]));
        await settle();
      }
      expect(h.claims.documents.uploading).toBe(1);
      await vi.advanceTimersByTimeAsync(30_000);
      const response = await answer;
      expect([response.status, await response.json()]).toEqual([400, { error: 'invalid_request', message: 'The file stopped arriving; send it again' }]);
      expect(h.claims.documents.uploading).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
    expect((await h.call('POST', firmPath(firm, claim), firm.owner.token, form())).status).toBe(201);
    await untouched(h, claim, 1);
  });
  it('thirty an hour for an organization, and never those of another or of ARCA', async () => {
    const h = claimsHarness(), firm = await h.firm(), other = await h.firm('other'), lead = await h.staff('lead@arca.example', 'claims_lead');
    const claim = await draft(h, firm), theirs = await draft(h, other), open = await sent(h, firm, false);
    const send = (path: string, who: Person) => h.call('POST', path, who.token, form({ purpose: 'demand' }, 'not a type'));
    for (let n = 0; n < 30; n++) expect((await send(firmPath(firm, claim), n % 2 ? firm.owner : firm.admin)).status).toBe(415);
    expect(await send(firmPath(firm, claim), firm.owner)).toMatchObject({ status: 429, body: { error: 'rate_limited' } });
    expect((await send(firmPath(other, theirs), other.owner)).status).toBe(415);
    expect((await send(opsPath(open), lead)).status).toBe(415);
    h.advance(HOUR);
    expect((await send(firmPath(firm, claim), firm.owner)).status).toBe(415);
  });
});

describe('uploading as ARCA', () => {
  it('is for the assigned handler and the leads, in an open claim', async () => {
    const h = claimsHarness(), firm = await h.firm();
    const lead = await h.staff('lead@arca.example', 'claims_lead'), handler = await h.staff('handler@arca.example', 'claims_handler');
    const another = await h.staff('another@arca.example', 'claims_handler'), underwriter = await h.staff('uw@arca.example', 'underwriter');
    const claim = await sent(h, firm);
    const taken = await h.repository.apply({ claimId: claim.id, revision: claim.revision, at: h.at(),
      actor: { type: 'operations', userId: handler.user.userId }, patch: { assigned_to: handler.user.userId } });
    for (const who of [another, underwriter]) expect((await h.call('POST', opsPath(claim), who.token, form())).status).toBe(403);
    for (const who of [handler, lead]) expect((await h.call('POST', opsPath(claim), who.token, form())).status).toBe(201);
    expect((await h.repository.bundle(claim.id))!.documents.at(-1)).toMatchObject({ uploaded_by: lead.user.userId, uploaded_by_type: 'operations' });
    // The firm's draft is not ARCA's business, and a claim that ended takes nothing more.
    expect((await h.call('POST', opsPath(await draft(h, firm)), lead.token, form())).status).toBe(404);
    await withdraw(h, firm, taken);
    expect(await h.call('POST', opsPath(claim), lead.token, form())).toMatchObject({ status: 409, body: { error: 'claim_move_refused' } });
  });
});

describe('a claim with no room for another file', () => {
  it('says the number that this sender has', async () => {
    const h = claimsHarness(), firm = await h.firm(), lead = await h.staff('lead@arca.example', 'claims_lead');
    const claim = await draft(h, firm), active = await sent(h, firm);
    for (const [path, who, max] of [[firmPath(firm, claim), firm.owner, CLAIM_FILES_MAX], [opsPath(active), lead, ARCA_DEMAND_FILES_MAX]] as const) {
      vi.spyOn(h.repository, 'addDocument').mockRejectedValueOnce(new ClaimDocumentLimit());
      expect(await h.call('POST', path, who.token, form())).toMatchObject({ status: 409,
        body: { error: 'claim_file_limit', message: `There can be up to ${max} files here` } });
    }
  });
});

describe('opening a document', () => {
  it('writes who asked before the link exists, and gives one that ends in five minutes', async () => {
    const h = claimsHarness(), firm = await h.firm(), claim = await draft(h, firm), document = await h.attach(claim.id, firm.owner);
    const { status, body } = await h.call('POST', `${firmPath(firm, claim)}/${document.id}/link`, firm.admin.token);
    expect(status).toBe(200);
    expect(ClaimDocumentLink.parse(body).expiresAt).toBe(new Date(h.clock() + 300_000).toISOString());
    expect(h.repository.accesses).toEqual([{ id: expect.any(String), claim_id: claim.id, document_id: document.id, user_id: firm.admin.user.userId,
      actor_type: 'insured', at: h.at() }]);
    const token = new URL(body.url).pathname.split('/').at(-1)!;
    expect(h.documents.open(token)).toMatchObject({ name: 'demand.pdf' });
    h.advance(300_000);
    expect(h.documents.open(token)).toBeNull();
  });
  it('gives no link when the access cannot be written', async () => {
    const h = claimsHarness(), firm = await h.firm(), claim = await draft(h, firm), document = await h.attach(claim.id, firm.owner);
    vi.spyOn(h.repository, 'logDocumentAccess').mockRejectedValueOnce(new Error('down'));
    const link = vi.spyOn(h.documents, 'link');
    await expect(h.call('POST', `${firmPath(firm, claim)}/${document.id}/link`, firm.owner.token)).rejects.toThrow('down');
    expect(link).not.toHaveBeenCalled();
  });
  it('is not for a member, not even the file they sent, nor for a viewer or another organization', async () => {
    const h = claimsHarness(), firm = await h.firm(), other = await h.firm('other');
    const claim = await sent(h, firm), theirs = await draft(h, other), [document] = (await h.repository.bundle(claim.id))!.documents;
    const own = await h.attach(claim.id, firm.member);
    const link = (path: string, who: Person) => h.call('POST', `${path}/link`, who.token).then(answer => answer.status);
    expect(await link(`${firmPath(firm, claim)}/${own.id}`, firm.member)).toBe(403);
    expect(await link(`${firmPath(firm, claim)}/${document!.id}`, firm.viewer)).toBe(403);
    expect(await link(`${firmPath(firm, claim)}/${document!.id}`, other.owner)).toBe(404);
    // Their own claim, with the id of a document of somebody else's.
    expect(await link(`${firmPath(other, theirs)}/${document!.id}`, other.owner)).toBe(404);
    expect(await link(`${firmPath(firm, claim)}/not-an-id`, firm.owner)).toBe(404);
    expect(h.repository.accesses).toEqual([]);
  });
  it('is refused to a handler as soon as the claim, or the role, is no longer theirs', async () => {
    const h = claimsHarness(), firm = await h.firm(), lead = await h.staff('lead@arca.example', 'claims_lead');
    const handler = await h.staff('handler@arca.example', 'claims_handler'), next = await h.staff('next@arca.example', 'claims_handler');
    const claim = await sent(h, firm), [document] = (await h.repository.bundle(claim.id))!.documents;
    const assign = async (who: Person) => h.repository.apply({ claimId: claim.id, revision: (await h.repository.get(claim.id))!.revision, at: h.at(),
      actor: { type: 'operations', userId: lead.user.userId }, patch: { assigned_to: who.user.userId } });
    const link = () => h.call('POST', `${opsPath(claim)}/${document!.id}/link`, handler.token);
    expect((await link()).status).toBe(403);
    await assign(handler);
    expect((await link()).status).toBe(200);
    expect(h.repository.accesses).toMatchObject([{ user_id: handler.user.userId, actor_type: 'operations' }]);
    await assign(next);
    expect((await link()).status).toBe(403);
    await assign(handler);
    await h.repository.revokeOpsRole(handler.user.userId, 'claims_handler', { actor: { actor_kind: 'system', actor_user_id: null }, at: h.at() });
    expect((await link()).status).toBe(403);
    expect(h.repository.accesses).toHaveLength(1);
  });
});

describe('removing a document', () => {
  it('takes the row and the file, only from a draft and only for who writes it', async () => {
    const h = claimsHarness(), firm = await h.firm(), claim = await draft(h, firm), document = await h.attach(claim.id, firm.owner);
    const path = `${firmPath(firm, claim)}/${document.id}`;
    expect((await h.call('DELETE', path, firm.member.token)).status).toBe(403);
    await untouched(h, claim, 1);
    expect((await h.call('DELETE', path, firm.admin.token)).status).toBe(204);
    await untouched(h, claim);
    expect((await h.call('DELETE', path, firm.admin.token)).status).toBe(404);
    const active = await sent(h, firm), [kept] = (await h.repository.bundle(active.id))!.documents;
    expect(await h.call('DELETE', `${firmPath(firm, active)}/${kept!.id}`, firm.owner.token))
      .toMatchObject({ status: 409, body: { error: 'claim_move_refused' } });
    await untouched(h, active, 1);
  });
  it('answers done when only the file could not be removed, and says so in the log without its name', async () => {
    const h = claimsHarness(), firm = await h.firm(), claim = await draft(h, firm);
    const document = await h.attach(claim.id, firm.owner, { name: 'Smith v. Jones.pdf' });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(h.documents, 'remove').mockRejectedValueOnce(new Error('down'));
    expect((await h.call('DELETE', `${firmPath(firm, claim)}/${document.id}`, firm.owner.token)).status).toBe(204);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.mock.calls)).toContain(document.object_path);
    expect(JSON.stringify(log.mock.calls)).not.toContain('Jones');
  });
});

describe('the end of the retention period', () => {
  const DAY = 24 * HOUR;
  it('removes the file and keeps the row, only of claims that ended that long ago, and their policy too', async () => {
    const h = claimsHarness({ retentionDays: 365 }), firm = await h.firm();
    const open = await sent(h, firm), ended = await withdraw(h, firm, await sent(h, firm));
    h.advance(365 * DAY + 1);
    expect(await h.claims.documents.purgeExpired(h.clock())).toBe(0);
    // The policy ended on 2027-12-03, and 2028 has a day more.
    h.setNow('2028-12-03T04:59:59.999Z');
    expect(await h.claims.documents.purgeExpired(h.clock())).toBe(0);
    h.setNow('2028-12-03T05:00:00.000Z');
    expect(await h.claims.documents.purgeExpired(h.clock())).toBe(1);
    expect((await h.repository.bundle(ended.id))!.documents).toMatchObject([{ name: 'demand.pdf', purged_at: h.at() }]);
    expect((await h.repository.bundle(open.id))!.documents).toMatchObject([{ purged_at: null }]);
    expect(h.documents.size).toBe(1);
    expect(await h.claims.documents.purgeExpired(h.clock())).toBe(0);
    const [gone] = (await h.repository.bundle(ended.id))!.documents;
    expect((await h.call('POST', `${firmPath(firm, ended)}/${gone!.id}/link`, firm.owner.token)).status).toBe(410);
    expect(h.repository.accesses).toEqual([]);
  });
  it('does nothing without a period', async () => {
    const h = claimsHarness(), firm = await h.firm();
    await withdraw(h, firm, await sent(h, firm));
    h.advance(5000 * DAY);
    expect(await h.claims.documents.purgeExpired(h.clock())).toBe(0);
    expect(h.documents.size).toBe(1);
  });
  it('leaves for the next run a file that could not be removed, and goes on with the others', async () => {
    const h = claimsHarness({ retentionDays: 365 }), firm = await h.firm();
    const claims = [await withdraw(h, firm, await sent(h, firm)), await withdraw(h, firm, await sent(h, firm))];
    h.advance(800 * DAY);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(h.documents, 'remove').mockRejectedValueOnce(new Error('down'));
    expect(await h.claims.documents.purgeExpired(h.clock())).toBe(1);
    expect(await h.claims.documents.purgeExpired(h.clock())).toBe(1);
    expect(h.documents.size).toBe(0);
    for (const claim of claims) expect((await h.repository.bundle(claim.id))!.documents[0]!.purged_at).not.toBeNull();
  });
});
