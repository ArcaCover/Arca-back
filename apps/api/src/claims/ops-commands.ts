import { randomUUID } from 'node:crypto';
import { CLAIM_COVERAGES, CLAIM_STATES, INCIDENT_CATEGORIES, OPS_CLAIM_COMMANDS, type ClaimState, type FnolSubmission,
  type OpsClaimCommand, type OpsClaimCommandType } from '@arca/contracts';
import type { PolicyRecord } from '../assessment/repository.js';
import type { OpsStaff } from './access.js';
import { addBusinessDays, newYorkDay } from './calendar.js';
import { claimsConfig } from './config.js';
import { refuse } from './failure.js';
import { conversion, movePatch, policyPatch, withDemand, type Demand } from './lifecycle.js';
import { AFTER_ACCEPTANCE, isOpen } from './machine.js';
import { joinMessages, type ClaimMessenger } from './messenger.js';
import { NO_MESSAGES, type ClaimBundle, type ClaimChange, type ClaimEventRecord, type ClaimPatch, type ClaimRecord } from './types.js';

// What ARCA can do to a claim (DN-15 §4): when each command is offered, and what it writes. Who may read the claim was checked before.

export type CommandContext = {
  bundle: ClaimBundle; staff: OpsStaff; now: number; messenger: ClaimMessenger;
  /** The firm's issued policies, and the claims handlers with a live account. */
  policies: () => Promise<PolicyRecord[]>; handlers: () => Promise<string[]>;
};
type Work = Omit<ClaimChange, 'claimId' | 'revision' | 'at' | 'actor'>;
type Command<T extends OpsClaimCommandType> = {
  in: readonly ClaimState[]; lead?: true; when?: (bundle: ClaimBundle, staff: OpsStaff) => boolean;
  run: (context: CommandContext, command: Extract<OpsClaimCommand, { type: T }>) => Work | Promise<Work>;
};

const OPEN = CLAIM_STATES.filter(isOpen);
const SENT = CLAIM_STATES.filter(state => state !== 'draft');
const BEFORE_DECISION = ['triage', 'info_requested', 'coverage_review', 'investigation'] as const;
/** A claim being handled: neither a circumstance nor finished. */
const HANDLED: readonly ClaimState[] = [...BEFORE_DECISION, 'decision_pending', 'denied', ...AFTER_ACCEPTANCE];

const openRequest = (bundle: ClaimBundle) => bundle.requests.find(request => request.status === 'open') ?? null;
const openProposal = (bundle: ClaimBundle) => bundle.proposals.find(proposal => proposal.status === 'open') ?? null;
/** The row of the queue says it with this, and so does the command. */
export const canTake = (claim: ClaimRecord, staff: Pick<OpsStaff, 'roles'>) =>
  staff.roles.has('claims_handler') && claim.assigned_to === null && isOpen(claim.state);

const event = (kind: ClaimEventRecord['kind'], text: string | null, data: ClaimEventRecord['data'] = {}) =>
  ({ id: randomUUID(), kind, text, data });
/** One move, by the person, with what it implies. */
const move = ({ bundle: { claim }, now }: CommandContext, to: ClaimState, note: string | null = null, patch: ClaimPatch = {}): Work =>
  ({ moves: [{ to, by: 'actor', note }], patch: movePatch(claim, [to], now, patch) });

const incomplete = (message: string) => refuse('claim_incomplete', message);
function need(wanted: Record<string, boolean>): void {
  const missing = Object.keys(wanted).filter(name => !wanted[name]);
  if (missing.length) throw incomplete(`This is still missing: ${missing.join(', ')}`);
}
function notAfterToday(day: string, now: number, what: string): void {
  if (day > newYorkDay(now)) throw incomplete(`${what} cannot be in the future`);
}
/** What it takes to leave the coverage review (spec §3). Asked again after the investigation, which can change it. */
function needCoverage({ assigned_to, coverage, reserve_cents }: ClaimRecord): void {
  need({ 'an assigned handler': assigned_to !== null, 'the policy in force check': coverage.inForce !== null,
    'the policy period check': coverage.withinPeriod !== null, 'the retroactive date check': coverage.withinRetro !== null,
    'the triggered coverages': coverage.triggered.length > 0, 'the reserve': reserve_cents !== null });
}
function needCausation({ causation }: ClaimRecord['investigation']): void {
  need({ 'the AI system': causation.system !== '', 'the input': causation.input !== '', 'the output': causation.output !== '',
    'how it was used': causation.howUsed !== '', 'the review process': causation.reviewProcess !== '',
    'the link to the harm': causation.linkToHarm !== '' });
}

const occurrence = (claim: ClaimRecord) => String(claim.revision);
/** The claim waits for somebody: whoever has it, unless they are the one acting, or every handler. */
async function queued({ bundle: { claim }, staff, messenger }: CommandContext, assignee = claim.assigned_to) {
  if (assignee === staff.userId) return NO_MESSAGES;
  return assignee ? messenger.toAssignee({ ...claim, assigned_to: assignee }, 'claim_queued', occurrence(claim))
    : messenger.toRole('claims_handler', claim, 'claim_queued', occurrence(claim));
}
async function assignment(context: CommandContext, userId: string): Promise<Work> {
  const { claim } = context.bundle;
  return { patch: { assigned_to: userId, human_contact_due_at: null }, messages: await queued(context, userId),
    events: [event('assigned', null, { from: claim.assigned_to, to: userId })] };
}

/** The event keeps what was recorded, and the demand it takes the place of. */
function demandEvent({ bundle: { claim }, now }: CommandContext, demand: Demand | null, deadlines: FnolSubmission['deadlines']) {
  if (demand) notAfterToday(demand.receivedDate, now, 'The day the demand was received');
  const words = (kind: string) => kind.replaceAll('_', ' ');
  const before = claim.report.demand;
  return event('demand_recorded', [demand && `Received on ${demand.receivedDate}: ${words(demand.kind)}`,
    demand && before.exists && before.kind && `Before: ${words(before.kind)} received on ${before.receivedDate}`,
    ...deadlines.map(deadline => `Deadline on ${deadline.date}: ${words(deadline.kind)}`)].filter(Boolean).join('\n'));
}
/** A court or regulator deadline that arrives later brings the coverage target closer, and never puts it off. */
function urgentTarget(claim: ClaimRecord, now: number): ClaimPatch {
  if (!claim.coverage_due_at) return {};
  // While it waits for the firm, the target is counted from the moment it stopped, which is what the way back adds to.
  const from = claim.coverage_paused_at ? Date.parse(claim.coverage_paused_at) : now;
  const due = from + claimsConfig(claim.config_version).urgentCoverageHours * 3_600_000;
  return due < Date.parse(claim.coverage_due_at) ? { coverage_due_at: new Date(due).toISOString() } : {};
}

const COMMANDS: { readonly [T in OpsClaimCommandType]: Command<T> } = {
  // Work on the case.
  take: { in: OPEN, when: ({ claim }, staff) => canTake(claim, staff), run: context => assignment(context, context.staff.userId) },
  assign: { in: OPEN, lead: true, run: async (context, { handlerUserId }) => {
    if (context.bundle.claim.assigned_to === handlerUserId) throw refuse('claim_move_refused', 'This person already has the claim');
    if (!(await context.handlers()).includes(handlerUserId)) throw refuse('claim_move_refused', 'A claim is assigned to a claims handler');
    return assignment(context, handlerUserId);
  } },
  confirm_category: { in: ['triage'], run: ({ bundle: { claim } }, { category }) => ({ patch: { confirmed_category: category },
    events: [event('category_confirmed', null, { from: claim.confirmed_category ?? claim.report.incidentCategory, to: category })] }) },
  change_policy: { in: ['triage'], run: async ({ bundle: { claim }, policies }, { policyId, note }) => {
    if (claim.policy_id === policyId) throw refuse('claim_move_refused', 'The claim is already under this policy');
    const policy = (await policies()).find(candidate => candidate.id === policyId);
    if (!policy) throw refuse('claim_move_refused', 'This firm has no such policy');
    return { patch: policyPatch(claim, policy, newYorkDay(Date.parse(claim.reported_at!))),
      events: [event('policy_changed', note, { from: claim.policy_number, to: policy.policy_number })] };
  } },
  save_narrative: { in: ['circumstance_noted', ...BEFORE_DECISION], run: (_, { narrative }) => ({ patch: { narrative } }) },
  // A closed claim still gets calls and letters, and they may be what reopens it.
  add_note: { in: SENT, run: (_, { text }) => ({ events: [event('note', text)] }) },
  log_communication: { in: SENT, run: ({ now }, { type: _type, summary, ...communication }) => {
    notAfterToday(communication.occurredOn, now, 'The day of a communication');
    return { patch: { last_update_at: new Date(now).toISOString() }, events: [event('communication', summary, communication)] };
  } },

  // Information from the firm. After acceptance the claim stays where it is (DN-15 §4).
  request_info: { in: ['triage', 'coverage_review', 'investigation', 'response_active'], when: bundle => !openRequest(bundle),
    run: async (context, { dueDate, items }) => {
      const { bundle: { claim }, now, messenger } = context;
      const today = newYorkDay(now), id = randomUUID();
      const due = dueDate ?? addBusinessDays(today, claimsConfig(claim.config_version).infoDueBusinessDays);
      if (due < today) throw incomplete('The due date cannot be in the past');
      return { ...(claim.state === 'response_active' ? {} : move(context, 'info_requested')),
        openRequest: { id, due_date: due, items: items.map(item => ({ id: randomUUID(), ...item })) }, events: [event('info_requested', null)],
        messages: await messenger.toFirm(claim, 'info_requested', id, { dueDate: due }) };
    } },
  close_info_request: { in: ['info_requested', 'response_active'], when: bundle => openRequest(bundle) !== null, run: (context, { note }) => ({
    ...(context.bundle.claim.state === 'response_active' ? {} : move(context, 'triage', note)),
    endRequest: { id: openRequest(context.bundle)!.id, status: 'closed', answers: [] }, events: [event('info_closed', note)] }) },
  record_demand: { in: HANDLED, run: (context, { demand, deadlines }) => {
    const { bundle: { claim }, now } = context;
    if (!demand && !deadlines.length) throw incomplete('Give the demand or a deadline');
    const recorded = demandEvent(context, demand, deadlines), patch = withDemand(claim, demand, deadlines);
    return { patch: { ...patch, ...(patch.urgent ? urgentTarget(claim, now) : {}) }, events: [recorded] };
  } },

  // Circumstances: N5, N7, and the conversion.
  log_circumstance: { in: ['triage'], when: ({ claim: { report, confirmed_category } }) =>
    !report.demand.exists && confirmed_category !== null && INCIDENT_CATEGORIES[confirmed_category].party === 'third',
  run: async (context, { note }) => {
    const { bundle: { claim }, messenger } = context;
    return { ...move(context, 'circumstance_noted', note), messages: joinMessages(
      await messenger.toFirm(claim, 'circumstance_logged', occurrence(claim)),
      claim.urgent ? await messenger.toRole('claims_lead', claim, 'urgent_circumstance', occurrence(claim)) : NO_MESSAGES) };
  } },
  handle_circumstance: { in: ['circumstance_noted'], run: async (context, { note }) =>
    ({ ...move(context, 'triage', note), messages: await queued(context) }) },
  convert_circumstance: { in: ['circumstance_noted'], run: async (context, { demand, deadlines }) => {
    const { bundle: { claim, documents }, now, messenger } = context;
    const recorded = demandEvent(context, demand, deadlines);
    need({ 'a document of the demand': documents.some(document => document.purpose === 'demand' && document.purged_at === null) });
    return { ...conversion(claim, demand, deadlines, now), events: [recorded],
      messages: joinMessages(await messenger.toFirm(claim, 'claim_received', occurrence(claim)), await queued(context)) };
  } },

  // Coverage and investigation. What a stage asks for is asked on leaving it.
  start_coverage_review: { in: ['triage'], run: (context, { note }) => {
    need({ 'the confirmed category': context.bundle.claim.confirmed_category !== null });
    return move(context, 'coverage_review', note);
  } },
  save_coverage: { in: ['coverage_review', 'investigation'], run: (_, { coverage }) => ({ patch: { coverage } }) },
  set_reserve: { in: HANDLED, run: (_, { reserveCents, note }) => ({ patch: { reserve_cents: reserveCents },
    events: [event('reserve_set', note, { amountCents: reserveCents })] }) },
  start_investigation: { in: ['coverage_review'], run: (context, { note }) => {
    needCoverage(context.bundle.claim);
    return move(context, 'investigation', note);
  } },
  save_investigation: { in: ['investigation'], run: (_, { causation, forensicVendor }) =>
    ({ patch: { investigation: { causation, forensicVendor: forensicVendor || null } } }) },
  send_to_decision: { in: ['coverage_review', 'investigation'], run: (context, { note }) => {
    const { claim } = context.bundle;
    needCoverage(claim);
    if (claim.state === 'investigation') needCausation(claim.investigation);
    return move(context, 'decision_pending', note);
  } },

  // The decision, in two steps: a handler proposes and a lead approves it or sends it back.
  propose_decision: { in: ['decision_pending'], when: bundle => !openProposal(bundle), run: (_, { result, reason, message }) =>
    ({ propose: { id: randomUUID(), result, reason, message } }) },
  approve_decision: { in: ['decision_pending'], lead: true, when: bundle => openProposal(bundle) !== null, run: async (context, { proposalId }) => {
    const { bundle: { claim }, messenger } = context;
    const { id, result } = proposalOf(context, proposalId);
    return { ...move(context, result), review: { proposalId: id, status: 'approved', note: null },
      messages: await messenger.toFirm(claim, 'decision_available', id) };
  } },
  return_decision: { in: ['decision_pending'], lead: true, when: bundle => openProposal(bundle) !== null, run: (context, { proposalId, note }) => ({
    ...move(context, 'coverage_review', note), review: { proposalId: proposalOf(context, proposalId).id, status: 'returned', note },
    events: [event('proposal_returned', note)] }) },

  // After acceptance. Nothing is paid: these compute and record (spec, v1 restriction).
  start_response: { in: ['accepted', 'partial'], run: (context, { note }) => move(context, 'response_active', note) },
  save_response: { in: ['response_active'], run: (_, { arcaControlsDefense, counselAssigned, approvedCosts }) =>
    ({ patch: { response: { arcaControlsDefense, counselAssigned: counselAssigned || null, approvedCosts } } }) },
  agree_settlement: { in: ['response_active'], run: (context, { breakdown }) => {
    const { claim: { response, coverage } } = context.bundle;
    if (openRequest(context.bundle)) throw incomplete('Close the request for information first');
    const defended = response.arcaControlsDefense && coverage.triggered.some(code => CLAIM_COVERAGES[code].party === 'third');
    need({ 'the counsel assigned to the defense': !defended || response.counselAssigned !== null });
    const amountCents = breakdown.indemnityCents + breakdown.defenseCents + breakdown.firstPartyCents;
    return { ...move(context, 'settlement_agreed', null, { settlement: breakdown, payable: null }),
      events: [event('settlement_agreed', null, { amountCents, breakdown })] };
  } },
  compute_payable: { in: ['settlement_agreed'], run: (context, { payee, retentionCents, retentionNote, overLimitNote }) => {
    const { settlement, policy_limit_cents } = context.bundle.claim;
    const { indemnityCents, defenseCents, firstPartyCents } = settlement!;
    // The retention erodes with indemnity and defense only (spec §9.4).
    if (retentionCents > indemnityCents + defenseCents) throw incomplete('The retention cannot be more than indemnity and defense together');
    const payableCents = indemnityCents + defenseCents + firstPartyCents - retentionCents;
    if (payableCents > policy_limit_cents! && !overLimitNote) throw incomplete('An amount over the policy limit needs a note');
    const payable = { payableCents, payee, retentionCents, retentionNote, overLimitNote };
    return { ...move(context, 'payment_pending', null, { payable }),
      events: [event('payable_computed', [retentionNote, overLimitNote].filter(Boolean).join('\n'), { ...payable, amountCents: payableCents })] };
  } },
  // The amounts it takes away stay in their events.
  revise_settlement: { in: ['settlement_agreed', 'payment_pending'], lead: true, run: (context, { note }) =>
    move(context, 'response_active', note, { settlement: null, payable: null }) },
  resolve: { in: ['payment_pending'], run: async (context, { outcome, lossLessons }) => {
    const { bundle: { claim }, messenger } = context;
    return { ...move(context, 'resolved', null, { outcome, loss_lessons: lossLessons || null }),
      events: [event('resolved', outcome, { lossLessons })], messages: await messenger.toFirm(claim, 'claim_resolved', occurrence(claim)) };
  } },
  // It is decided again, so the amounts and the outcome of the last time no longer count. Their events keep them.
  reopen: { in: ['closed', 'resolved', 'denied'], lead: true, run: async (context, { note }) => ({
    moves: [{ to: 'reopened', by: 'actor', note }, { to: 'triage', by: 'system', note: null }],
    patch: movePatch(context.bundle.claim, ['reopened', 'triage'], context.now, { settlement: null, payable: null, outcome: null }),
    messages: await queued(context) }) },
};

/** The proposal the lead read: another one may have taken its place. */
function proposalOf({ bundle }: CommandContext, proposalId: string) {
  const proposal = openProposal(bundle)!;
  if (proposal.id !== proposalId) throw refuse('claim_move_refused', 'This proposal is no longer open');
  return proposal;
}

/** What this person, who may read the claim, can do to it now. The console shows it and `commandChange` refuses by it. */
export function availableCommands(bundle: ClaimBundle, staff: OpsStaff): OpsClaimCommandType[] {
  return OPS_CLAIM_COMMANDS.filter(type => {
    const command = COMMANDS[type];
    return command.in.includes(bundle.claim.state) && (!command.lead || staff.roles.has('claims_lead'))
      && (command.when?.(bundle, staff) ?? true);
  });
}
/** The change a command makes, or its refusal: `claim_move_refused` when it is not offered, `claim_incomplete` when something is missing. */
export async function commandChange(context: CommandContext, command: OpsClaimCommand): Promise<ClaimChange> {
  const { bundle, staff, now } = context;
  if (!availableCommands(bundle, staff).includes(command.type)) {
    throw refuse('claim_move_refused', 'The state of the claim, or your role in it, does not allow this now');
  }
  const { run } = COMMANDS[command.type] as Command<OpsClaimCommandType>;
  return { claimId: bundle.claim.id, revision: bundle.claim.revision, at: new Date(now).toISOString(),
    actor: { type: 'operations', userId: staff.userId }, ...await run(context, command) };
}
