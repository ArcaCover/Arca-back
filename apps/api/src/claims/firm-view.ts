import { can, INSURED_LABEL_OF, type ClaimDocumentReceipt, type ClaimDocumentView, type ClaimInfoRequestView, type InsuredClaimAction,
  type InsuredClaimDecision, type InsuredClaimEvent, type InsuredClaimSummary, type InsuredClaimView, type Permission,
  type Role } from '@arca/contracts';
import { addDays } from './calendar.js';
import { WITHDRAWABLE } from './machine.js';
import type { ClaimBundle, ClaimDocumentRecord, ClaimInfoRequestRecord, ClaimRecord, ClaimTransitionRecord } from './types.js';

// What the firm reads of a claim (DN-15 §5, spec §4.1), named field by field: nothing internal can come along with a spread.

export const openRequestOf = (bundle: Pick<ClaimBundle, 'requests'>) => bundle.requests.find(request => request.status === 'open') ?? null;
/** Never sent, even if it was withdrawn since: only who can read a claim's detail knows it exists. */
export const isUnsent = (claim: Pick<ClaimRecord, 'case_number'>) => claim.case_number === null;

/** The last day to ask for the review of a denial, or null when it cannot be asked for: the claim closes by itself the day after. */
function reviewUntil(claim: ClaimRecord, today: string): string | null {
  return claim.state === 'denied' && claim.review_requested_at === null && claim.closes_on !== null && today < claim.closes_on
    ? addDays(claim.closes_on, -1) : null;
}
const PERMISSION: Readonly<Record<InsuredClaimAction, Permission>> = { edit: 'claims.open', submit: 'claims.open', answer_info: 'claims.contribute',
  convert: 'claims.open', request_review: 'claims.open', withdraw: 'claims.withdraw' };
/** What this role may do now. The view offers it and the service refuses by it, so the two never disagree. */
export function firmActions(claim: ClaimRecord, openRequest: ClaimInfoRequestRecord | null, role: Role, today: string): InsuredClaimAction[] {
  const now: Record<InsuredClaimAction, boolean> = { edit: claim.state === 'draft', submit: claim.state === 'draft',
    answer_info: openRequest !== null, convert: claim.state === 'circumstance_noted', request_review: reviewUntil(claim, today) !== null,
    withdraw: (WITHDRAWABLE as readonly string[]).includes(claim.state) };
  return (Object.keys(now) as InsuredClaimAction[]).filter(action => now[action] && can(role, PERMISSION[action]));
}

const statusOf = (claim: ClaimRecord) => ({ id: claim.id, caseNumber: claim.case_number, label: INSURED_LABEL_OF[claim.state],
  createdAt: claim.created_at, reportedAt: claim.reported_at });
export const claimSummary = (claim: ClaimRecord, openRequest: ClaimInfoRequestRecord | null, role: Role): InsuredClaimSummary =>
  ({ ...statusOf(claim), infoDueDate: openRequest && can(role, 'claims.contribute') ? openRequest.due_date : null });

const receipt = (document: ClaimDocumentRecord): ClaimDocumentReceipt => ({ id: document.id, name: document.name, contentType: document.content_type,
  sizeBytes: document.size_bytes, uploadedAt: document.uploaded_at });
/** Nobody at ARCA is named to the firm. */
const documentView = (document: ClaimDocumentRecord, emails: ReadonlyMap<string, string>): ClaimDocumentView => ({ ...receipt(document),
  purpose: document.purpose, uploadedBy: document.uploaded_by_type === 'insured' ? emails.get(document.uploaded_by) ?? null : null,
  available: document.purged_at === null });

/** The event of the firm a move is, if it is one. Information comes from the requests: after acceptance they move nothing. */
function eventOf({ from_state: from, to_state: to }: ClaimTransitionRecord): InsuredClaimEvent | null {
  switch (to) {
    case 'submitted': return from === 'draft' ? 'reported' : 'converted';
    // ARCA may take a circumstance as a claim with no demand yet: for the firm it is the same step.
    case 'triage': return from === 'circumstance_noted' ? 'converted' : from === 'denied' ? 'review_requested' : null;
    case 'circumstance_noted': return 'circumstance_logged';
    case 'accepted': case 'partial': case 'denied': return 'decision';
    case 'withdrawn': case 'reopened': case 'resolved': case 'closed': return to;
    default: return null;
  }
}
function timeline(bundle: ClaimBundle) {
  const events: Array<{ event: InsuredClaimEvent; at: string }> = [];
  for (const move of bundle.transitions) {
    const event = eventOf(move);
    if (event) events.push({ event, at: move.at });
  }
  for (const request of bundle.requests) {
    events.push({ event: 'info_requested', at: request.requested_at });
    if (request.status === 'answered') events.push({ event: 'info_provided', at: request.closed_at! });
  }
  return events.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}
/** Only what a lead approved: an open or returned proposal is ARCA's own work. */
function decisions(bundle: ClaimBundle, today: string): InsuredClaimDecision[] {
  return bundle.proposals.filter(proposal => proposal.status === 'approved')
    .sort((a, b) => Date.parse(b.reviewed_at!) - Date.parse(a.reviewed_at!))
    .map((proposal, index) => ({ result: proposal.result, message: proposal.message, decidedAt: proposal.reviewed_at!,
      reviewUntil: index === 0 ? reviewUntil(bundle.claim, today) : null }));
}

/** `emails`: those of the firm's people who uploaded something, for who reads the detail. */
export function claimView(bundle: ClaimBundle, reader: { role: Role; userId: string }, today: string,
  emails: ReadonlyMap<string, string>): InsuredClaimView {
  const { claim } = bundle;
  const openRequest = openRequestOf(bundle);
  const actions = firmActions(claim, openRequest, reader.role, today);
  const filesOf = (itemId: string) => bundle.documents.filter(document => document.item_id === itemId);
  if (can(reader.role, 'claims.read_detail')) {
    const { report } = claim;
    return { access: 'full', ...statusOf(claim), revision: claim.firm_revision, policyNumber: claim.policy_number,
      report: { awarenessDate: report.awarenessDate, demand: report.demand, incidentCategory: report.incidentCategory,
        shortDescription: report.shortDescription, aiSystems: report.aiSystems, contact: report.contact, deadlines: report.deadlines },
      documents: bundle.documents.map(document => documentView(document, emails)),
      infoRequests: bundle.requests.map((request): ClaimInfoRequestView => ({ id: request.id, requestedAt: request.requested_at,
        dueDate: request.due_date, status: request.status, answeredAt: request.status === 'answered' ? request.closed_at : null,
        items: request.items.map(item => ({ id: item.id, kind: item.kind, prompt: item.prompt, answer: item.answer,
          documents: filesOf(item.id).map(document => documentView(document, emails)) })) })),
      timeline: timeline(bundle), decisions: decisions(bundle, today), actions };
  }
  if (can(reader.role, 'claims.contribute')) {
    return { access: 'contributor', ...statusOf(claim), revision: claim.firm_revision,
      infoRequest: openRequest && { id: openRequest.id, requestedAt: openRequest.requested_at, dueDate: openRequest.due_date,
        items: openRequest.items.map(item => ({ id: item.id, kind: item.kind, prompt: item.prompt, hasDocument: filesOf(item.id).length > 0,
          ownDocuments: filesOf(item.id).filter(document => document.uploaded_by === reader.userId).map(receipt) })) },
      actions: actions.filter(action => action === 'answer_info') };
  }
  return { access: 'status', ...statusOf(claim) };
}
