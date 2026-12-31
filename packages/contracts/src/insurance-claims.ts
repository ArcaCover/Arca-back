import { z } from 'zod';

// Insurance claims (DN-15, contracts 0.8.0): what a firm reports against its policy and how ARCA handles it.
// "Claim" alone already names the ticket that saves a scan (`ClaimResponse`, POST /claims) and a website statement (`Claim`), so
// everything here is `InsuredClaim*` (what the firm sees) or `OpsClaim*` (what ARCA sees). The two sides are separate shapes and
// neither extends the other: a reserve, a note or a coverage analysis cannot reach the firm by forgetting to filter it.
//
// None of these routes may be called unless `/me` says `claimsEnabled`: a back without claims does not have them.
//
// The firm (/orgs/:id/claims). Every write but the documents' answers the InsuredClaimView as it stands, with its new revision.
//   GET    /                                   InsuredClaimList
//   POST   /                          (no body) 201 InsuredClaimView: an empty draft
//   GET    /:claimId                           InsuredClaimView
//   PATCH  /:claimId                           SaveFnolRequest
//   POST   /:claimId/submit                    ClaimRevisionRequest
//   POST   /:claimId/withdraw                  ClaimRevisionRequest
//   POST   /:claimId/convert                   ConvertCircumstanceRequest
//   POST   /:claimId/info                      AnswerInfoRequest
//   POST   /:claimId/review-request            ClaimReviewRequest
//   POST   /:claimId/documents                 multipart: ClaimDocumentFields and `file`; 201 ClaimDocumentReceipt
//   DELETE /:claimId/documents/:documentId     204, only while the claim is a draft
//   POST   /:claimId/documents/:documentId/link   (no body) ClaimDocumentLink
//   GET and PATCH /orgs/:id/claim-settings     ClaimSettings, for those with `org.update`
// The person: GET /notifications ClaimNoticeList, POST /notifications/read ReadNoticesRequest, 204.
// ARCA (/admin/claims).
//   GET    /?queue=&before=&limit=             OpsClaimPage
//   GET    /exposure                           OpsClaimExposure
//   GET    /handlers                           OpsHandlerList
//   GET    /:claimId                           OpsClaimDetail
//   GET    /:claimId/log                       OpsClaimLog
//   POST   /:claimId/commands                  OpsClaimCommandRequest, OpsClaimCommandResponse
//   POST   /:claimId/documents                 as the firm's
//   POST   /:claimId/documents/:documentId/link   (no body) ClaimDocumentLink
//
// Every write says the revision it read, and one that is no longer the claim's answers 409 `claim_changed` with nothing written. The
// firm's revision counts only what the firm can see (its report, the moves, the requests), so a note or a reserve saved by ARCA never
// makes the firm's next write fail; the console's counts every command. Documents move neither: not uploading, removing or opening one.

// ---------------------------------------------------------------------------------------------------------------- vocabulary

export const CLAIM_STATES = [
  'draft', 'submitted', 'acknowledged', 'circumstance_noted', 'triage', 'info_requested', 'coverage_review', 'investigation',
  'decision_pending', 'accepted', 'partial', 'denied', 'response_active', 'settlement_agreed', 'payment_pending', 'resolved', 'closed',
  'reopened', 'withdrawn',
] as const;
export type ClaimState = (typeof CLAIM_STATES)[number];

export const INSURED_CLAIM_LABELS = [
  'Draft', 'Under review', 'Action needed', 'Covered — in progress', 'Not covered', 'Resolved', 'Closed', 'Withdrawn', 'Logged',
] as const;
export type InsuredClaimLabel = (typeof INSURED_CLAIM_LABELS)[number];
/** The only name of a state the firm ever reads (spec §1.2). */
export const INSURED_LABEL_OF: Readonly<Record<ClaimState, InsuredClaimLabel>> = Object.freeze({
  draft: 'Draft', submitted: 'Under review', acknowledged: 'Under review', circumstance_noted: 'Logged', triage: 'Under review',
  info_requested: 'Action needed', coverage_review: 'Under review', investigation: 'Under review', decision_pending: 'Under review',
  accepted: 'Covered — in progress', partial: 'Covered — in progress', denied: 'Not covered', response_active: 'Covered — in progress',
  settlement_agreed: 'Covered — in progress', payment_pending: 'Covered — in progress', resolved: 'Resolved', closed: 'Closed',
  reopened: 'Under review', withdrawn: 'Withdrawn',
});

/** `third`: somebody else claims against the firm. `first`: the firm's own costs. */
export const CLAIM_PARTIES = ['third', 'first'] as const;
export type ClaimParty = (typeof CLAIM_PARTIES)[number];

export const CLAIM_COVERAGE_CODES = [
  'ai_work_product_errors', 'ai_regulatory_sanctions', 'ai_bias_discrimination', 'ai_privacy_confidentiality',
  'error_remediation', 'ai_forensic_investigation', 'crisis_management', 'regulatory_compliance_costs',
] as const;
export type ClaimCoverageCode = (typeof CLAIM_COVERAGE_CODES)[number];
export const CLAIM_COVERAGES: Readonly<Record<ClaimCoverageCode, { readonly label: string; readonly party: ClaimParty }>> = Object.freeze({
  ai_work_product_errors: { label: 'AI Work Product Errors', party: 'third' },
  ai_regulatory_sanctions: { label: 'AI Regulatory Sanctions', party: 'third' },
  ai_bias_discrimination: { label: 'AI Bias & Discrimination', party: 'third' },
  ai_privacy_confidentiality: { label: 'AI Privacy & Confidentiality Breach', party: 'third' },
  error_remediation: { label: 'Error Remediation', party: 'first' },
  ai_forensic_investigation: { label: 'AI Forensic Investigation', party: 'first' },
  crisis_management: { label: 'Crisis Management', party: 'first' },
  regulatory_compliance_costs: { label: 'Regulatory Compliance Costs', party: 'first' },
});

export const INCIDENT_CATEGORY_CODES = [
  'work_product_harm', 'regulator_sanction', 'bias_claim', 'data_exposure', 'fix_needed', 'investigate_ai', 'reputation_crisis',
  'compliance_cost', 'other',
] as const;
export type IncidentCategoryCode = (typeof INCIDENT_CATEGORY_CODES)[number];
/** Spec §3.1: the words the firm chooses from, and the coverage each one points to. `other` has neither: triage classifies it. */
export const INCIDENT_CATEGORIES: Readonly<Record<IncidentCategoryCode,
  { readonly label: string; readonly coverage: ClaimCoverageCode | null; readonly party: ClaimParty | null }>> = Object.freeze({
  work_product_harm: { label: 'A client says our AI-assisted work caused them harm', coverage: 'ai_work_product_errors', party: 'third' },
  regulator_sanction: { label: 'A court, regulator, or bar is sanctioning or investigating us over AI use',
    coverage: 'ai_regulatory_sanctions', party: 'third' },
  bias_claim: { label: 'Someone claims our AI treated people unfairly or with bias', coverage: 'ai_bias_discrimination', party: 'third' },
  data_exposure: { label: 'Confidential or client data was exposed through an AI tool', coverage: 'ai_privacy_confidentiality', party: 'third' },
  fix_needed: { label: 'We need to fix or redo work an AI tool got wrong', coverage: 'error_remediation', party: 'first' },
  investigate_ai: { label: 'We need to investigate what an AI tool actually did', coverage: 'ai_forensic_investigation', party: 'first' },
  reputation_crisis: { label: "We're facing reputational fallout and need help managing it", coverage: 'crisis_management', party: 'first' },
  compliance_cost: { label: 'We have to spend to comply with a regulator over AI', coverage: 'regulatory_compliance_costs', party: 'first' },
  other: { label: 'Something else / not sure', coverage: null, party: null },
});

export const DEMAND_KINDS = ['demand_letter', 'lawsuit', 'regulator_notice', 'bar_complaint'] as const;
export type DemandKind = (typeof DEMAND_KINDS)[number];
/** `court` and `regulator` shorten ARCA's coverage target to 24 hours (spec §6). */
export const CLAIM_DEADLINE_KINDS = ['court', 'regulator', 'other'] as const;
export type ClaimDeadlineKind = (typeof CLAIM_DEADLINE_KINDS)[number];

/**
 * ARCA's roles over claims. A person may hold several. The spec's fourth, `arca_admin`, is the platform administrator that already
 * exists (`/me` says `platformAdmin`): that person sees the queue and the exposure table, and no content.
 */
export const OPS_ROLES = ['claims_handler', 'claims_lead', 'underwriter'] as const;
export type OpsRole = (typeof OPS_ROLES)[number];

export const CLAIM_FILE_TYPES = {
  'application/pdf': 'PDF',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'DOCX',
  'image/jpeg': 'JPEG',
  'image/png': 'PNG',
} as const;
export type ClaimFileType = keyof typeof CLAIM_FILE_TYPES;
export const CLAIM_FILE_MAX_BYTES = 20 * 1024 * 1024;
/** In one first report, or conversion, and in one request for information. */
export const CLAIM_FILES_MAX = 10;
export const CLAIM_AI_SYSTEMS_MAX = 20;
export const CLAIM_DEADLINES_MAX = 20;
export const CLAIM_INFO_ITEMS_MAX = 20;

/** The `error` of a refused claims request, beside the codes the webapp already uses. All of them come as a ScanErrorResponse. */
export const CLAIM_ERROR_CODES = [
  /** 409: the organization holds no issued policy. */
  'claim_no_policy',
  /** 409: somebody changed the claim since it was read. */
  'claim_changed',
  /** 409: the claim's state, or the person's role in it, does not allow this move. */
  'claim_move_refused',
  /** 422: something the move requires is missing. */
  'claim_incomplete',
  /** 413 and 415, and 409 for the count. */
  'claim_file_too_large', 'claim_file_type', 'claim_file_limit',
] as const;
export type ClaimErrorCode = (typeof CLAIM_ERROR_CODES)[number];

// ------------------------------------------------------------------------------------------------------------ shared, private

const id = z.string().uuid();
const timestamp = z.string().datetime();
/** A calendar day in America/New_York. */
const day = z.string().date();
const cents = z.number().int().nonnegative().max(1_000_000_000_00);
const revision = z.number().int().positive();
const seq = z.number().int().positive();
const text = (max: number) => z.string().trim().min(1).max(max);
const caseNumber = z.string().regex(/^ARCA-CLM-\d{4}-\d{6,}$/);
const fileType = z.enum(Object.keys(CLAIM_FILE_TYPES) as [ClaimFileType, ...ClaimFileType[]]);
const label = z.enum(INSURED_CLAIM_LABELS);
const state = z.enum(CLAIM_STATES);
const category = z.enum(INCIDENT_CATEGORY_CODES);
const coverage = z.enum(CLAIM_COVERAGE_CODES);
const demandKind = z.enum(DEMAND_KINDS);
const deadline = z.object({ kind: z.enum(CLAIM_DEADLINE_KINDS), date: day }).strict();
const phone = z.string().trim().max(20).regex(/^\+?[0-9 ().-]+$/)
  .refine(value => { const digits = value.replace(/\D/g, '').length; return digits >= 10 && digits <= 15; }, 'Not a phone number');
const unique = <T>(items: readonly T[]) => new Set(items).size === items.length;

// ------------------------------------------------------------------------------------------------------- the first report (FNOL)

/**
 * The first report while it is being written: PATCH /orgs/:id/claims/:claimId replaces it whole, so everything may still be blank.
 * What it takes to send it is `FnolSubmission`.
 */
export const FnolDraft = z.object({
  awarenessDate: day.nullable(),
  /** `exists` is null until the firm answers. */
  demand: z.object({ exists: z.boolean().nullable(), kind: demandKind.nullable(), receivedDate: day.nullable() }).strict(),
  incidentCategory: category.nullable(),
  shortDescription: z.string().trim().max(600),
  aiSystems: z.array(z.object({ vendor: z.string().trim().max(120), tool: z.string().trim().max(120),
    version: z.string().trim().max(60).nullable() }).strict()).max(CLAIM_AI_SYSTEMS_MAX),
  contact: z.object({ name: z.string().trim().max(120), email: z.string().trim().max(320), phone: z.string().trim().max(20) }).strict(),
  deadlines: z.array(z.object({ kind: z.enum(CLAIM_DEADLINE_KINDS).nullable(), date: day.nullable() }).strict()).max(CLAIM_DEADLINES_MAX),
}).strict();
export const EMPTY_FNOL: z.infer<typeof FnolDraft> = Object.freeze({
  awarenessDate: null, demand: { exists: null, kind: null, receivedDate: null }, incidentCategory: null, shortDescription: '',
  aiSystems: [], contact: { name: '', email: '', phone: '' }, deadlines: [],
});

const demandDetails = z.object({ kind: demandKind, receivedDate: day }).strict();
/**
 * A first report that can be sent (spec §3): the stored draft must parse as this, and with a demand it also needs at least one
 * document of it. The dates cannot be in the future; the back checks that against its own clock.
 */
export const FnolSubmission = z.object({
  awarenessDate: day,
  demand: z.discriminatedUnion('exists', [
    z.object({ exists: z.literal(true), kind: demandKind, receivedDate: day }).strict(),
    z.object({ exists: z.literal(false), kind: z.null(), receivedDate: z.null() }).strict(),
  ]),
  incidentCategory: category,
  shortDescription: text(600),
  aiSystems: z.array(z.object({ vendor: text(120), tool: text(120), version: z.string().trim().max(60).nullable() }).strict())
    .min(1).max(CLAIM_AI_SYSTEMS_MAX),
  contact: z.object({ name: text(120), email: z.string().trim().toLowerCase().email().max(320), phone }).strict(),
  deadlines: z.array(deadline).max(CLAIM_DEADLINES_MAX),
}).strict();

/** Whether sending this report notes a circumstance (row 2b) instead of opening an active claim: third-party, and nobody demands yet. */
export function isCircumstance(report: { incidentCategory: IncidentCategoryCode; demand: { exists: boolean } }): boolean {
  return INCIDENT_CATEGORIES[report.incidentCategory].party === 'third' && !report.demand.exists;
}

// ------------------------------------------------------------------------------------------------------------------ documents

/** `demand`: what the other side sent. `info`: a third party's document answering a request. */
export const CLAIM_DOCUMENT_PURPOSES = ['demand', 'info'] as const;
export type ClaimDocumentPurpose = (typeof CLAIM_DOCUMENT_PURPOSES)[number];
export const ClaimDocumentView = z.object({
  id, purpose: z.enum(CLAIM_DOCUMENT_PURPOSES), name: z.string().min(1).max(255), contentType: fileType,
  sizeBytes: z.number().int().positive().max(CLAIM_FILE_MAX_BYTES), uploadedAt: timestamp,
  /** ARCA staff are never named to the firm: null means ARCA uploaded it, or the person's profile is gone. */
  uploadedBy: z.string().email().nullable(),
  /** False once the retention period removed the file; the record stays. */
  available: z.boolean(),
}).strict();
/**
 * The form fields of POST …/documents (multipart/form-data) beside `file`. `itemId` names the requested item an `info` document
 * answers, and only comes with that purpose.
 */
export const ClaimDocumentFields = z.discriminatedUnion('purpose', [
  z.object({ purpose: z.literal('demand') }).strict(),
  z.object({ purpose: z.literal('info'), itemId: id }).strict(),
]);
/** What an upload answers: enough to show it, and nothing that a member may not read of the others'. */
export const ClaimDocumentReceipt = z.object({ id, name: z.string().min(1).max(255), contentType: fileType,
  sizeBytes: z.number().int().positive().max(CLAIM_FILE_MAX_BYTES), uploadedAt: timestamp }).strict();
/** POST …/documents/:documentId/link: a signed address that works for minutes. Asking for it is what the access log records. */
export const ClaimDocumentLink = z.object({ url: z.string().url(), expiresAt: timestamp }).strict();

// ------------------------------------------------------------------------------------------------------- requested information

/** `answer`: written by the firm. `document`: a document somebody outside the firm produced, never the firm's own work product. */
export const CLAIM_INFO_KINDS = ['answer', 'document'] as const;
export type ClaimInfoKind = (typeof CLAIM_INFO_KINDS)[number];
/** A claim has one open request at most: while there is one, ARCA cannot open another. */
export const ClaimInfoRequestView = z.object({
  id, requestedAt: timestamp, dueDate: day,
  status: z.enum(['open', 'answered', 'closed']), answeredAt: timestamp.nullable(),
  items: z.array(z.object({
    id, kind: z.enum(CLAIM_INFO_KINDS), prompt: z.string().min(1), answer: z.string().nullable(), documents: z.array(ClaimDocumentView),
  }).strict()).min(1),
}).strict();
/**
 * The open request as a member sees it: what is asked, whether each document is already there, and only the files they sent themselves.
 * The answers and the files of the others can name a confidential matter.
 */
export const ContributorInfoRequest = z.object({
  id, requestedAt: timestamp, dueDate: day,
  items: z.array(z.object({
    id, kind: z.enum(CLAIM_INFO_KINDS), prompt: z.string().min(1), hasDocument: z.boolean(), ownDocuments: z.array(ClaimDocumentReceipt),
  }).strict()).min(1),
}).strict();
/** One answer per `answer` item; every `document` item needs a file uploaded before. */
export const AnswerInfoRequest = z.object({
  revision, requestId: id, answers: z.array(z.object({ itemId: id, answer: text(5000) }).strict()).max(CLAIM_INFO_ITEMS_MAX)
    .refine(answers => unique(answers.map(answer => answer.itemId)), 'An item is answered twice'),
}).strict();

// ------------------------------------------------------------------------------------------------------------- the firm's side

/** What the person reading may do now. The back decides; the front only shows the buttons. */
export const INSURED_CLAIM_ACTIONS = ['edit', 'submit', 'answer_info', 'convert', 'request_review', 'withdraw'] as const;
export type InsuredClaimAction = (typeof INSURED_CLAIM_ACTIONS)[number];

const insuredStatus = {
  id,
  /** Null until the report is sent. */
  caseNumber: caseNumber.nullable(),
  label,
  /** The day the draft was started, or the moment the report was received. */
  createdAt: timestamp, reportedAt: timestamp.nullable(),
};
/** A row of the list: all that a viewer ever sees of a claim. */
export const InsuredClaimSummary = z.object({
  ...insuredStatus,
  /** Set while ARCA waits for the firm, for those who may answer; otherwise null. */
  infoDueDate: day.nullable(),
}).strict();
/** GET /orgs/:id/claims. Drafts are listed only for those who can open claims. `canOpen` also needs an issued policy. */
export const InsuredClaimList = z.object({ claims: z.array(InsuredClaimSummary), canOpen: z.boolean() }).strict();

/** The firm's own events (spec §4.1), never the log of operations. */
export const INSURED_CLAIM_EVENTS = [
  'reported', 'circumstance_logged', 'converted', 'info_requested', 'info_provided', 'decision', 'review_requested', 'withdrawn',
  'reopened', 'resolved', 'closed',
] as const;
export type InsuredClaimEvent = (typeof INSURED_CLAIM_EVENTS)[number];
export const CLAIM_DECISIONS = ['accepted', 'partial', 'denied'] as const;
export type ClaimDecision = (typeof CLAIM_DECISIONS)[number];
export const InsuredClaimDecision = z.object({
  result: z.enum(CLAIM_DECISIONS), message: z.string().min(1), decidedAt: timestamp,
  /** The last day to ask for a review; set only on the decision that can be reviewed now. */
  reviewUntil: day.nullable(),
}).strict();

/**
 * GET /orgs/:id/claims/:claimId. What comes depends on the role: `full` for owner and admin, `contributor` for a member and `status`
 * for a viewer. A claim can name a confidential matter, so the last two carry none of its content.
 */
export const InsuredClaimView = z.discriminatedUnion('access', [
  z.object({
    access: z.literal('full'), ...insuredStatus, revision,
    policyNumber: z.string().min(1).nullable(),
    report: FnolDraft, documents: z.array(ClaimDocumentView), infoRequests: z.array(ClaimInfoRequestView),
    timeline: z.array(z.object({ event: z.enum(INSURED_CLAIM_EVENTS), at: timestamp }).strict()),
    /** Every decision the firm was told, newest first: a later one never erases an earlier one. */
    decisions: z.array(InsuredClaimDecision),
    actions: z.array(z.enum(INSURED_CLAIM_ACTIONS)),
  }).strict(),
  z.object({
    access: z.literal('contributor'), ...insuredStatus, revision,
    /** Only while it is open. */
    infoRequest: ContributorInfoRequest.nullable(), actions: z.array(z.literal('answer_info')),
  }).strict(),
  z.object({ access: z.literal('status'), ...insuredStatus }).strict(),
]);

/** Every write to a claim says which revision it read: a claim that changed meanwhile answers `claim_changed`. */
export const SaveFnolRequest = z.object({ revision, report: FnolDraft }).strict();
export const ClaimRevisionRequest = z.object({ revision }).strict();
/** A circumstance somebody now demands on. Needs a `demand` document uploaded before. The deadlines are added to the report's. */
export const ConvertCircumstanceRequest = z.object({ revision, demand: demandDetails,
  deadlines: z.array(deadline).max(CLAIM_DEADLINES_MAX) }).strict();
/** Once per claim, within the window after a denial (DN-15 §3). */
export const ClaimReviewRequest = z.object({ revision, reason: text(2000) }).strict();
/** GET and PATCH /orgs/:id/claim-settings. The owners are always told; the admins only when this is on. */
export const ClaimSettings = z.object({ notifyAdmins: z.boolean() }).strict();

// ---------------------------------------------------------------------------------------------------------- notices in the app

export const CLAIM_CLOCKS = ['human_contact', 'coverage_position', 'insured_response', 'status_update'] as const;
export type ClaimClock = (typeof CLAIM_CLOCKS)[number];

export const CLAIM_NOTICE_KINDS = [
  // To the firm.
  'claim_received', 'circumstance_logged', 'info_requested', 'info_reminder', 'decision_available', 'claim_resolved', 'claim_closed',
  // To ARCA.
  'claim_queued', 'info_provided', 'claim_on_hold', 'urgent_circumstance', 'review_requested', 'target_missed',
] as const;
export type ClaimNoticeKind = (typeof CLAIM_NOTICE_KINDS)[number];
export const ClaimNotice = z.object({
  id, kind: z.enum(CLAIM_NOTICE_KINDS), at: timestamp, read: z.boolean(), claimId: id, caseNumber,
  /** The firm's organization on a notice to the firm, which opens in /app/claims; null on one to ARCA, which opens in the console. */
  orgId: id.nullable(),
  /** On `target_missed`, which one: `insured_response` is a request made after acceptance that the firm has not answered. */
  clock: z.enum(CLAIM_CLOCKS).nullable(),
  /** On `info_requested`, `info_reminder` and a missed `insured_response`: the day the answer is or was due. */
  dueDate: day.nullable(),
}).strict();
/** GET /notifications: the person's latest notices, newest first, and how many are unread in all. */
export const ClaimNoticeList = z.object({ notices: z.array(ClaimNotice), unread: z.number().int().nonnegative() }).strict();
/** Some notices, or every one up to a moment: the list holds the latest only, and the unread count holds them all. */
export const ReadNoticesRequest = z.union([z.object({ ids: z.array(id).min(1).max(100) }).strict(), z.object({ upTo: timestamp }).strict()]);

// -------------------------------------------------------------------------------------------------------------- ARCA's console

const person = z.object({ userId: id, email: z.string().email().nullable() }).strict();
const flags = z.object({
  /** Reported more than 30 days after the firm knew. It asks for a look; it never denies. */
  lateNotice: z.boolean(),
  /** Reported after the policy ended and its 60 extended days ran out. */
  outOfPeriod: z.boolean(),
  /** The firm did not answer in time. */
  onHold: z.boolean(),
  /** A court or regulator deadline came with the report. */
  urgent: z.boolean(),
  /** No state change or communication for ten business days. */
  updateDue: z.boolean(),
}).strict();
/** A running target. `paused` while ARCA waits for the firm. */
const clock = z.object({ clock: z.enum(CLAIM_CLOCKS), dueAt: timestamp, overdue: z.boolean(), paused: z.boolean() }).strict();

/**
 * `open`: being handled, circumstances aside. `mine`: those of `open` and `circumstances` assigned to the person asking. `unassigned`:
 * those of `open` nobody has. `circumstances`: noted, with no claim yet. `closed`: closed, and withdrawn after being sent. Without
 * `queue` it is `open`; `limit` goes up to 100 and is 50 without it; `before` is the `nextBefore` of the page read last.
 */
export const OPS_CLAIM_QUEUES = ['open', 'mine', 'unassigned', 'circumstances', 'closed'] as const;
export type OpsClaimQueue = (typeof OPS_CLAIM_QUEUES)[number];
/** GET /admin/claims?queue=&before=&limit=. Nothing here is content: neither the firm, nor what happened, nor who claims. */
export const OpsClaimRow = z.object({
  id, caseNumber, state, revision, reportedAt: timestamp, assignedTo: person.nullable(), flags, nextDue: clock.nullable(),
  /** Whether the person asking may open the case. */
  canOpen: z.boolean(),
  /** Whether the person asking may take it: a handler, and nobody has it. */
  canTake: z.boolean(),
}).strict();
export const OpsClaimPage = z.object({ claims: z.array(OpsClaimRow), nextBefore: seq.nullable() }).strict();

/** GET /admin/claims/exposure: that a claim exists and its amount, which is all an underwriter may see (spec §2.2). */
export const OpsClaimExposureRow = z.object({
  caseNumber, policyNumber: z.string().min(1), reportedAt: timestamp, open: z.boolean(),
  amountCents: cents.nullable(), amountKind: z.enum(['settlement', 'reserve']).nullable(),
}).strict();
export const OpsClaimExposure = z.object({ claims: z.array(OpsClaimExposureRow) }).strict();
/** GET /admin/claims/handlers: who a lead can assign a claim to. */
export const OpsHandlerList = z.object({ handlers: z.array(person) }).strict();

export const RETRO_CHECKS = ['met', 'not_met', 'no_retroactive_date'] as const;
export type RetroCheck = (typeof RETRO_CHECKS)[number];
const coverageReview = z.object({
  /** Null until somebody checks it. */
  inForce: z.boolean().nullable(), withinPeriod: z.boolean().nullable(), withinRetro: z.enum(RETRO_CHECKS).nullable(),
  triggered: z.array(coverage).refine(unique, 'A coverage appears twice'), reservationOfRights: z.boolean(),
}).strict();
/** What the handler collects after the report (spec §3), none of it asked in the first report. */
const narrative = z.object({
  incidentDescription: z.string().trim().max(20000), aiOutputDescription: z.string().trim().max(20000),
  aiHowUsed: z.string().trim().max(20000), harmDescription: z.string().trim().max(20000), affectedMatterRef: z.string().trim().max(2000),
}).strict();
const causation = z.object({
  system: z.string().trim().max(2000), input: z.string().trim().max(20000), output: z.string().trim().max(20000),
  howUsed: z.string().trim().max(20000), reviewProcess: z.string().trim().max(20000), linkToHarm: z.string().trim().max(20000),
}).strict();
const breakdown = z.object({ indemnityCents: cents, defenseCents: cents, firstPartyCents: cents }).strict();
const cost = z.object({ description: text(300), amountCents: cents }).strict();

export const COMMUNICATION_CHANNELS = ['email', 'phone', 'letter', 'meeting', 'other'] as const;
export const OPS_CLAIM_EVENTS = ['assigned', 'reserve_set', 'note', 'communication', 'policy_changed', 'category_confirmed',
  'proposal_returned', 'demand_recorded', 'info_requested', 'info_provided', 'info_closed', 'settlement_agreed', 'payable_computed',
  'resolved'] as const;
/**
 * What was done on a claim, beside its moves: internal, and only ever added to. An amount, an outcome or a request replaced by a later
 * one stays here, with who did it: `amountCents` is the reserve, the settlement or the payable, and `text` the note or the details.
 */
export const OpsClaimEventView = z.object({
  id, at: timestamp, kind: z.enum(OPS_CLAIM_EVENTS), actor: person.nullable(), text: z.string().nullable(),
  /** What went from one value to another: the assignee's email, the category's code or the policy's number. */
  change: z.object({ from: z.string().nullable(), to: z.string().nullable() }).strict().nullable(),
  communication: z.object({ channel: z.enum(COMMUNICATION_CHANNELS), direction: z.enum(['inbound', 'outbound']), with: z.string().min(1),
    occurredOn: day }).strict().nullable(),
  amountCents: cents.nullable(),
}).strict();

/** A document as ARCA sees it: with who sent it, on either side. */
export const OpsClaimDocumentView = ClaimDocumentView.omit({ uploadedBy: true }).extend({
  uploadedBy: person, uploadedByArca: z.boolean() }).strict();
export const OpsClaimInfoRequestView = z.object({
  id, requestedAt: timestamp, requestedBy: person, dueDate: day, status: z.enum(['open', 'answered', 'closed']), endedAt: timestamp.nullable(),
  items: z.array(z.object({
    id, kind: z.enum(CLAIM_INFO_KINDS), prompt: z.string().min(1), answer: z.string().nullable(), documents: z.array(OpsClaimDocumentView),
  }).strict()).min(1),
}).strict();

const policyChoice = z.object({ id, number: z.string().min(1), effectiveFrom: day, effectiveTo: day }).strict();
export const OpsClaimProposalView = z.object({
  id, result: z.enum(CLAIM_DECISIONS), reason: z.string().min(1), message: z.string().min(1), proposedBy: person, proposedAt: timestamp,
  status: z.enum(['open', 'approved', 'returned']), reviewedBy: person.nullable(), reviewedAt: timestamp.nullable(),
  selfApproved: z.boolean(), reviewNote: z.string().nullable(),
}).strict();

/** What the console may offer now, for this person and this state. The names are the commands' types. */
export const OPS_CLAIM_COMMANDS = [
  'take', 'assign', 'confirm_category', 'change_policy', 'save_narrative', 'add_note', 'log_communication',
  'request_info', 'close_info_request', 'record_demand', 'log_circumstance', 'handle_circumstance', 'convert_circumstance',
  'start_coverage_review', 'save_coverage', 'set_reserve', 'start_investigation', 'save_investigation', 'send_to_decision',
  'propose_decision', 'approve_decision', 'return_decision',
  'start_response', 'save_response', 'agree_settlement', 'compute_payable', 'revise_settlement', 'resolve', 'reopen',
] as const;
export type OpsClaimCommandType = (typeof OPS_CLAIM_COMMANDS)[number];

/** GET /admin/claims/:claimId, for the assigned handler and the leads only. */
export const OpsClaimDetail = z.object({
  id, caseNumber, state, label, revision, insuredName: z.string().min(1), orgId: id,
  policy: policyChoice.extend({ limitCents: cents }).strict(),
  /** The firm's other issued policies, for a claim attached to the wrong one. */
  otherPolicies: z.array(policyChoice),
  reportedAt: timestamp, convertedAt: timestamp.nullable(), daysSinceAwareness: z.number().int().nonnegative(),
  /** The first day on which a report under this policy is out of period. */
  reportingEndsOn: day,
  flags, clocks: z.array(clock), assignedTo: person.nullable(),
  report: FnolSubmission, confirmedCategory: category.nullable(),
  narrative, documents: z.array(OpsClaimDocumentView), infoRequests: z.array(OpsClaimInfoRequestView),
  coverage: coverageReview, reserveCents: cents.nullable(),
  investigation: z.object({ causation, forensicVendor: z.string().nullable() }).strict(),
  /** Newest first. */
  proposals: z.array(OpsClaimProposalView),
  response: z.object({ arcaControlsDefense: z.boolean(), counselAssigned: z.string().nullable(), approvedCosts: z.array(cost) }).strict(),
  settlement: z.object({ amountCents: cents, breakdown }).strict().nullable(),
  payment: z.object({
    payableCents: cents.nullable(), payee: z.string().nullable(), retentionCents: cents.nullable(), retentionNote: z.string().nullable(),
    overLimitNote: z.string().nullable(),
    /** There is no payment integration behind these (spec, v1 restriction). */
    disbursementEnabled: z.literal(false), paymentExecuted: z.literal(false),
  }).strict(),
  outcome: z.string().nullable(), lossLessons: z.string().nullable(), resolvedAt: timestamp.nullable(), closedAt: timestamp.nullable(),
  /** The day a denied or resolved claim closes by itself. */
  closesOn: day.nullable(),
  reviewRequest: z.object({ reason: z.string().min(1), at: timestamp }).strict().nullable(),
  events: z.array(OpsClaimEventView),
  commands: z.array(z.enum(OPS_CLAIM_COMMANDS)),
}).strict();

export const CLAIM_ACTOR_TYPES = ['insured', 'operations', 'system'] as const;
export type ClaimActorType = (typeof CLAIM_ACTOR_TYPES)[number];
/** GET /admin/claims/:claimId/log: every move, oldest first (spec §1.2 and §2.2). */
export const OpsClaimTransition = z.object({
  seq, at: timestamp, from: state.nullable(), to: state, actorType: z.enum(CLAIM_ACTOR_TYPES), actor: person.nullable(),
  note: z.string().nullable(),
  /** Only on a decision: who proposed it, who approved it, and whether they are the same person. */
  decision: z.object({ proposedBy: person, approvedBy: person, selfApproved: z.boolean() }).strict().nullable(),
}).strict();
export const OpsClaimLog = z.object({ transitions: z.array(OpsClaimTransition) }).strict();

const command = <T extends OpsClaimCommandType, S extends z.ZodRawShape>(type: T, shape: S) =>
  z.object({ type: z.literal(type), ...shape }).strict();
const note = text(4000);
const optionalNote = note.nullable();
/** One thing ARCA does to a claim. What each stage requires is checked by the move that leaves it (spec §3, DN-15 §4). */
export const OpsClaimCommand = z.discriminatedUnion('type', [
  // Work on the case.
  command('take', {}),
  command('assign', { handlerUserId: id }),
  command('confirm_category', { category }),
  command('change_policy', { policyId: id, note }),
  command('save_narrative', { narrative }),
  command('add_note', { text: note }),
  command('log_communication', { channel: z.enum(COMMUNICATION_CHANNELS), direction: z.enum(['inbound', 'outbound']), with: text(200),
    occurredOn: day, summary: note }),
  // Information from the firm. After acceptance it does not change the state.
  // Without a due date it is the claim's default, in business days.
  command('request_info', { dueDate: day.nullable(),
    items: z.array(z.object({ kind: z.enum(CLAIM_INFO_KINDS), prompt: text(1000) }).strict()).min(1).max(CLAIM_INFO_ITEMS_MAX)
      .refine(items => items.filter(item => item.kind === 'document').length <= CLAIM_FILES_MAX, 'More documents than a request can hold') }),
  command('close_info_request', { note }),
  // A demand, or a deadline, that arrives while an active claim is being handled. The deadlines are added to the report's.
  command('record_demand', { demand: demandDetails.nullable(), deadlines: z.array(deadline).max(CLAIM_DEADLINES_MAX) }),
  // Circumstances.
  command('log_circumstance', { note: optionalNote }),
  command('handle_circumstance', { note }),
  command('convert_circumstance', { demand: demandDetails, deadlines: z.array(deadline).max(CLAIM_DEADLINES_MAX) }),
  // Coverage and investigation.
  command('start_coverage_review', { note: optionalNote }),
  command('save_coverage', { coverage: coverageReview }),
  command('set_reserve', { reserveCents: cents, note: optionalNote }),
  command('start_investigation', { note: optionalNote }),
  command('save_investigation', { causation, forensicVendor: z.string().trim().max(200).nullable() }),
  command('send_to_decision', { note: optionalNote }),
  // The decision, in two steps. `reason` stays inside ARCA; `message` is what the firm reads.
  command('propose_decision', { result: z.enum(CLAIM_DECISIONS), reason: text(10000), message: text(10000) }),
  command('approve_decision', { proposalId: id }),
  command('return_decision', { proposalId: id, note }),
  // After acceptance.
  command('start_response', { note: optionalNote }),
  command('save_response', { arcaControlsDefense: z.boolean(), counselAssigned: z.string().trim().max(200).nullable(), approvedCosts: z.array(cost).max(200) }),
  command('agree_settlement', { breakdown }),
  command('compute_payable', { payee: text(200), retentionCents: cents, retentionNote: note, overLimitNote: optionalNote }),
  command('revise_settlement', { note }),
  command('resolve', { outcome: text(4000), lossLessons: z.string().trim().max(10000).nullable() }),
  command('reopen', { note }),
]);
/** POST /admin/claims/:claimId/commands. Answers the OpsClaimDetail as it stands, or `{ claim: null }` once the person lost access. */
export const OpsClaimCommandRequest = z.object({ revision, command: OpsClaimCommand }).strict();
export const OpsClaimCommandResponse = z.object({ claim: OpsClaimDetail.nullable() }).strict();

// --------------------------------------------------------------------------------------------------------------------- types

export type FnolDraft = z.infer<typeof FnolDraft>;
export type FnolSubmission = z.infer<typeof FnolSubmission>;
export type ClaimDocumentView = z.infer<typeof ClaimDocumentView>;
export type ClaimDocumentFields = z.infer<typeof ClaimDocumentFields>;
export type ClaimDocumentLink = z.infer<typeof ClaimDocumentLink>;
export type ClaimInfoRequestView = z.infer<typeof ClaimInfoRequestView>;
export type ContributorInfoRequest = z.infer<typeof ContributorInfoRequest>;
export type ClaimDocumentReceipt = z.infer<typeof ClaimDocumentReceipt>;
export type OpsClaimDocumentView = z.infer<typeof OpsClaimDocumentView>;
export type OpsClaimInfoRequestView = z.infer<typeof OpsClaimInfoRequestView>;
export type AnswerInfoRequest = z.infer<typeof AnswerInfoRequest>;
export type InsuredClaimSummary = z.infer<typeof InsuredClaimSummary>;
export type InsuredClaimList = z.infer<typeof InsuredClaimList>;
export type InsuredClaimDecision = z.infer<typeof InsuredClaimDecision>;
export type InsuredClaimView = z.infer<typeof InsuredClaimView>;
export type SaveFnolRequest = z.infer<typeof SaveFnolRequest>;
export type ClaimRevisionRequest = z.infer<typeof ClaimRevisionRequest>;
export type ConvertCircumstanceRequest = z.infer<typeof ConvertCircumstanceRequest>;
export type ClaimReviewRequest = z.infer<typeof ClaimReviewRequest>;
export type ClaimSettings = z.infer<typeof ClaimSettings>;
export type ClaimNotice = z.infer<typeof ClaimNotice>;
export type ClaimNoticeList = z.infer<typeof ClaimNoticeList>;
export type ReadNoticesRequest = z.infer<typeof ReadNoticesRequest>;
export type OpsClaimRow = z.infer<typeof OpsClaimRow>;
export type OpsClaimPage = z.infer<typeof OpsClaimPage>;
export type OpsClaimExposureRow = z.infer<typeof OpsClaimExposureRow>;
export type OpsClaimExposure = z.infer<typeof OpsClaimExposure>;
export type OpsHandlerList = z.infer<typeof OpsHandlerList>;
export type OpsClaimEventView = z.infer<typeof OpsClaimEventView>;
export type OpsClaimProposalView = z.infer<typeof OpsClaimProposalView>;
export type OpsClaimDetail = z.infer<typeof OpsClaimDetail>;
export type OpsClaimTransition = z.infer<typeof OpsClaimTransition>;
export type OpsClaimLog = z.infer<typeof OpsClaimLog>;
export type OpsClaimCommand = z.infer<typeof OpsClaimCommand>;
export type OpsClaimCommandRequest = z.infer<typeof OpsClaimCommandRequest>;
export type OpsClaimCommandResponse = z.infer<typeof OpsClaimCommandResponse>;
