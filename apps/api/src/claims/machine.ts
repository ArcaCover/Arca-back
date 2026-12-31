import type { ClaimActorType, ClaimState } from '@arca/contracts';

/**
 * Every move a claim can make (spec §1.1 and DN-15 §4), and nothing else: the same rows are in public.insurance_claim_transitions,
 * where the database checks them again on every write, and a test compares the two.
 *
 * `role` only means something for operations: `handler` is the handler assigned to the claim or any lead; `lead` is a lead.
 */
export type ClaimMove = { readonly from: ClaimState; readonly to: ClaimState; readonly actor: ClaimActorType;
  readonly role: 'handler' | 'lead' | null; readonly note: boolean };

const insured = (from: ClaimState, to: ClaimState): ClaimMove => ({ from, to, actor: 'insured', role: null, note: false });
const system = (from: ClaimState, to: ClaimState): ClaimMove => ({ from, to, actor: 'system', role: null, note: false });
const handler = (from: ClaimState, to: ClaimState, note = false): ClaimMove => ({ from, to, actor: 'operations', role: 'handler', note });
const lead = (from: ClaimState, to: ClaimState, note = false): ClaimMove => ({ from, to, actor: 'operations', role: 'lead', note });

/** The states a firm can still withdraw from: everything before the decision. */
export const WITHDRAWABLE = ['draft', 'circumstance_noted', 'submitted', 'acknowledged', 'triage', 'info_requested', 'coverage_review',
  'investigation'] as const satisfies readonly ClaimState[];

export const CLAIM_MOVES: readonly ClaimMove[] = Object.freeze([
  // The report. Rows 2, 3 and 4 happen together; 2b notes a circumstance.
  insured('draft', 'submitted'), insured('draft', 'circumstance_noted'),
  system('submitted', 'acknowledged'), system('acknowledged', 'triage'),
  // A circumstance becomes a claim, or was one all along (N7), or a claim was only a circumstance (N5).
  insured('circumstance_noted', 'submitted'), handler('circumstance_noted', 'submitted'),
  handler('circumstance_noted', 'triage', true), handler('triage', 'circumstance_noted'),
  // Asking the firm, from triage and later (N1, N2), and going on without its answer (N4).
  handler('triage', 'info_requested'), handler('coverage_review', 'info_requested'), handler('investigation', 'info_requested'),
  insured('info_requested', 'triage'), handler('info_requested', 'triage', true),
  // Coverage, investigation and decision. A lead decides, or sends the proposal back (N3).
  handler('triage', 'coverage_review'), handler('coverage_review', 'investigation'),
  handler('coverage_review', 'decision_pending'), handler('investigation', 'decision_pending'),
  lead('decision_pending', 'accepted'), lead('decision_pending', 'partial'), lead('decision_pending', 'denied'),
  lead('decision_pending', 'coverage_review', true),
  // After acceptance. A lead can correct an amount (N8).
  handler('accepted', 'response_active'), handler('partial', 'response_active'),
  handler('response_active', 'settlement_agreed'), handler('settlement_agreed', 'payment_pending'), handler('payment_pending', 'resolved'),
  lead('settlement_agreed', 'response_active', true), lead('payment_pending', 'response_active', true),
  // The end, the firm's review of a denial (N6) and reopening (row 19, N9).
  system('denied', 'closed'), system('resolved', 'closed'), insured('denied', 'triage'),
  lead('closed', 'reopened', true), lead('resolved', 'reopened', true), lead('denied', 'reopened', true), system('reopened', 'triage'),
  ...WITHDRAWABLE.map(from => insured(from, 'withdrawn')),
]);

export function findMove(from: ClaimState, to: ClaimState, actor: ClaimActorType): ClaimMove | null {
  return CLAIM_MOVES.find(move => move.from === from && move.to === to && move.actor === actor) ?? null;
}

/** Not a draft, not withdrawn, not closed (DN-15 §4). A circumstance is open. */
export const isOpen = (state: ClaimState) => state !== 'draft' && state !== 'withdrawn' && state !== 'closed';
/** The states with a decision the firm was told is favourable, and work still going on. */
export const AFTER_ACCEPTANCE = ['accepted', 'partial', 'response_active', 'settlement_agreed', 'payment_pending'] as const satisfies readonly ClaimState[];
