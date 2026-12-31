import { randomUUID } from 'node:crypto';
import type { OpsRole } from '@arca/contracts';
import type { AuditActor, AuditLog, MembersRepository, OrganizationsRepository } from '../webapp/types.js';
import { newYorkDay } from './calendar.js';
import { findMove, isOpen } from './machine.js';
import { ClaimChanged, ClaimDocumentLimit, ClaimMoveRefused, documentCap, NO_MESSAGES, type ClaimActor, type ClaimBundle, type ClaimChange,
  type ClaimDocumentAccessRecord, type ClaimDocumentRecord, type ClaimEmailRecord, type ClaimEventRecord, type ClaimInfoRequestRecord,
  type ClaimMessages, type ClaimNoticeRecord, type ClaimProposalRecord, type ClaimQueueQuery, type ClaimRecord, type ClaimsRepository,
  type ClaimTransitionRecord, type OpsRoleRecord } from './types.js';

/** The store beside this one, for what the database looks up by itself. Where nobody says who belongs to a firm, its notices are shown to nobody. */
type Webapp = Pick<AuditLog, 'appendAudit'> & Partial<Pick<OrganizationsRepository, 'getOrganization'> & Pick<MembersRepository, 'getMembership'>>;
const refused = (why: string) => new ClaimMoveRefused(why);
const roleKey = (userId: string, role: OpsRole) => `${userId}:${role}`;

/**
 * Insurance claims in memory: mock, pilot and the tests. It keeps every rule of the database (supabase/migrations/*_insurance_claims.sql)
 * and passes the same suite (tests/conformance/claims-repository.ts). Each method works on copies and writes at the end, so a refusal
 * leaves nothing behind.
 */
export class InMemoryClaimsRepository implements ClaimsRepository {
  private readonly claims = new Map<string, ClaimRecord>();
  private readonly transitions: ClaimTransitionRecord[] = [];
  private readonly events: ClaimEventRecord[] = [];
  private readonly requests = new Map<string, ClaimInfoRequestRecord>();
  private readonly proposals = new Map<string, ClaimProposalRecord>();
  private readonly documents = new Map<string, ClaimDocumentRecord>();
  readonly accesses: ClaimDocumentAccessRecord[] = [];
  private readonly noticeRows = new Map<string, ClaimNoticeRecord>();
  private readonly emails = new Map<string, ClaimEmailRecord>();
  private readonly orgSettings = new Map<string, { notify_admins: boolean }>();
  private readonly roles = new Map<string, OpsRoleRecord>();
  private nextCase = 1;
  private nextTransition = 1;

  constructor(private readonly webapp?: Webapp) {}

  /** Forgets everything, the case numbers included, as the debug reset does with the policies. */
  clear(): void {
    for (const store of [this.claims, this.requests, this.proposals, this.documents, this.noticeRows, this.emails, this.orgSettings, this.roles]) store.clear();
    this.transitions.length = 0; this.events.length = 0; this.accesses.length = 0;
    this.nextCase = 1; this.nextTransition = 1;
  }

  async create(claim: ClaimRecord) {
    if (this.claims.has(claim.id)) throw new Error('Duplicate claim');
    if (claim.state !== 'draft' || claim.case_seq !== null) throw new Error('A claim starts as a draft');
    this.claims.set(claim.id, structuredClone(claim));
    this.log(claim.id, null, 'draft', { type: 'insured', userId: claim.created_by }, claim.created_at, null);
    return structuredClone(claim);
  }
  async get(id: string) { return structuredClone(this.claims.get(id) ?? null); }
  async bundle(id: string): Promise<ClaimBundle | null> {
    const claim = this.claims.get(id);
    if (!claim) return null;
    const of = <T extends { claim_id: string }>(rows: Iterable<T>) => [...rows].filter(row => row.claim_id === id);
    return structuredClone({ claim, documents: of(this.documents.values()), requests: of(this.requests.values()),
      proposals: of(this.proposals.values()), events: of(this.events), transitions: of(this.transitions) });
  }
  async listByOrg(orgId: string) {
    return structuredClone([...this.claims.values()].filter(claim => claim.org_id === orgId)
      .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))
      .map(claim => ({ claim, openRequest: this.openRequestOf(claim.id) })));
  }
  async queue(query: ClaimQueueQuery) {
    const holds = (claim: ClaimRecord) => {
      switch (query.queue) {
        case 'open': return isOpen(claim.state) && claim.state !== 'circumstance_noted';
        case 'unassigned': return isOpen(claim.state) && claim.state !== 'circumstance_noted' && claim.assigned_to === null;
        case 'mine': return isOpen(claim.state) && claim.assigned_to === query.userId;
        case 'circumstances': return claim.state === 'circumstance_noted';
        case 'closed': return claim.state === 'closed' || claim.state === 'withdrawn';
      }
    };
    return structuredClone(this.numbered().filter(claim => holds(claim) && (query.before === null || claim.case_seq! < query.before))
      .slice(0, query.limit));
  }
  async exposure() {
    return structuredClone(this.numbered().map(({ case_number, policy_number, reported_at, state, reserve_cents, settlement }) =>
      ({ case_number, policy_number, reported_at, state, reserve_cents, settlement })));
  }
  async hasOpenClaim(orgId: string) { return [...this.claims.values()].some(claim => claim.org_id === orgId && isOpen(claim.state)); }

  async apply(change: ClaimChange) {
    // Asked before anything is read: from there to the end nothing waits, so two changes at once never mix.
    const orgDeleted = await this.isDeleted(this.claims.get(change.claimId)?.org_id);
    const stored = this.claims.get(change.claimId);
    if (!stored) throw new Error('Claim not found');
    const { actor, at } = change;
    if (change.revision !== (actor.type === 'insured' ? stored.firm_revision : stored.revision)) throw new ClaimChanged();
    const next = structuredClone(stored);
    const log: Array<Parameters<InMemoryClaimsRepository['log']>> = [];
    const patch = structuredClone(change.patch ?? {});
    this.checkStaff(actor, stored, patch.assigned_to);

    const open = this.openRequestOf(stored.id);
    let request: ClaimInfoRequestRecord | null = null;
    if (change.endRequest) {
      if (!open || open.id !== change.endRequest.id) throw refused('That request is not open');
      if ((change.endRequest.status === 'answered') !== (actor.type === 'insured')) throw refused('The firm answers and ARCA closes');
      const given = new Map(change.endRequest.answers.map(answer => [answer.itemId, answer.answer]));
      request = { ...open, status: change.endRequest.status, closed_at: at, closed_by: actor.userId,
        items: open.items.map(item => ({ ...item, answer: given.get(item.id) ?? null })) };
      if (request.status === 'answered' && request.items.some(item => item.kind === 'answer' ? item.answer === null : !this.hasFile(item.id))) {
        throw refused('Something asked for is missing');
      }
    }
    if (change.openRequest) {
      if (open && !change.endRequest) throw refused('A request is already open');
      if (actor.type !== 'operations') throw refused('Only ARCA asks');
    }
    let proposal: ClaimProposalRecord | null = null;
    if (change.propose) {
      if (actor.type !== 'operations' || stored.state !== 'decision_pending') throw refused('Nothing to propose now');
      if ([...this.proposals.values()].some(row => row.claim_id === stored.id && row.status === 'open')) throw refused('A proposal is already open');
      proposal = { ...change.propose, claim_id: stored.id, proposed_by: actor.userId, proposed_at: at, status: 'open', reviewed_by: null,
        reviewed_at: null, self_approved: false, review_note: null };
    }
    if (change.review) {
      const found = this.proposals.get(change.review.proposalId);
      if (!found || found.claim_id !== stored.id || found.status !== 'open') throw refused('That proposal is not open');
      if (actor.type !== 'operations' || !this.holds(actor.userId, 'claims_lead')) throw refused('Only a lead decides');
      proposal = { ...found, status: change.review.status, reviewed_by: actor.userId, reviewed_at: at, review_note: change.review.note,
        self_approved: change.review.status === 'approved' && found.proposed_by === actor.userId };
    }

    for (const move of change.moves ?? []) {
      const mover: ClaimActor = move.by === 'system' ? { type: 'system', userId: null } : actor;
      const rule = findMove(next.state, move.to, mover.type);
      if (!rule) throw refused(`${next.state} > ${move.to}`);
      if (rule.role === 'lead' && !this.holds(mover.userId!, 'claims_lead')) throw refused('Only a lead makes this move');
      if (rule.note && !move.note?.trim()) throw refused('This move needs a note');
      const decides = move.to === 'accepted' || move.to === 'partial' || move.to === 'denied';
      if (decides && !(change.review?.status === 'approved' && proposal?.result === move.to)) throw refused('A decision needs its approved proposal');
      const seals = next.state === 'draft' && (move.to === 'submitted' || move.to === 'circumstance_noted');
      if ((seals || move.to === 'reopened') && orgDeleted) throw refused('The organization was deleted');
      if (seals) this.seal(next, patch, at);
      if (next.state === 'circumstance_noted' && move.to === 'submitted' && !this.hasDemandFile(stored.id)) throw refused('The demand has no document');
      log.push([stored.id, next.state, move.to, mover, at, move.note, decides ? proposal : null]);
      next.state = move.to;
    }
    if (change.review?.status === 'approved' && next.state !== proposal!.result) throw refused('An approval moves to its own result');
    const openAfter = change.openRequest !== undefined || (open !== null && !change.endRequest);
    if ((next.state === 'info_requested') !== openAfter && !(openAfter && next.state === 'response_active') && next.state !== 'withdrawn') {
      throw refused('The state and the open request do not match');
    }

    Object.assign(next, patch, { updated_at: at });
    if (!change.keepRevision) {
      next.revision += 1;
      if (change.moves?.length || change.patch?.report || change.openRequest || change.endRequest) next.firm_revision += 1;
    }
    // Nothing above wrote anything; from here on nothing refuses.
    if (next.case_seq !== null && stored.case_seq === null) this.nextCase += 1;
    this.claims.set(next.id, next);
    for (const row of log) this.log(...row);
    if (request) this.requests.set(request.id, request);
    // A withdrawn claim asks for nothing any more.
    else if (open && next.state === 'withdrawn') this.requests.set(open.id, { ...open, status: 'closed', closed_at: at, closed_by: actor.userId });
    if (change.openRequest) {
      const { id, due_date, items } = change.openRequest;
      this.requests.set(id, { id, claim_id: next.id, requested_by: actor.userId!, requested_at: at, due_date, status: 'open', closed_at: null,
        closed_by: null, items: items.map((item, position) => ({ ...item, request_id: id, position, answer: null })) });
    }
    if (proposal) this.proposals.set(proposal.id, proposal);
    for (const event of change.events ?? []) this.events.push({ ...structuredClone(event), claim_id: next.id, at, actor_id: actor.userId });
    this.store(next.id, change.messages ?? NO_MESSAGES, at);
    return structuredClone(next);
  }

  async addDocument(document: ClaimDocumentRecord, limit: number) {
    const claim = this.claims.get(document.claim_id);
    if (!claim) throw new Error('Claim not found');
    if (document.purpose === 'demand') {
      if (document.item_id !== null || (claim.state !== 'draft' && !isOpen(claim.state))) throw refused('This claim takes no demand document now');
    } else {
      const item = this.openRequestOf(claim.id)?.items.find(candidate => candidate.id === document.item_id);
      if (item?.kind !== 'document') throw refused('Nothing asks for this document');
    }
    const items = document.purpose === 'info' ? this.openRequestOf(claim.id)!.items.map(item => item.id) : null;
    // Of a demand, the firm's files of its report, the firm's since it was sent and ARCA's count apart.
    const alike = [...this.documents.values()].filter(row => row.claim_id === claim.id && row.purpose === document.purpose
      && (items ? items.includes(row.item_id!) : row.uploaded_by_type === document.uploaded_by_type
        && (row.uploaded_by_type === 'operations' || claim.reported_at === null || row.uploaded_at > claim.reported_at)));
    // One more file of an item leaves a place for each document of the request still missing.
    const sent = (itemId: string) => alike.some(row => row.item_id === itemId);
    const kept = document.purpose === 'info' && sent(document.item_id!)
      ? this.openRequestOf(claim.id)!.items.filter(item => item.kind === 'document' && !sent(item.id)).length : 0;
    if (alike.length + kept >= documentCap(document, limit)) throw new ClaimDocumentLimit();
    this.documents.set(document.id, structuredClone(document));
    return structuredClone(document);
  }
  async removeDraftDocument(claimId: string, documentId: string) {
    const document = this.documents.get(documentId);
    if (!document || document.claim_id !== claimId) return null;
    if (this.claims.get(claimId)?.state !== 'draft') throw refused('A document leaves only while the claim is a draft');
    this.documents.delete(documentId);
    return structuredClone(document);
  }
  async logDocumentAccess(access: ClaimDocumentAccessRecord) {
    if (this.documents.get(access.document_id)?.claim_id !== access.claim_id) throw new Error('Document not found');
    this.accesses.push(structuredClone(access));
  }
  async documentsOfClosedBefore(before: string, limit: number) {
    const day = newYorkDay(Date.parse(before));
    const documents = [...this.documents.values()];
    const endedAt = (claim: ClaimRecord) => claim.closed_at ?? claim.updated_at;
    const over = (claim: ClaimRecord) => claim.state === 'draft'
      ? claim.updated_at < before && !documents.some(document => document.claim_id === claim.id && document.uploaded_at >= before)
      : !isOpen(claim.state) && claim.closed_at !== null && claim.closed_at < before
        && (claim.policy_effective_to === null || claim.policy_effective_to < day);
    return structuredClone(documents.filter(document => document.purged_at === null)
      .map(document => ({ document, claim: this.claims.get(document.claim_id)! })).filter(({ claim }) => over(claim))
      .sort((a, b) => endedAt(a.claim).localeCompare(endedAt(b.claim)) || a.document.uploaded_at.localeCompare(b.document.uploaded_at))
      .slice(0, limit));
  }
  async markDocumentPurged(documentId: string, at: string) {
    const document = this.documents.get(documentId);
    if (document && document.purged_at === null) document.purged_at = at;
  }

  async openClaims() { return structuredClone([...this.claims.values()].filter(claim => isOpen(claim.state))); }
  async openRequests() { return structuredClone([...this.requests.values()].filter(request => request.status === 'open')); }
  async enqueue(claimId: string, messages: ClaimMessages, at: string) {
    if (!this.claims.has(claimId)) throw new Error('Claim not found');
    this.store(claimId, messages, at);
  }
  async leaseEmails(now: string, leaseUntil: string, limit: number) {
    const due = [...this.emails.values()].filter(email => email.sent_at === null && email.failed_at === null && email.next_attempt_at <= now)
      .sort((a, b) => a.next_attempt_at.localeCompare(b.next_attempt_at) || a.created_at.localeCompare(b.created_at)).slice(0, limit);
    for (const email of due) { email.attempts += 1; email.next_attempt_at = leaseUntil; }
    return structuredClone(due.map(email => ({ ...email, case_number: this.claims.get(email.claim_id)!.case_number! })));
  }
  async settleEmail(id: string, outcome: { sentAt: string } | { retryAt: string } | { failedAt: string }) {
    const email = this.emails.get(id);
    if (!email || email.sent_at !== null) return;
    if ('sentAt' in outcome) email.sent_at = outcome.sentAt;
    else if ('retryAt' in outcome) email.next_attempt_at = outcome.retryAt;
    else email.failed_at = outcome.failedAt;
  }

  async notices(userId: string, limit: number) {
    const all = [...this.noticeRows.values()].filter(notice => notice.user_id === userId);
    const visible = new Map(await Promise.all([...new Set(all.map(notice => notice.org_id))]
      .map(async orgId => [orgId, await this.sees(userId, orgId)] as const)));
    const own = all.filter(notice => visible.get(notice.org_id))
      .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
    return structuredClone({ unread: own.filter(notice => notice.read_at === null).length,
      notices: own.slice(0, limit).map(notice => ({ ...notice, case_number: this.claims.get(notice.claim_id)!.case_number! })) });
  }
  async readNotices(userId: string, which: { ids: string[] } | { upTo: string }, at: string) {
    for (const notice of this.noticeRows.values()) {
      const named = 'ids' in which ? which.ids.includes(notice.id) : notice.created_at <= which.upTo;
      if (notice.user_id === userId && named) notice.read_at ??= at;
    }
  }
  async settings(orgId: string) { return { ...(this.orgSettings.get(orgId) ?? { notify_admins: false }) }; }
  async setSettings(orgId: string, settings: { notify_admins: boolean }) { this.orgSettings.set(orgId, { ...settings }); }

  async opsRoles(userId: string) { return [...this.roles.values()].filter(row => row.user_id === userId).map(row => row.role).sort(); }
  async opsHolders(role: OpsRole) { return [...this.roles.values()].filter(row => row.role === role).map(row => row.user_id).sort(); }
  async grantOpsRole(userId: string, role: OpsRole, grantedBy: string | null, audit: { actor: AuditActor; at: string }) {
    if (this.holds(userId, role)) return false;
    this.roles.set(roleKey(userId, role), { user_id: userId, role, granted_by: grantedBy, created_at: audit.at });
    await this.auditRole('ops_role.granted', userId, role, audit);
    return true;
  }
  async revokeOpsRole(userId: string, role: OpsRole, audit: { actor: AuditActor; at: string }) {
    if (!this.roles.delete(roleKey(userId, role))) return false;
    await this.auditRole('ops_role.revoked', userId, role, audit);
    return true;
  }

  private async auditRole(action: string, userId: string, role: OpsRole, audit: { actor: AuditActor; at: string }) {
    await this.webapp?.appendAudit({ id: randomUUID(), ...audit.actor, org_id: null, action, target: userId, data: { role }, created_at: audit.at });
  }
  /** A firm's notices while the person belongs to it and it is not deleted; ARCA's while they handle claims or lead them. */
  private async sees(userId: string, orgId: string | null) {
    if (orgId === null) return this.holds(userId, 'claims_handler') || this.holds(userId, 'claims_lead');
    return !await this.isDeleted(orgId) && !!await this.webapp?.getMembership?.(orgId, userId);
  }
  private async isDeleted(orgId: string | undefined) {
    return orgId !== undefined && !!(await this.webapp?.getOrganization?.(orgId))?.deleted_at;
  }
  private holds(userId: string, role: OpsRole) { return this.roles.has(roleKey(userId, role)); }
  /** Whoever acts for ARCA is a lead, or the handler of the claim, or a handler taking one that nobody has. */
  private checkStaff(actor: ClaimActor, claim: ClaimRecord, assignee: string | null | undefined) {
    if (actor.type !== 'operations' || this.holds(actor.userId, 'claims_lead')) return;
    const own = claim.assigned_to === actor.userId && (assignee === undefined || assignee === actor.userId);
    const takes = claim.assigned_to === null && assignee === actor.userId;
    if (!this.holds(actor.userId, 'claims_handler') || !(own || takes)) throw refused('This claim is not theirs');
  }
  /** The number and the moment of the report, once and for ever. */
  private seal(claim: ClaimRecord, patch: ClaimChange['patch'], at: string) {
    if (!patch?.policy_id || !patch.policy_number || !patch.insured_name || !patch.report) throw refused('A report is sealed with its policy');
    if (patch.report.demand.exists && !this.hasDemandFile(claim.id)) throw refused('The demand has no document');
    claim.case_seq = this.nextCase;
    claim.case_number = `ARCA-CLM-${newYorkDay(Date.parse(at)).slice(0, 4)}-${String(this.nextCase).padStart(6, '0')}`;
    claim.reported_at = at;
  }
  private hasDemandFile(claimId: string) { return [...this.documents.values()].some(row => row.claim_id === claimId && row.purpose === 'demand' && row.purged_at === null); }
  private hasFile(itemId: string) { return [...this.documents.values()].some(row => row.item_id === itemId); }
  private openRequestOf(claimId: string) {
    return [...this.requests.values()].find(request => request.claim_id === claimId && request.status === 'open') ?? null;
  }
  private numbered() { return [...this.claims.values()].filter(claim => claim.case_seq !== null).sort((a, b) => b.case_seq! - a.case_seq!); }
  private log(claimId: string, from: ClaimTransitionRecord['from_state'], to: ClaimTransitionRecord['to_state'], actor: ClaimActor, at: string,
    note: string | null, decision: ClaimProposalRecord | null = null) {
    this.transitions.push({ seq: this.nextTransition++, claim_id: claimId, from_state: from, to_state: to, actor_type: actor.type,
      actor_id: actor.userId, at, note, proposed_by: decision?.proposed_by ?? null, approved_by: decision?.reviewed_by ?? null,
      self_approved: decision?.self_approved ?? null });
  }
  private store(claimId: string, messages: ClaimMessages, at: string) {
    // A set of one kind each, as each table has its own key; two messages of one change count too.
    const news = <T extends { dedupe_key: string }>(stored: Iterable<{ dedupe_key: string }>, given: T[]) => {
      const told = new Set([...stored].map(row => row.dedupe_key));
      return given.filter(row => !told.has(row.dedupe_key) && told.add(row.dedupe_key));
    };
    for (const notice of news(this.noticeRows.values(), messages.notices)) {
      this.noticeRows.set(notice.id, { ...notice, claim_id: claimId, created_at: at, read_at: null });
    }
    for (const email of news(this.emails.values(), messages.emails)) {
      this.emails.set(email.id, { ...email, claim_id: claimId, created_at: at, attempts: 0, next_attempt_at: at, sent_at: null, failed_at: null });
    }
  }
}
