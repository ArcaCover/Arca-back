import type { ClaimActorType, ClaimClock, ClaimCoverageCode, ClaimDecision, ClaimDocumentPurpose, ClaimFileType, ClaimInfoKind, ClaimNoticeKind,
  ClaimState, FnolDraft, IncidentCategoryCode, OpsClaimEventView, OpsRole, RetroCheck } from '@arca/contracts';
import type { AuditActor } from '../webapp/types.js';

// The records of insurance claims, shaped like the rows of supabase/migrations/*_insurance_claims.sql. Instants are ISO with Z, days are
// YYYY-MM-DD in New York, amounts are integer cents. A record is internal: what the firm reads is built field by field (firm-view.ts).

export type ClaimCoverageReview = { inForce: boolean | null; withinPeriod: boolean | null; withinRetro: RetroCheck | null;
  triggered: ClaimCoverageCode[]; reservationOfRights: boolean };
export type ClaimNarrative = { incidentDescription: string; aiOutputDescription: string; aiHowUsed: string; harmDescription: string;
  affectedMatterRef: string };
export type ClaimInvestigation = { causation: { system: string; input: string; output: string; howUsed: string; reviewProcess: string;
  linkToHarm: string }; forensicVendor: string | null };
export type ClaimResponseWork = { arcaControlsDefense: boolean; counselAssigned: string | null; approvedCosts: Array<{ description: string; amountCents: number }> };
export type ClaimBreakdown = { indemnityCents: number; defenseCents: number; firstPartyCents: number };
export type ClaimPayable = { payableCents: number; payee: string; retentionCents: number; retentionNote: string; overLimitNote: string | null };

export type ClaimRecord = {
  id: string; org_id: string; state: ClaimState; config_version: string;
  /** Every change adds one. */
  revision: number;
  /** Only what the firm can see adds one: a move, its report, a request for information. It is the revision the firm reads and sends. */
  firm_revision: number;
  created_by: string; created_at: string; updated_at: string;
  /** The first report as the firm wrote it. After it is sent, only a demand and its deadlines are ever added to it. */
  report: FnolDraft;
  // Set when it is sent, all together; null in a draft, and in one withdrawn before it was sent.
  /** The order of the case numbers, and the cursor of the queue. */
  case_seq: number | null; case_number: string | null; reported_at: string | null;
  policy_id: string | null; policy_number: string | null; policy_effective_from: string | null; policy_effective_to: string | null;
  policy_limit_cents: number | null; insured_name: string | null;
  days_since_awareness: number | null; late_notice: boolean; out_of_period: boolean;
  /** The first day on which a report under its policy is out of period. */
  reporting_ends_on: string | null;
  converted_at: string | null; urgent: boolean; on_hold_since: string | null;
  assigned_to: string | null; confirmed_category: IncidentCategoryCode | null;
  narrative: ClaimNarrative; coverage: ClaimCoverageReview; reserve_cents: number | null;
  investigation: ClaimInvestigation; response: ClaimResponseWork; settlement: ClaimBreakdown | null; payable: ClaimPayable | null;
  outcome: string | null; loss_lessons: string | null; resolved_at: string | null; closed_at: string | null; closes_on: string | null;
  review_reason: string | null; review_requested_at: string | null;
  // The clocks (DN-15 §6): null once met, and in a circumstance, which has none.
  human_contact_due_at: string | null; coverage_due_at: string | null; coverage_paused_at: string | null;
  /** The last state change or logged communication: what the status-update target counts from. */
  last_update_at: string;
};
/** What a change may write on the claim. The state, the revision, the number and the seal of the report are the store's. */
export type ClaimPatch = Partial<Omit<ClaimRecord, 'id' | 'org_id' | 'state' | 'revision' | 'firm_revision' | 'config_version' | 'created_by' | 'created_at'
  | 'updated_at' | 'case_seq' | 'case_number' | 'reported_at'>>;

export type ClaimTransitionRecord = { seq: number; claim_id: string; from_state: ClaimState | null; to_state: ClaimState;
  actor_type: ClaimActorType; actor_id: string | null; at: string; note: string | null;
  proposed_by: string | null; approved_by: string | null; self_approved: boolean | null };
export type ClaimProposalRecord = { id: string; claim_id: string; result: ClaimDecision; reason: string; message: string;
  proposed_by: string; proposed_at: string; status: 'open' | 'approved' | 'returned'; reviewed_by: string | null; reviewed_at: string | null;
  self_approved: boolean; review_note: string | null };
export type ClaimInfoItemRecord = { id: string; request_id: string; position: number; kind: ClaimInfoKind; prompt: string;
  answer: string | null };
export type ClaimInfoRequestRecord = { id: string; claim_id: string; requested_by: string; requested_at: string; due_date: string;
  status: 'open' | 'answered' | 'closed'; closed_at: string | null; closed_by: string | null; items: ClaimInfoItemRecord[] };
export type ClaimDocumentRecord = { id: string; claim_id: string; purpose: ClaimDocumentPurpose; item_id: string | null; name: string;
  content_type: ClaimFileType; size_bytes: number; object_path: string; uploaded_at: string; uploaded_by: string;
  uploaded_by_type: 'insured' | 'operations'; purged_at: string | null };
export type ClaimDocumentAccessRecord = { id: string; claim_id: string; document_id: string; user_id: string;
  actor_type: 'insured' | 'operations'; at: string };
/** Work that is not a move. `data` is what the view of that kind shows beside the text. */
export type ClaimEventRecord = { id: string; claim_id: string; at: string; kind: OpsClaimEventView['kind']; actor_id: string | null;
  text: string | null; data: Record<string, unknown> };
export type ClaimBundle = { claim: ClaimRecord; documents: ClaimDocumentRecord[]; requests: ClaimInfoRequestRecord[];
  proposals: ClaimProposalRecord[]; events: ClaimEventRecord[]; transitions: ClaimTransitionRecord[] };

export type ClaimNoticeRecord = { id: string; user_id: string; org_id: string | null; claim_id: string; kind: ClaimNoticeKind;
  clock: ClaimClock | null; due_date: string | null; created_at: string; read_at: string | null; dedupe_key: string };
/** An email to send. It is written from the claim when it goes out, so nothing of the case is stored here. */
export type ClaimEmailRecord = { id: string; claim_id: string; to_address: string; kind: ClaimNoticeKind; due_date: string | null;
  dedupe_key: string; created_at: string; attempts: number; next_attempt_at: string; sent_at: string | null; failed_at: string | null };
/**
 * Messages that go in with a change. `dedupe_key` names the message, not the attempt (`<claim>:<kind>:<occurrence>:<recipient>`): one
 * already stored is skipped, so a repeated run tells nobody twice.
 */
export type ClaimMessages = {
  notices: Array<Pick<ClaimNoticeRecord, 'id' | 'user_id' | 'org_id' | 'kind' | 'clock' | 'due_date' | 'dedupe_key'>>;
  emails: Array<Pick<ClaimEmailRecord, 'id' | 'to_address' | 'kind' | 'due_date' | 'dedupe_key'>>;
};
export const NO_MESSAGES: ClaimMessages = Object.freeze({ notices: [], emails: [] });

/** Who acts. For operations the store checks the role again, inside the transaction. */
export type ClaimActor = { type: 'insured' | 'operations'; userId: string } | { type: 'system'; userId: null };
/** One thing done to a claim, whole: all of it is written, in this order, or none of it. */
export type ClaimChange = {
  claimId: string;
  /** The revision the decision was made on: `firm_revision` for the insured. Another one, and nothing is written (ClaimChanged). */
  revision: number;
  at: string; actor: ClaimActor;
  /** For the timer: what it marks must not make a person's next save fail. The revision is still compared. */
  keepRevision?: boolean;
  /** `by: 'system'` is a step that follows by itself (the acknowledgement, the queue). */
  moves?: Array<{ to: ClaimState; by: 'actor' | 'system'; note: string | null }>;
  patch?: ClaimPatch;
  events?: Array<Pick<ClaimEventRecord, 'id' | 'kind' | 'text' | 'data'>>;
  openRequest?: { id: string; due_date: string; items: Array<Pick<ClaimInfoItemRecord, 'id' | 'kind' | 'prompt'>> };
  /** Ends the open request: with the firm's answers, or closed by ARCA without them. */
  endRequest?: { id: string; status: 'answered' | 'closed'; answers: Array<{ itemId: string; answer: string }> };
  propose?: Pick<ClaimProposalRecord, 'id' | 'result' | 'reason' | 'message'>;
  /** With `approved`, the one move must be to the proposal's own result. */
  review?: { proposalId: string; status: 'approved' | 'returned'; note: string | null };
  messages?: ClaimMessages;
};

/** ARCA's own files of a demand, which count apart from the firm's: more than any case needs, so only a mistake meets it. */
export const ARCA_DEMAND_FILES_MAX = 50;
/** How many documents fit beside this one, where `limit` is what the firm's report, its conversion and each request take. */
export const documentCap = (document: Pick<ClaimDocumentRecord, 'purpose' | 'uploaded_by_type'>, limit: number) =>
  document.purpose === 'demand' && document.uploaded_by_type === 'operations' ? ARCA_DEMAND_FILES_MAX : limit;

/** Somebody changed the claim since it was read. */
export class ClaimChanged extends Error { override readonly name = 'ClaimChanged'; }
/** The state, the actor's role or a rule of the store does not allow it. */
export class ClaimMoveRefused extends Error { override readonly name = 'ClaimMoveRefused'; }
export class ClaimDocumentLimit extends Error { override readonly name = 'ClaimDocumentLimit'; }

export type OpsRoleRecord = { user_id: string; role: OpsRole; granted_by: string | null; created_at: string };
export type ClaimQueueQuery = { queue: 'open' | 'unassigned' | 'circumstances' | 'closed'; before: number | null; limit: number }
  | { queue: 'mine'; userId: string; before: number | null; limit: number };

export interface ClaimsRepository {
  /** A draft, with its first row in the log. */
  create(claim: ClaimRecord): Promise<ClaimRecord>;
  get(id: string): Promise<ClaimRecord | null>;
  /** The claim with everything that hangs from it: requests, proposals, events and moves, oldest first. */
  bundle(id: string): Promise<ClaimBundle | null>;
  /**
   * Every claim of the organization, newest first, with its open request if it has one.
   */
  listByOrg(orgId: string): Promise<Array<{ claim: ClaimRecord; openRequest: ClaimInfoRequestRecord | null }>>;
  /** Claims with a number, by it, newest first. `open` leaves the circumstances out; `closed` includes the withdrawn. */
  queue(query: ClaimQueueQuery): Promise<ClaimRecord[]>;
  /** Every claim with a number, newest first: what the underwriter's table is made of. */
  exposure(): Promise<Array<Pick<ClaimRecord, 'case_number' | 'policy_number' | 'reported_at' | 'state' | 'reserve_cents' | 'settlement'>>>;
  hasOpenClaim(orgId: string): Promise<boolean>;
  /** ClaimChanged or ClaimMoveRefused, with nothing written. */
  apply(change: ClaimChange): Promise<ClaimRecord>;

  /**
   * ClaimDocumentLimit past `limit` documents, counted apart for the firm's demand in its report, for the firm's since it was sent and for
   * each request, where one more file of an item leaves a place for each document still missing; ARCA's own of a demand have their cap
   * (`documentCap`). ClaimMoveRefused when the claim takes no such document now: a
   * `demand` one goes in a draft or in any open claim, an `info` one in a `document` item of its open request.
   */
  addDocument(document: ClaimDocumentRecord, limit: number): Promise<ClaimDocumentRecord>;
  /** Only while the claim is a draft. Returns the row it removed, or null when there was none. */
  removeDraftDocument(claimId: string, documentId: string): Promise<ClaimDocumentRecord | null>;
  logDocumentAccess(access: ClaimDocumentAccessRecord): Promise<void>;
  /**
   * The documents still stored whose period is over at an instant, oldest first: of claims closed or withdrawn before it whose policy, if
   * they had one, ended before it too, and of drafts nobody has written or added a file to since.
   */
  documentsOfClosedBefore(before: string, limit: number): Promise<Array<{ document: ClaimDocumentRecord; claim: ClaimRecord }>>;
  markDocumentPurged(documentId: string, at: string): Promise<void>;

  /** For the timer: every open claim, and every open request. */
  openClaims(): Promise<ClaimRecord[]>;
  openRequests(): Promise<ClaimInfoRequestRecord[]>;
  /** Messages with no change to the claim (a reminder, a missed target). */
  enqueue(claimId: string, messages: ClaimMessages, at: string): Promise<void>;
  /** Due emails, each given to one caller only until `leaseUntil`; it counts as an attempt. */
  leaseEmails(now: string, leaseUntil: string, limit: number): Promise<Array<ClaimEmailRecord & { case_number: string }>>;
  settleEmail(id: string, outcome: { sentAt: string } | { retryAt: string } | { failedAt: string }): Promise<void>;

  /**
   * Newest first, with the count of all the unread. Both leave out what the person may no longer see: a firm's notices once they are out of
   * it or it is deleted, and ARCA's (`org_id` null) once they neither handle claims nor lead them.
   */
  notices(userId: string, limit: number): Promise<{ notices: Array<ClaimNoticeRecord & { case_number: string }>; unread: number }>;
  /** Only the person's own, seen or not; any other id is ignored. */
  readNotices(userId: string, which: { ids: string[] } | { upTo: string }, at: string): Promise<void>;

  settings(orgId: string): Promise<{ notify_admins: boolean }>;
  setSettings(orgId: string, settings: { notify_admins: boolean }, at: string): Promise<void>;

  opsRoles(userId: string): Promise<OpsRole[]>;
  opsHolders(role: OpsRole): Promise<string[]>;
  /** False when it changed nothing. Audited in the same step as `ops_role.granted` or `ops_role.revoked`, with no organization. */
  grantOpsRole(userId: string, role: OpsRole, grantedBy: string | null, audit: { actor: AuditActor; at: string }): Promise<boolean>;
  revokeOpsRole(userId: string, role: OpsRole, audit: { actor: AuditActor; at: string }): Promise<boolean>;
}

/** Where the files are. Paths are random and never leave the back; a link works for seconds, and is the only way to a file. */
export interface DocumentStore {
  put(path: string, bytes: Uint8Array, contentType: ClaimFileType): Promise<void>;
  /** Downloads under the file's own name. */
  link(path: string, name: string, seconds: number): Promise<string>;
  /** Nothing to remove is not an error. */
  remove(path: string): Promise<void>;
  /** Throws unless the files are private. Asked once, at start. */
  assertPrivate(): Promise<void>;
}
