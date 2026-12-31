import type { PostgrestError } from '@supabase/supabase-js';
import { CLAIM_STATES, type OpsRole } from '@arca/contracts';
import type { StorageClient } from '../webapp/real-adapters.js';
import type { AuditActor } from '../webapp/types.js';
import { isOpen } from './machine.js';
import { ClaimChanged, ClaimDocumentLimit, ClaimMoveRefused, documentCap, type ClaimBundle, type ClaimChange, type ClaimDocumentAccessRecord,
  type ClaimDocumentRecord, type ClaimEmailRecord, type ClaimInfoRequestRecord, type ClaimMessages, type ClaimNoticeRecord,
  type ClaimQueueQuery, type ClaimRecord, type ClaimsRepository } from './types.js';

type Row = Record<string, unknown>;
// The columns of each record, so what only the database uses never reaches one, and the timestamps among them, which Postgres prints
// its own way and the records carry as ISO with Z (as webapp/supabase.ts does).
const CLAIM_TIMES = ['created_at', 'updated_at', 'reported_at', 'converted_at', 'on_hold_since', 'resolved_at', 'closed_at', 'review_requested_at',
  'human_contact_due_at', 'coverage_due_at', 'coverage_paused_at', 'last_update_at'] as const satisfies ReadonlyArray<keyof ClaimRecord>;
const RECORDS = {
  claim: { columns: ['id', 'org_id', 'state', 'config_version', 'revision', 'firm_revision', 'created_by', 'report', 'case_seq', 'case_number',
    'policy_id', 'policy_number', 'policy_effective_from', 'policy_effective_to', 'policy_limit_cents', 'insured_name', 'days_since_awareness',
    'late_notice', 'out_of_period', 'reporting_ends_on', 'urgent', 'assigned_to', 'confirmed_category', 'narrative', 'coverage', 'reserve_cents',
    'investigation', 'response', 'settlement', 'payable', 'outcome', 'loss_lessons', 'closes_on', 'review_reason'], times: CLAIM_TIMES },
  request: { columns: ['id', 'claim_id', 'requested_by', 'due_date', 'status', 'closed_by'], times: ['requested_at', 'closed_at'] },
  item: { columns: ['id', 'request_id', 'position', 'kind', 'prompt', 'answer'], times: [] },
  proposal: { columns: ['id', 'claim_id', 'result', 'reason', 'message', 'proposed_by', 'status', 'reviewed_by', 'self_approved', 'review_note'],
    times: ['proposed_at', 'reviewed_at'] },
  document: { columns: ['id', 'claim_id', 'purpose', 'item_id', 'name', 'content_type', 'size_bytes', 'object_path', 'uploaded_by',
    'uploaded_by_type'], times: ['uploaded_at', 'purged_at'] },
  event: { columns: ['id', 'claim_id', 'kind', 'actor_id', 'text', 'data'], times: ['at'] },
  transition: { columns: ['seq', 'claim_id', 'from_state', 'to_state', 'actor_type', 'actor_id', 'note', 'proposed_by', 'approved_by',
    'self_approved'], times: ['at'] },
  notice: { columns: ['id', 'user_id', 'org_id', 'claim_id', 'kind', 'clock', 'due_date', 'dedupe_key', 'case_number'], times: ['created_at', 'read_at'] },
  email: { columns: ['id', 'claim_id', 'to_address', 'kind', 'due_date', 'dedupe_key', 'attempts', 'case_number'],
    times: ['created_at', 'next_attempt_at', 'sent_at', 'failed_at'] },
} as const;
type Kind = keyof typeof RECORDS;

const isoOf = (value: unknown) => typeof value === 'string' ? new Date(value).toISOString() : null;
function record<T>(kind: Kind, row: Row): T {
  const { columns, times } = RECORDS[kind];
  return Object.fromEntries([...columns.map(column => [column, row[column] ?? null]), ...times.map(column => [column, isoOf(row[column])])]) as T;
}
const records = <T>(kind: Kind, rows: Row[]) => rows.map(row => record<T>(kind, row));
const claimOf = (row: Row) => record<ClaimRecord>('claim', row);
const requestOf = (row: Row): ClaimInfoRequestRecord => ({ ...record<ClaimInfoRequestRecord>('request', row), items: records('item', row.items as Row[]) });

const CLAIM_COLUMNS = [...RECORDS.claim.columns, ...CLAIM_TIMES].join(',');
/** Under the 1000 rows PostgREST stops at without a word, so a short page always means the last one. */
const PAGE = 500;
const OPEN = CLAIM_STATES.filter(isOpen);
const HANDLED = OPEN.filter(state => state !== 'circumstance_noted');

const ERRORS: Readonly<Record<string, (error: PostgrestError) => Error>> = {
  'webapp_conflict:claim_changed': () => new ClaimChanged(),
  'webapp_conflict:claim_document_limit': () => new ClaimDocumentLimit(),
  'webapp_refused:claim_move': error => new ClaimMoveRefused(error.details ?? undefined),
  'webapp_missing:claim': () => new Error('Claim not found'),
  'webapp_missing:document': () => new Error('Document not found'),
  'webapp_duplicate:claim': () => new Error('Duplicate claim'),
  'webapp_invalid:claim': () => new Error('A claim starts as a draft'),
};
/** The functions' fixed messages as the errors of the store. Of any other, only its code: Postgres quotes the row that failed. */
function translate(error: PostgrestError, operation: string): Error {
  const known = error.code === 'P0001' ? ERRORS[error.message] : undefined;
  return known ? known(error) : new Error(`Unable to ${operation}`, { cause: { code: error.code } });
}

/**
 * Insurance claims over Supabase (supabase/migrations/*_insurance_claims.sql). Every write is one function, which is one transaction and
 * checks the rules again; the service key can only read the tables. What hangs from a claim comes from a function too, seen at one moment.
 */
export class SupabaseClaimsRepository implements ClaimsRepository {
  constructor(private readonly client: StorageClient) {}

  async create(claim: ClaimRecord) { return claimOf(await this.rpc('create_insurance_claim', { p_claim: claim }, 'create the claim')); }
  async get(id: string) {
    const [row] = await this.read(this.client.from('insurance_claims').select(CLAIM_COLUMNS).eq('id', id), 'read the claim');
    return row ? claimOf(row) : null;
  }
  async bundle(id: string): Promise<ClaimBundle | null> {
    const found = await this.rpc<Record<Exclude<keyof ClaimBundle, 'claim'>, Row[]> & { claim: Row } | null>('read_insurance_claim',
      { p_claim_id: id }, 'read the claim');
    return found && { claim: claimOf(found.claim), documents: records('document', found.documents), requests: found.requests.map(requestOf),
      proposals: records('proposal', found.proposals), events: records('event', found.events), transitions: records('transition', found.transitions) };
  }
  async listByOrg(orgId: string) {
    const rows = await this.rpc<Array<{ claim: Row; openRequest: Row | null }>>('list_org_insurance_claims', { p_org_id: orgId }, 'list claims');
    return rows.map(({ claim, openRequest }) => ({ claim: claimOf(claim), openRequest: openRequest && requestOf(openRequest) }));
  }
  async queue(query: ClaimQueueQuery) {
    let rows = this.numbered(CLAIM_COLUMNS, query.before, query.limit);
    switch (query.queue) {
      case 'open': rows = rows.in('state', HANDLED); break;
      case 'unassigned': rows = rows.in('state', HANDLED).is('assigned_to', null); break;
      case 'mine': rows = rows.in('state', OPEN).eq('assigned_to', query.userId); break;
      case 'circumstances': rows = rows.eq('state', 'circumstance_noted'); break;
      case 'closed': rows = rows.in('state', ['closed', 'withdrawn']); break;
    }
    return (await this.read(rows, 'read the claims queue')).map(claimOf);
  }
  async exposure() {
    const rows = await this.every(before => this.numbered('case_seq,case_number,policy_number,reported_at,state,reserve_cents,settlement', before, PAGE),
      'read the claims exposure');
    return rows.map(claimOf).map(({ case_number, policy_number, reported_at, state, reserve_cents, settlement }) =>
      ({ case_number, policy_number, reported_at, state, reserve_cents, settlement }));
  }
  async hasOpenClaim(orgId: string) {
    return (await this.read(this.client.from('insurance_claims').select('id').eq('org_id', orgId).in('state', OPEN).limit(1), 'look for an open claim')).length > 0;
  }
  async apply(change: ClaimChange) {
    return claimOf(await this.rpc('apply_insurance_claim_change', { p_change: change }, 'change the claim'));
  }

  async addDocument(document: ClaimDocumentRecord, limit: number) {
    return record<ClaimDocumentRecord>('document', await this.rpc('add_insurance_claim_document',
      { p_document: document, p_limit: documentCap(document, limit) }, 'add the document'));
  }
  async removeDraftDocument(claimId: string, documentId: string) {
    const row = await this.rpc<Row | null>('remove_draft_claim_document', { p_claim_id: claimId, p_document_id: documentId }, 'remove the document');
    return row && record<ClaimDocumentRecord>('document', row);
  }
  async logDocumentAccess(access: ClaimDocumentAccessRecord) {
    await this.rpc('log_claim_document_access', { p_access: access }, 'log the access to the document');
  }
  async documentsOfClosedBefore(before: string, limit: number) {
    const rows = await this.rpc<Array<{ document: Row; claim: Row }>>('claim_documents_to_purge', { p_before: before, p_limit: limit },
      'list the documents to purge');
    return rows.map(({ document, claim }) => ({ document: record<ClaimDocumentRecord>('document', document), claim: claimOf(claim) }));
  }
  async markDocumentPurged(documentId: string, at: string) {
    await this.rpc('mark_claim_document_purged', { p_document_id: documentId, p_at: at }, 'mark the document purged');
  }

  // An open claim always has its number, so the pages go by it.
  async openClaims() {
    return (await this.every(before => this.numbered(CLAIM_COLUMNS, before, PAGE).in('state', OPEN), 'list open claims')).map(claimOf);
  }
  async openRequests() { return (await this.rpc<Row[]>('open_claim_info_requests', {}, 'list open requests')).map(requestOf); }
  async enqueue(claimId: string, messages: ClaimMessages, at: string) {
    await this.rpc('enqueue_claim_messages', { p_claim_id: claimId, p_messages: messages, p_at: at }, 'enqueue messages');
  }
  async leaseEmails(now: string, leaseUntil: string, limit: number) {
    return records<ClaimEmailRecord & { case_number: string }>('email',
      await this.rpc('lease_claim_emails', { p_now: now, p_until: leaseUntil, p_limit: limit }, 'lease emails'));
  }
  async settleEmail(id: string, outcome: { sentAt: string } | { retryAt: string } | { failedAt: string }) {
    await this.rpc('settle_claim_email', { p_id: id, p_sent_at: 'sentAt' in outcome ? outcome.sentAt : null,
      p_retry_at: 'retryAt' in outcome ? outcome.retryAt : null, p_failed_at: 'failedAt' in outcome ? outcome.failedAt : null }, 'settle the email');
  }

  async notices(userId: string, limit: number) {
    const { unread, notices } = await this.rpc<{ unread: number; notices: Row[] }>('list_claim_notices', { p_user_id: userId, p_limit: limit }, 'list notices');
    return { unread, notices: records<ClaimNoticeRecord & { case_number: string }>('notice', notices) };
  }
  async readNotices(userId: string, which: { ids: string[] } | { upTo: string }, at: string) {
    await this.rpc('read_claim_notices', { p_user_id: userId, p_ids: 'ids' in which ? which.ids : [], p_up_to: 'upTo' in which ? which.upTo : null,
      p_at: at }, 'mark notices as read');
  }

  async settings(orgId: string) {
    const [row] = await this.read(this.client.from('insurance_claim_settings').select('notify_admins').eq('org_id', orgId), 'read claim settings');
    return { notify_admins: row?.notify_admins === true };
  }
  async setSettings(orgId: string, settings: { notify_admins: boolean }, at: string) {
    await this.rpc('set_insurance_claim_settings', { p_org_id: orgId, p_notify_admins: settings.notify_admins, p_at: at }, 'write claim settings');
  }

  async opsRoles(userId: string) {
    return (await this.read(this.client.from('arca_ops_roles').select('role').eq('user_id', userId).order('role'), 'read claims roles'))
      .map(row => row.role as OpsRole);
  }
  async opsHolders(role: OpsRole) {
    return (await this.read(this.client.from('arca_ops_roles').select('user_id').eq('role', role).order('user_id'), 'list who holds a claims role'))
      .map(row => row.user_id as string);
  }
  grantOpsRole(userId: string, role: OpsRole, grantedBy: string | null, audit: { actor: AuditActor; at: string }) {
    return this.rpc<boolean>('grant_ops_role', { p_user_id: userId, p_role: role, p_granted_by: grantedBy, p_audit: audit.actor, p_at: audit.at },
      'grant the claims role');
  }
  revokeOpsRole(userId: string, role: OpsRole, audit: { actor: AuditActor; at: string }) {
    return this.rpc<boolean>('revoke_ops_role', { p_user_id: userId, p_role: role, p_audit: audit.actor, p_at: audit.at }, 'revoke the claims role');
  }

  private async rpc<T = Row>(fn: string, args: Record<string, unknown>, operation: string): Promise<T> {
    const { data, error } = await this.client.rpc(fn, args);
    if (error) throw translate(error, operation);
    return data as T;
  }
  private async read(query: PromiseLike<{ data: unknown; error: PostgrestError | null }>, operation: string): Promise<Row[]> {
    const { data, error } = await query;
    if (error) throw translate(error, operation);
    return (data ?? []) as Row[];
  }
  /** Claims with a number, newest first, from the one after `before`. */
  private numbered(columns: string, before: number | null, limit: number) {
    const rows = this.client.from('insurance_claims').select(columns).gt('case_seq', 0).order('case_seq', { ascending: false }).limit(limit);
    return before === null ? rows : rows.lt('case_seq', before);
  }
  /** Every row of a query by case number, a page at a time. */
  private async every(page: (before: number | null) => Parameters<SupabaseClaimsRepository['read']>[0], operation: string): Promise<Row[]> {
    const all: Row[] = [];
    for (;;) {
      const rows = await this.read(page(all.length ? all.at(-1)!.case_seq as number : null), operation);
      all.push(...rows);
      if (rows.length < PAGE) return all;
    }
  }
}
