import { describe, expect, it } from 'vitest';
import type { ClaimState } from '@arca/contracts';
import { CLAIMS_CONFIG } from '../../src/claims/config.js';
import { movePatch } from '../../src/claims/lifecycle.js';
import type { ClaimPatch, ClaimRecord } from '../../src/claims/types.js';

// The coverage target around a wait for the firm (DN-15 §6): it counts business days, so it goes on with the ones that were left.
// 2027-01-18 is a federal holiday, and New York is five hours behind UTC in January.
const at = (instant: string) => Date.parse(instant);
const claim = (state: ClaimState, patch: ClaimPatch): ClaimRecord => ({ state, config_version: CLAIMS_CONFIG.version, urgent: false,
  assigned_to: null, coverage_due_at: null, coverage_paused_at: null, ...patch }) as ClaimRecord;
/** The target after ARCA asked at one moment and went on at another. */
function resumed(due: string, asked: string, answered: string, urgent = false): ClaimPatch {
  const before = claim('triage', { coverage_due_at: due, urgent });
  const waiting = { ...before, ...movePatch(before, ['info_requested'], at(asked)), state: 'info_requested' } as ClaimRecord;
  expect(waiting).toMatchObject({ coverage_due_at: due, coverage_paused_at: new Date(at(asked)).toISOString() });
  const { coverage_due_at, coverage_paused_at } = movePatch(waiting, ['triage'], at(answered));
  return { coverage_due_at, coverage_paused_at };
}
const target = (coverage_due_at: string) => ({ coverage_due_at, coverage_paused_at: null });

describe('the coverage target after waiting for the firm', () => {
  const FRIDAY = '2027-01-15T22:00:00.000Z';

  it('goes on with the business days that were left, at the end of the last one', () => {
    const reported = movePatch(claim('acknowledged', {}), ['triage'], at('2027-01-08T15:00:00.000Z'));
    expect(reported.coverage_due_at).toBe(FRIDAY);
    // Asked on Wednesday with two days left, answered on Friday: Tuesday and Wednesday, after the holiday.
    expect(resumed(FRIDAY, '2027-01-13T15:00:00.000Z', '2027-01-15T15:00:00.000Z')).toEqual(target('2027-01-20T22:00:00.000Z'));
    // A wait over a weekend gives none of it to ARCA.
    expect(resumed('2027-01-15T22:00:00.000Z', '2027-01-08T20:00:00.000Z', '2027-01-11T20:00:00.000Z')).toEqual(target('2027-01-19T22:00:00.000Z'));
    // Answered the same day, nothing moves; answered on a Sunday, the count starts on the next business day.
    expect(resumed(FRIDAY, '2027-01-13T15:00:00.000Z', '2027-01-13T21:00:00.000Z')).toEqual(target(FRIDAY));
    expect(resumed(FRIDAY, '2027-01-13T15:00:00.000Z', '2027-01-17T15:00:00.000Z')).toEqual(target('2027-01-20T22:00:00.000Z'));
  });

  it('ends at 17:00 in New York on either side of the clock change', () => {
    expect(resumed('2027-03-12T22:00:00.000Z', '2027-03-10T15:00:00.000Z', '2027-03-12T15:00:00.000Z')).toEqual(target('2027-03-16T21:00:00.000Z'));
  });

  it('stopped on its last day, ends that day or with the first business day there is after the answer', () => {
    const asked = '2027-01-15T15:00:00.000Z';
    expect(resumed(FRIDAY, asked, '2027-01-15T19:00:00.000Z')).toEqual(target(FRIDAY));
    for (const answered of ['2027-01-15T22:00:00.000Z', '2027-01-16T15:00:00.000Z', '2027-01-18T15:00:00.000Z', '2027-01-19T15:00:00.000Z']) {
      expect(resumed(FRIDAY, asked, answered), answered).toEqual(target('2027-01-19T22:00:00.000Z'));
    }
  });

  it('stays where it was when it was already missed, urgent or not', () => {
    for (const urgent of [false, true]) {
      expect(resumed(FRIDAY, '2027-01-19T15:00:00.000Z', '2027-01-25T15:00:00.000Z', urgent)).toEqual(target(FRIDAY));
    }
  });

  it('of an urgent claim, in clock hours, moves by the wait', () => {
    expect(resumed('2027-01-14T15:00:00.000Z', '2027-01-13T21:00:00.000Z', '2027-01-16T21:00:00.000Z', true)).toEqual(target('2027-01-17T15:00:00.000Z'));
  });
});
