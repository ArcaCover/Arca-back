import { CLAIM_DEADLINE_KINDS, CLAIM_DEADLINES_MAX, isCircumstance, type ClaimState, type FnolSubmission } from '@arca/contracts';
import type { PolicyRecord } from '../assessment/repository.js';
import { addBusinessDays, addDays, businessDaysBetween, daysBetween, isBusinessDay, newYorkDay, newYorkInstant } from './calendar.js';
import { claimsConfig } from './config.js';
import { refuse } from './failure.js';
import type { ClaimChange, ClaimPatch, ClaimRecord } from './types.js';

// What follows from a move by itself: the seal of the report, the clocks and the dates of closing (DN-15 §4, §6). Both sides, the
// firm's and ARCA's, and the timer go through here, so the same move never leaves two different claims.

const iso = (instant: number) => new Date(instant).toISOString();
const URGENT: readonly string[] = CLAIM_DEADLINE_KINDS.filter(kind => kind !== 'other');
export const isUrgent = (report: { deadlines: ReadonlyArray<{ kind: string | null }> }) =>
  report.deadlines.some(deadline => deadline.kind !== null && URGENT.includes(deadline.kind));

/** A target counted in business days ends when that day's business ends. */
function businessDeadline(now: number, days: number, hour: number): string {
  return iso(newYorkInstant(addBusinessDays(newYorkDay(now), days), hour));
}
function startedClocks(claim: ClaimRecord, now: number, urgent: boolean): ClaimPatch {
  const config = claimsConfig(claim.config_version);
  return {
    human_contact_due_at: claim.assigned_to ? null : businessDeadline(now, config.humanContactBusinessDays, config.businessDayEndsHour),
    coverage_due_at: urgent ? iso(now + config.urgentCoverageHours * 3_600_000)
      : businessDeadline(now, config.coverageBusinessDays, config.businessDayEndsHour),
    coverage_paused_at: null,
  };
}
/**
 * The coverage target once the firm answered: its delay is not ARCA's. A target in clock hours moves by the wait; one in business days
 * goes on with the days that were left. One already missed when the wait began stays missed.
 */
function resumedCoverage(claim: ClaimRecord, due: string, paused: string, now: number): string {
  const dueAt = Date.parse(due), pausedAt = Date.parse(paused);
  if (dueAt <= pausedAt) return due;
  if (claim.urgent) return iso(dueAt + now - pausedAt);
  const hour = claimsConfig(claim.config_version).businessDayEndsHour, today = newYorkDay(now);
  const left = businessDaysBetween(newYorkDay(pausedAt), newYorkDay(dueAt));
  // Stopped on its last day, it ends today if today's business has not ended, or with the next one.
  const over = !isBusinessDay(today) || now >= newYorkInstant(today, hour);
  return businessDeadline(now, left || (over ? 1 : 0), hour);
}
const STOPPED: ClaimPatch = { human_contact_due_at: null, coverage_due_at: null, coverage_paused_at: null };

/**
 * What a chain of moves writes on the claim beside its state. `patch` is what the same change already writes: an urgent deadline or an
 * assignment in it counts.
 */
export function movePatch(claim: ClaimRecord, path: readonly ClaimState[], now: number, patch: ClaimPatch = {}): ClaimPatch {
  const config = claimsConfig(claim.config_version);
  const next = { ...claim, ...patch };
  const out: ClaimPatch = { last_update_at: iso(now) };
  let from: ClaimState = claim.state;
  for (const to of path) {
    if (from === 'info_requested') {
      out.on_hold_since = null;
      if (next.coverage_due_at && next.coverage_paused_at) {
        out.coverage_due_at = resumedCoverage(next, next.coverage_due_at, next.coverage_paused_at, now);
        out.coverage_paused_at = null;
      }
    }
    if (to === 'triage' && from !== 'info_requested') {
      Object.assign(out, startedClocks(next, now, next.urgent), { closes_on: null, closed_at: null, resolved_at: null });
    }
    if (to === 'info_requested' && next.coverage_due_at) out.coverage_paused_at = iso(now);
    if (to === 'investigation' || to === 'decision_pending') Object.assign(out, { coverage_due_at: null, coverage_paused_at: null });
    if (to === 'circumstance_noted' || to === 'withdrawn' || to === 'denied' || to === 'closed') Object.assign(out, STOPPED);
    // The firm may ask for a review through the last day of its window; the claim closes the day after.
    if (to === 'denied') out.closes_on = addDays(newYorkDay(now), config.reviewWindowDays + 1);
    if (to === 'resolved') Object.assign(out, { resolved_at: iso(now), closes_on: addDays(newYorkDay(now), config.closeAfterDays) });
    if (to === 'closed' || to === 'withdrawn') Object.assign(out, { closed_at: iso(now), closes_on: null });
    from = to;
  }
  return { ...patch, ...out };
}

/** The policy a report made on this day falls under: the one in force, or else the last that ended. Null with none (DN-15 §6). */
export function policyForReport(policies: readonly PolicyRecord[], day: string): PolicyRecord | null {
  const issued = policies.filter(policy => policy.status === 'issued' && policy.effective_from !== null && policy.effective_to !== null
    && policy.effective_from <= day);
  return issued.find(policy => day < policy.effective_to!) ?? issued.sort((a, b) => b.effective_to!.localeCompare(a.effective_to!))[0] ?? null;
}
/** What the claim keeps of its policy, for this report. */
export function policyPatch(claim: Pick<ClaimRecord, 'config_version'>, policy: PolicyRecord, reportedDay: string): ClaimPatch {
  const reportingEndsOn = addDays(policy.effective_to!, claimsConfig(claim.config_version).extendedReportingDays);
  return { policy_id: policy.id, policy_number: policy.policy_number, policy_effective_from: policy.effective_from,
    policy_effective_to: policy.effective_to, policy_limit_cents: policy.limit_amount * 100, reporting_ends_on: reportingEndsOn,
    out_of_period: reportedDay >= reportingEndsOn };
}

const QUEUED: ReadonlyArray<{ to: ClaimState; by: 'actor' | 'system' }> = [{ to: 'submitted', by: 'actor' },
  { to: 'acknowledged', by: 'system' }, { to: 'triage', by: 'system' }];
const moves = (steps: ReadonlyArray<{ to: ClaimState; by: 'actor' | 'system' }>) => steps.map(step => ({ ...step, note: null }));

/** Sending the first report: rows 2 (with 3 and 4) or 2b, and the seal. */
export function submission(claim: ClaimRecord, report: FnolSubmission, policy: PolicyRecord, insuredName: string,
  now: number): Pick<ClaimChange, 'moves' | 'patch'> {
  const day = newYorkDay(now);
  const known = daysBetween(report.awarenessDate, day);
  const steps = isCircumstance(report) ? [{ to: 'circumstance_noted', by: 'actor' } as const] : QUEUED;
  const sealed: ClaimPatch = { report, ...policyPatch(claim, policy, day), insured_name: insuredName, days_since_awareness: known,
    late_notice: known > claimsConfig(claim.config_version).lateNoticeDays, urgent: isUrgent(report) };
  return { moves: moves(steps), patch: movePatch(claim, steps.map(step => step.to), now, sealed) };
}

export type Demand = Pick<Extract<FnolSubmission['demand'], { exists: true }>, 'kind' | 'receivedDate'>;
/** The demand, and the deadlines that came with it, added to a report already sent. */
export function withDemand(claim: ClaimRecord, demand: Demand | null, deadlines: FnolSubmission['deadlines']): ClaimPatch {
  const known = new Set(claim.report.deadlines.map(deadline => `${deadline.kind}:${deadline.date}`));
  const report = { ...claim.report, ...(demand ? { demand: { exists: true, kind: demand.kind, receivedDate: demand.receivedDate } } : {}),
    deadlines: [...claim.report.deadlines, ...deadlines.filter(deadline => !known.has(`${deadline.kind}:${deadline.date}`))] };
  // Each list fits, but not always both together, and a report with more than its limit could not be read again.
  if (report.deadlines.length > CLAIM_DEADLINES_MAX) {
    throw refuse('claim_incomplete', `Missing or not valid: deadlines (a claim holds at most ${CLAIM_DEADLINES_MAX})`);
  }
  return { report, urgent: isUrgent(report) };
}
/** A circumstance becomes a claim, by either side. `reported_at` stays: the notice is what locked the cover. */
export function conversion(claim: ClaimRecord, demand: Demand, deadlines: FnolSubmission['deadlines'], now: number): Pick<ClaimChange, 'moves' | 'patch'> {
  return { moves: moves(QUEUED),
    patch: movePatch(claim, QUEUED.map(step => step.to), now, { ...withDemand(claim, demand, deadlines), converted_at: iso(now) }) };
}
