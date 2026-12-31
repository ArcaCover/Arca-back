import { INSURED_LABEL_OF, type ClaimClock, type FnolSubmission, type OpsClaimCommandType, type OpsClaimDetail, type OpsClaimEventView,
  type OpsClaimExposureRow, type OpsClaimLog, type OpsClaimRow } from '@arca/contracts';
import type { PolicyRecord } from '../assessment/repository.js';
import { iso } from '../webapp/common.js';
import { addBusinessDays, addDays, newYorkDay, newYorkInstant } from './calendar.js';
import { claimsConfig } from './config.js';
import { isOpen } from './machine.js';
import type { ClaimBreakdown, ClaimBundle, ClaimDocumentRecord, ClaimEventRecord, ClaimInfoRequestRecord, ClaimRecord,
  ClaimsRepository } from './types.js';

// What the console reads. The row of the queue is written field by field: it reaches people who may not open the case (DN-15 §5).

type ClockView = OpsClaimDetail['clocks'][number];
export type Person = NonNullable<OpsClaimRow['assignedTo']>;
export type PersonOf = (userId: string) => Person;
const orNull = (person: PersonOf, userId: string | null) => userId === null ? null : person(userId);
const amountOf = ({ indemnityCents, defenseCents, firstPartyCents }: ClaimBreakdown) => indemnityCents + defenseCents + firstPartyCents;

/** When the firm should have heard something. A circumstance has no clocks, and a claim that only waits to close needs no news. */
function statusDue(claim: ClaimRecord): number | null {
  if (!isOpen(claim.state) || claim.state === 'circumstance_noted' || claim.closes_on !== null) return null;
  const { statusUpdateBusinessDays, businessDayEndsHour } = claimsConfig(claim.config_version);
  return newYorkInstant(addBusinessDays(newYorkDay(Date.parse(claim.last_update_at)), statusUpdateBusinessDays), businessDayEndsHour);
}
function clocksOf(claim: ClaimRecord, request: ClaimInfoRequestRecord | null, now: number): ClockView[] {
  const clock = (name: ClaimClock, due: number | null, pausedAt: string | null = null): ClockView[] => due === null ? [] : [{ clock: name,
    dueAt: new Date(due).toISOString(), overdue: due <= (pausedAt ? Date.parse(pausedAt) : now), paused: pausedAt !== null }];
  const instant = (at: string | null) => at === null ? null : Date.parse(at);
  return [...clock('human_contact', instant(claim.human_contact_due_at)),
    ...clock('coverage_position', instant(claim.coverage_due_at), claim.coverage_paused_at),
    // The firm has its whole last day.
    ...clock('insured_response', request && newYorkInstant(addDays(request.due_date, 1), 0) - 1000),
    ...clock('status_update', statusDue(claim))];
}
function flagsOf(claim: ClaimRecord, now: number): OpsClaimRow['flags'] {
  const due = statusDue(claim);
  return { lateNotice: claim.late_notice, outOfPeriod: claim.out_of_period, onHold: claim.on_hold_since !== null, urgent: claim.urgent,
    updateDue: due !== null && due <= now };
}

export function rowView(claim: ClaimRecord, request: ClaimInfoRequestRecord | null, may: Pick<OpsClaimRow, 'canOpen' | 'canTake'>, person: PersonOf,
  now: number): OpsClaimRow {
  const [nextDue = null] = clocksOf(claim, request, now).filter(clock => !clock.paused).sort((a, b) => a.dueAt.localeCompare(b.dueAt));
  return { id: claim.id, caseNumber: claim.case_number!, state: claim.state, revision: claim.revision, reportedAt: iso(claim.reported_at!),
    assignedTo: orNull(person, claim.assigned_to), flags: flagsOf(claim, now), nextDue, canOpen: may.canOpen, canTake: may.canTake };
}
export function exposureView(claim: Awaited<ReturnType<ClaimsRepository['exposure']>>[number]): OpsClaimExposureRow {
  const amount = claim.settlement ? { amountCents: amountOf(claim.settlement), amountKind: 'settlement' as const }
    : { amountCents: claim.reserve_cents, amountKind: claim.reserve_cents === null ? null : 'reserve' as const };
  return { caseNumber: claim.case_number!, policyNumber: claim.policy_number!, reportedAt: iso(claim.reported_at!), open: isOpen(claim.state),
    ...amount };
}

/** Everyone a case names, to look their emails up at once. */
export function peopleOf({ claim, documents, requests, proposals, events, transitions }: ClaimBundle): Array<string | null> {
  return [claim.assigned_to, ...documents.map(document => document.uploaded_by), ...requests.map(request => request.requested_by),
    ...proposals.flatMap(proposal => [proposal.proposed_by, proposal.reviewed_by]),
    ...events.flatMap(event => [event.actor_id, ...(event.kind === 'assigned' ? Object.values(event.data) as Array<string | null> : [])]),
    ...transitions.flatMap(move => [move.actor_id, move.proposed_by, move.approved_by])];
}

function eventView(event: ClaimEventRecord, person: PersonOf): OpsClaimEventView {
  const data = event.data as Partial<{ from: string | null; to: string | null; amountCents: number }>;
  const named = (value: string | null | undefined) => value && event.kind === 'assigned' ? person(value).email : value ?? null;
  return { id: event.id, at: iso(event.at), kind: event.kind, actor: orNull(person, event.actor_id), text: event.text,
    change: data.to === undefined ? null : { from: named(data.from), to: named(data.to) },
    communication: event.kind === 'communication' ? event.data as OpsClaimEventView['communication'] : null, amountCents: data.amountCents ?? null };
}
const policyView = (policy: PolicyRecord) =>
  ({ id: policy.id, number: policy.policy_number!, effectiveFrom: policy.effective_from!, effectiveTo: policy.effective_to! });

export function detailView(bundle: ClaimBundle, policies: PolicyRecord[], commands: OpsClaimCommandType[], person: PersonOf,
  now: number): OpsClaimDetail {
  const { claim } = bundle;
  const documentView = (document: ClaimDocumentRecord) => ({ id: document.id, purpose: document.purpose, name: document.name,
    contentType: document.content_type, sizeBytes: document.size_bytes, uploadedAt: iso(document.uploaded_at),
    available: document.purged_at === null, uploadedBy: person(document.uploaded_by), uploadedByArca: document.uploaded_by_type === 'operations' });
  return {
    id: claim.id, caseNumber: claim.case_number!, state: claim.state, label: INSURED_LABEL_OF[claim.state], revision: claim.revision,
    insuredName: claim.insured_name!, orgId: claim.org_id,
    policy: { id: claim.policy_id!, number: claim.policy_number!, effectiveFrom: claim.policy_effective_from!,
      effectiveTo: claim.policy_effective_to!, limitCents: claim.policy_limit_cents! },
    otherPolicies: policies.filter(policy => policy.id !== claim.policy_id).map(policyView),
    reportedAt: iso(claim.reported_at!), convertedAt: claim.converted_at && iso(claim.converted_at), daysSinceAwareness: claim.days_since_awareness!,
    reportingEndsOn: claim.reporting_ends_on!, flags: flagsOf(claim, now),
    clocks: clocksOf(claim, bundle.requests.find(request => request.status === 'open') ?? null, now),
    assignedTo: orNull(person, claim.assigned_to),
    // It was sealed as a FnolSubmission, and only a demand and deadlines were added since.
    report: claim.report as FnolSubmission, confirmedCategory: claim.confirmed_category, narrative: claim.narrative,
    documents: bundle.documents.map(documentView),
    infoRequests: bundle.requests.map(request => ({ id: request.id, requestedAt: iso(request.requested_at), requestedBy: person(request.requested_by),
      dueDate: request.due_date, status: request.status, endedAt: request.closed_at && iso(request.closed_at),
      items: request.items.map(({ id, kind, prompt, answer }) => ({ id, kind, prompt, answer,
        documents: bundle.documents.filter(document => document.item_id === id).map(documentView) })) })),
    coverage: claim.coverage, reserveCents: claim.reserve_cents, investigation: claim.investigation,
    proposals: bundle.proposals.map(proposal => ({ id: proposal.id, result: proposal.result, reason: proposal.reason, message: proposal.message,
      proposedBy: person(proposal.proposed_by), proposedAt: iso(proposal.proposed_at), status: proposal.status,
      reviewedBy: orNull(person, proposal.reviewed_by), reviewedAt: proposal.reviewed_at && iso(proposal.reviewed_at),
      selfApproved: proposal.self_approved, reviewNote: proposal.review_note })).reverse(),
    response: claim.response, settlement: claim.settlement && { amountCents: amountOf(claim.settlement), breakdown: claim.settlement },
    payment: { payableCents: claim.payable?.payableCents ?? null, payee: claim.payable?.payee ?? null,
      retentionCents: claim.payable?.retentionCents ?? null, retentionNote: claim.payable?.retentionNote ?? null,
      overLimitNote: claim.payable?.overLimitNote ?? null,
      disbursementEnabled: false, paymentExecuted: false },
    outcome: claim.outcome, lossLessons: claim.loss_lessons, resolvedAt: claim.resolved_at && iso(claim.resolved_at),
    closedAt: claim.closed_at && iso(claim.closed_at), closesOn: claim.closes_on,
    reviewRequest: claim.review_reason !== null && claim.review_requested_at !== null
      ? { reason: claim.review_reason, at: iso(claim.review_requested_at) } : null,
    events: bundle.events.map(event => eventView(event, person)), commands,
  };
}
export function logView({ transitions }: ClaimBundle, person: PersonOf): OpsClaimLog {
  return { transitions: transitions.map(move => ({ seq: move.seq, at: iso(move.at), from: move.from_state, to: move.to_state,
    actorType: move.actor_type, actor: orNull(person, move.actor_id), note: move.note,
    decision: move.proposed_by !== null && move.approved_by !== null
      ? { proposedBy: person(move.proposed_by), approvedBy: person(move.approved_by), selfApproved: move.self_approved === true } : null })) };
}
