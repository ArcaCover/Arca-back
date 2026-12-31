import { describe, expect, it } from 'vitest';
import { CLAIM_ACTOR_TYPES, CLAIM_STATES } from '@arca/contracts';
import { CLAIM_MOVES, findMove, isOpen } from '../../src/claims/machine.js';

// Written out by hand from the spec §1.1 and DN-15 §4, not derived from the code: `*` asks for a note.
const EXPECTED = `
insured: draft>submitted draft>circumstance_noted circumstance_noted>submitted info_requested>triage denied>triage
  draft>withdrawn circumstance_noted>withdrawn submitted>withdrawn acknowledged>withdrawn triage>withdrawn info_requested>withdrawn
  coverage_review>withdrawn investigation>withdrawn
system: submitted>acknowledged acknowledged>triage denied>closed resolved>closed reopened>triage
handler: circumstance_noted>submitted circumstance_noted>triage* triage>circumstance_noted triage>info_requested
  coverage_review>info_requested investigation>info_requested info_requested>triage* triage>coverage_review
  coverage_review>investigation coverage_review>decision_pending investigation>decision_pending accepted>response_active
  partial>response_active response_active>settlement_agreed settlement_agreed>payment_pending payment_pending>resolved
lead: decision_pending>accepted decision_pending>partial decision_pending>denied decision_pending>coverage_review*
  settlement_agreed>response_active* payment_pending>response_active* closed>reopened* resolved>reopened* denied>reopened*`;
const expected = EXPECTED.trim().split(/\n(?=\w+:)/).flatMap(group => {
  const [who, moves] = group.split(':');
  return moves!.trim().split(/\s+/).map(move => `${who} ${move}`);
}).sort();

describe('the moves of a claim', () => {
  it('are the rows of the spec and of DN-15, and no other', () => {
    expect(CLAIM_MOVES.map(move => `${move.role ?? move.actor} ${move.from}>${move.to}${move.note ? '*' : ''}`).sort()).toEqual(expected);
  });
  it('are found by state and actor, and everything else is refused', () => {
    let found = 0;
    for (const from of CLAIM_STATES) for (const to of CLAIM_STATES) for (const actor of CLAIM_ACTOR_TYPES) if (findMove(from, to, actor)) found += 1;
    expect(found).toBe(CLAIM_MOVES.length);
    expect(findMove('triage', 'accepted', 'operations')).toBeNull();
    expect(findMove('decision_pending', 'withdrawn', 'insured')).toBeNull();
    expect(findMove('info_requested', 'denied', 'system')).toBeNull();
  });
  it('never leave a claim with no way out, except the two ends', () => {
    expect(CLAIM_STATES.filter(state => !CLAIM_MOVES.some(move => move.from === state))).toEqual(['withdrawn']);
  });
  it('count a circumstance as open, and a draft as not', () => {
    expect(CLAIM_STATES.filter(state => !isOpen(state))).toEqual(['draft', 'closed', 'withdrawn']);
  });
});
