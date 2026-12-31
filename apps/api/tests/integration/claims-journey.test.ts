import { describe, expect, it } from 'vitest';
import type { FnolSubmission } from '@arca/contracts';
import { claimsJourney, type ClaimsJourney } from '../fixtures/claims-mock.js';

// Whole claims over HTTP in mock, from the first report to the end, as the two screens would make them (DN-15 §4).
const reportOf = (j: ClaimsJourney, demand: boolean): FnolSubmission => ({ awarenessDate: j.today(-2),
  demand: demand ? { exists: true, kind: 'demand_letter', receivedDate: j.today(-1) } : { exists: false, kind: null, receivedDate: null },
  incidentCategory: 'work_product_harm', shortDescription: 'The research assistant cited two cases that do not exist.',
  aiSystems: [{ vendor: 'Acme', tool: 'Research Assistant', version: null }], contact: { name: 'Dana Reyes', email: 'dana@firm.example', phone: '+1 305 555 0100' }, deadlines: [] });
const COVERAGE = { inForce: true, withinPeriod: true, withinRetro: 'no_retroactive_date' as const, triggered: ['ai_work_product_errors' as const], reservationOfRights: false };
const CAUSATION = { system: 'Research Assistant', input: 'A question on limitation periods', output: 'Two cases that do not exist', howUsed: 'Pasted into a brief',
  reviewProcess: 'One associate read it', linkToHarm: 'The motion was denied' };

/** From the queue to a decision told to the firm. */
async function decide(j: ClaimsJourney, result: 'accepted' | 'denied') {
  await j.command(j.handler, { type: 'confirm_category', category: 'work_product_harm' });
  await j.command(j.handler, { type: 'start_coverage_review', note: null });
  await j.command(j.handler, { type: 'save_coverage', coverage: COVERAGE });
  await j.command(j.handler, { type: 'set_reserve', reserveCents: 4_000_000, note: 'A first look' });
  await j.command(j.handler, { type: 'start_investigation', note: null });
  await j.command(j.handler, { type: 'save_investigation', causation: CAUSATION, forensicVendor: null });
  await j.command(j.handler, { type: 'send_to_decision', note: null });
  const { proposals } = await j.command(j.handler, { type: 'propose_decision', result, reason: 'Reserve of 40,000 fits', message: `Your claim is ${result}.` });
  return j.command(j.lead, { type: 'approve_decision', proposalId: proposals[0]!.id });
}

describe('an insurance claim from end to end', () => {
  it('is reported, answered, accepted, settled, resolved and closed by the clock', async () => {
    const j = await claimsJourney();
    const sent = await j.report(reportOf(j, true));
    expect(sent).toMatchObject({ label: 'Under review', caseNumber: expect.stringMatching(/^ARCA-CLM-\d{4}-000001$/) });
    expect(await j.notices(j.owner)).toContain('claim_received');
    expect(await j.notices(j.handler)).toContain('claim_queued');
    await j.take();

    // ARCA asks; a member brings the document and answers nothing in the owner's name.
    const asked = await j.command(j.handler, { type: 'request_info', dueDate: null,
      items: [{ kind: 'answer', prompt: 'Who reviewed the brief?' }, { kind: 'document', prompt: 'The order of the court' }] });
    expect(asked.state).toBe('info_requested');
    const waiting = await j.read();
    expect(waiting.label).toBe('Action needed');
    const request = waiting.infoRequests[0]!;
    const [answer, document] = [request.items.find(item => item.kind === 'answer')!, request.items.find(item => item.kind === 'document')!];
    await j.firmUpload(j.member, { purpose: 'info', itemId: document.id });
    const answered = await j.write('info', { requestId: request.id, answers: [{ itemId: answer.id, answer: 'An associate did.' }] });
    expect(answered.label).toBe('Under review');
    expect(await j.notices(j.handler)).toContain('info_provided');

    expect((await decide(j, 'accepted')).state).toBe('accepted');
    const told = await j.read();
    expect(told).toMatchObject({ label: 'Covered — in progress', decisions: [{ result: 'accepted', message: 'Your claim is accepted.' }] });
    // Nothing of ARCA's side is anywhere in what the firm reads.
    expect(JSON.stringify(told)).not.toMatch(/reserve|40,000|4000000|A first look|causation|handler@|lead@/i);

    await j.command(j.handler, { type: 'start_response', note: null });
    await j.command(j.handler, { type: 'save_response', arcaControlsDefense: true, counselAssigned: 'Lee & Partners', approvedCosts: [{ description: 'Expert', amountCents: 200_000 }] });
    const settled = await j.command(j.handler, { type: 'agree_settlement', breakdown: { indemnityCents: 3_000_000, defenseCents: 500_000, firstPartyCents: 0 } });
    expect(settled.settlement!.amountCents).toBe(3_500_000);
    const payable = await j.command(j.handler, { type: 'compute_payable', payee: 'The former client', retentionCents: 250_000, retentionNote: 'As the policy says', overLimitNote: null });
    expect(payable.payment).toMatchObject({ payableCents: 3_250_000, disbursementEnabled: false, paymentExecuted: false });
    expect((await j.command(j.handler, { type: 'resolve', outcome: 'Settled with the client', lossLessons: null })).state).toBe('resolved');
    expect((await j.read()).label).toBe('Resolved');

    await j.days(29);
    expect((await j.read()).label).toBe('Resolved');
    await j.days(2);
    expect((await j.read()).label).toBe('Closed');
    // Resolved and closed are told by email only (spec §5), so the bell's last word is the decision.
    expect((await j.notices(j.owner))[0]).toBe('decision_available');
    expect(await j.states()).toEqual([['draft', 'insured'], ['submitted', 'insured'], ['acknowledged', 'system'], ['triage', 'system'], ['info_requested', 'operations'],
      ['triage', expect.any(String)], ['coverage_review', 'operations'], ['investigation', 'operations'], ['decision_pending', 'operations'],
      ['accepted', 'operations'], ['response_active', 'operations'], ['settlement_agreed', 'operations'], ['payment_pending', 'operations'],
      ['resolved', 'operations'], ['closed', 'system']]);
  });

  it('is noted as a circumstance, then becomes a claim when the demand arrives', async () => {
    const j = await claimsJourney();
    const noted = await j.report(reportOf(j, false));
    expect(noted).toMatchObject({ label: 'Logged', actions: expect.arrayContaining(['convert']) });
    // Months later: nothing ran out, and it was never on hold.
    await j.days(90);
    expect((await j.read()).label).toBe('Logged');
    await j.firmUpload(j.owner, { purpose: 'demand' });
    const converted = await j.write('convert', { demand: { kind: 'lawsuit', receivedDate: j.today(-1) }, deadlines: [{ kind: 'court', date: j.today(20) }] });
    expect(converted).toMatchObject({ label: 'Under review', caseNumber: noted.caseNumber, reportedAt: noted.reportedAt });
    expect(await j.take()).toMatchObject({ state: 'triage', flags: { urgent: true, lateNotice: false }, convertedAt: expect.any(String) });
  });

  it('is denied, reviewed once at the request of the firm, and closed when the second denial stands', async () => {
    const j = await claimsJourney();
    await j.report(reportOf(j, true));
    await j.take();
    await decide(j, 'denied');
    const denied = await j.read();
    expect(denied).toMatchObject({ label: 'Not covered', decisions: [{ result: 'denied', reviewUntil: j.today(30) }], actions: expect.arrayContaining(['request_review']) });
    await j.days(30);
    const reviewing = await j.write('review-request', { reason: 'The brief was filed after the policy began.' });
    expect(reviewing.label).toBe('Under review');
    expect(await j.notices(j.handler)).toContain('review_requested');
    expect((await j.detail()).reviewRequest).toMatchObject({ reason: 'The brief was filed after the policy began.' });

    await decide(j, 'denied');
    const again = await j.read();
    expect(again.decisions).toHaveLength(2);
    expect(again.actions).not.toContain('request_review');
    await j.days(32);
    expect((await j.read()).label).toBe('Closed');
  });

  it('reminds the firm of what it owes, then goes on hold, and a late answer brings it back', async () => {
    const j = await claimsJourney();
    await j.report(reportOf(j, true));
    await j.take();
    await j.command(j.handler, { type: 'request_info', dueDate: j.today(10), items: [{ kind: 'answer', prompt: 'Who reviewed the brief?' }] });
    const reminders = async () => (await j.notices(j.owner)).filter(kind => kind === 'info_reminder').length;
    for (let day = 0; day < 13; day++) await j.days(1);
    expect(await reminders()).toBeGreaterThanOrEqual(2);
    expect((await j.detail()).flags.onHold).toBe(false);
    for (let day = 0; day < 2; day++) await j.days(1);
    expect(await reminders()).toBe(3);
    expect(await j.detail()).toMatchObject({ state: 'info_requested', flags: { onHold: true } });
    expect(await j.notices(j.handler)).toContain('claim_on_hold');
    const { infoRequests: [request] } = await j.read();
    await j.write('info', { requestId: request!.id, answers: [{ itemId: request!.items[0]!.id, answer: 'An associate did.' }] });
    expect((await j.detail()).flags.onHold).toBe(false);
  });
});
