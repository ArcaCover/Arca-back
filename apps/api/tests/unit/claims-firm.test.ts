import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { EMPTY_FNOL, InsuredClaimView, type FnolDraft, type FnolSubmission } from '@arca/contracts';
import { addDays } from '../../src/claims/calendar.js';
import { CLAIMS_CONFIG } from '../../src/claims/config.js';
import { movePatch, withDemand } from '../../src/claims/lifecycle.js';
import type { ClaimChange } from '../../src/claims/types.js';
import { claimsHarness, fullReport, issuedPolicy, type ClaimsHarness, type Firm, type Person } from '../fixtures/claims.js';

const DAY = '2027-01-15';
type Full = Extract<InsuredClaimView, { access: 'full' }>;
const full = (view: InsuredClaimView): Full => { InsuredClaimView.parse(view); if (view.access !== 'full') throw new Error('Not the full view'); return view; };
const noDemand = { exists: false, kind: null, receivedDate: null } as const;
/** First-party and with nobody demanding: a claim that needs no document. */
const firstParty = (change: Partial<FnolSubmission> = {}) => fullReport({ incidentCategory: 'fix_needed', demand: noDemand, ...change });
const circumstance = (change: Partial<FnolSubmission> = {}) => fullReport({ demand: noDemand, ...change });

async function setup(options: { policy?: boolean } = {}) {
  const h = claimsHarness();
  // The emails stay in the store, where these tests count them.
  Object.assign(h.claims.deps, { sendSoon: () => undefined });
  const firm = await h.firm('firm', options.policy ?? true);
  const lead = await h.staff('lead@arca.example', 'claims_lead', 'claims_handler');
  return { h, firm, lead, service: h.claims.firm };
}
async function drafted(h: ClaimsHarness, firm: Firm, report: FnolDraft, documents = 0): Promise<Full> {
  const { user } = firm.owner, service = h.claims.firm;
  const draft = full(await service.create(user, firm.orgId));
  for (let count = 0; count < documents; count += 1) await h.attach(draft.id, firm.owner);
  return full(await service.save(user, firm.orgId, draft.id, { revision: draft.revision, report }));
}
async function sent(h: ClaimsHarness, firm: Firm, report: FnolDraft, documents = 0): Promise<Full> {
  const draft = await drafted(h, firm, report, documents);
  return full(await h.claims.firm.submit(firm.owner.user, firm.orgId, draft.id, { revision: draft.revision }));
}
/** What ARCA's console does, straight on the store: its service is another task's. */
async function ops(h: ClaimsHarness, claimId: string, by: Person, change: Partial<ClaimChange>) {
  const claim = (await h.repository.get(claimId))!;
  return h.repository.apply({ claimId, revision: claim.revision, at: h.at(), actor: { type: 'operations', userId: by.user.userId }, ...change,
    ...(change.moves ? { patch: movePatch(claim, change.moves.map(move => move.to), h.clock(), change.patch) } : {}) });
}
const step = (to: 'coverage_review' | 'decision_pending' | 'response_active' | 'info_requested' | 'accepted' | 'denied') => [{ to, by: 'actor' as const, note: null }];
async function decided(h: ClaimsHarness, claimId: string, lead: Person, result: 'accepted' | 'denied') {
  const proposalId = randomUUID();
  await ops(h, claimId, lead, { moves: step('coverage_review') });
  await ops(h, claimId, lead, { moves: step('decision_pending') });
  await ops(h, claimId, lead, { propose: { id: proposalId, result, reason: 'Internal reason', message: 'What the firm reads' } });
  await ops(h, claimId, lead, { moves: step(result), review: { proposalId, status: 'approved', note: null } });
}
const refusal = (code: string, message?: RegExp) => expect.objectContaining({ claimCode: code, ...(message ? { message: expect.stringMatching(message) } : {}) });

describe('sending the first report', () => {
  it('names every field that is missing, and leaves the draft as it was', async () => {
    const { h, firm, service } = await setup();
    const draft = full(await service.create(firm.owner.user, firm.orgId));
    await expect(service.submit(firm.owner.user, firm.orgId, draft.id, { revision: 1 })).rejects.toEqual(refusal('claim_incomplete',
      /^Missing or not valid: awarenessDate, demand\.exists, incidentCategory, shortDescription, aiSystems, contact\.name, contact\.email, contact\.phone$/));
    expect(await h.repository.get(draft.id)).toMatchObject({ state: 'draft', revision: 1, case_number: null });
  });
  it.each<[string, FnolDraft, string]>([
    ['awareness', { ...firstParty(), awarenessDate: null }, 'awarenessDate'],
    ['the kind of the demand', { ...fullReport(), demand: { exists: true, kind: null, receivedDate: DAY } }, 'demand.kind'],
    ['the date of the demand', { ...fullReport(), demand: { exists: true, kind: 'lawsuit', receivedDate: null } }, 'demand.receivedDate'],
    ['a blank tool', { ...firstParty(), aiSystems: [{ vendor: 'Acme', tool: '', version: null }] }, 'aiSystems.0.tool'],
    ['a wrong email', { ...firstParty(), contact: { ...fullReport().contact, email: 'dana' } }, 'contact.email'],
    ['a deadline with no date', { ...firstParty(), deadlines: [{ kind: 'court', date: null }] }, 'deadlines.0.date'],
    ['a date after today', firstParty({ awarenessDate: '2027-01-16' }), 'awarenessDate (after today)'],
    ['a demand received after today', fullReport({ demand: { exists: true, kind: 'lawsuit', receivedDate: '2027-01-16' } }), 'demand.receivedDate (after today)'],
  ])('refuses %s', async (_what, report, field) => {
    const { h, firm, service } = await setup();
    const draft = await drafted(h, firm, report, 1);
    await expect(service.submit(firm.owner.user, firm.orgId, draft.id, { revision: draft.revision }))
      .rejects.toEqual(expect.objectContaining({ claimCode: 'claim_incomplete', code: 'unprocessable', message: `Missing or not valid: ${field}` }));
  });
  it('takes today as the day in New York, not in UTC', async () => {
    const { h, firm, service } = await setup();
    h.setNow('2027-01-16T03:00:00.000Z');
    const draft = await drafted(h, firm, firstParty({ awarenessDate: '2027-01-16' }));
    await expect(service.submit(firm.owner.user, firm.orgId, draft.id, { revision: draft.revision })).rejects.toEqual(refusal('claim_incomplete', /awarenessDate/));
    const today = await sent(h, firm, firstParty({ awarenessDate: DAY }));
    expect((await h.repository.get(today.id))!.days_since_awareness).toBe(0);
  });
  it('asks again for a document whose file was purged from an old draft, without spending a report', async () => {
    const { h, firm, service } = await setup();
    const draft = await drafted(h, firm, fullReport());
    await h.attach(draft.id, firm.owner);
    await h.repository.markDocumentPurged((await h.repository.bundle(draft.id))!.documents[0]!.id, h.at());
    for (let n = 0; n <= CLAIMS_CONFIG.reportsPerDay; n++) {
      await expect(service.submit(firm.owner.user, firm.orgId, draft.id, { revision: draft.revision })).rejects.toEqual(refusal('claim_incomplete', /demand\.documents$/));
    }
  });
  it('refuses a demand without its document, and takes it with one', async () => {
    const { h, firm, service } = await setup();
    const draft = await drafted(h, firm, fullReport());
    await expect(service.submit(firm.owner.user, firm.orgId, draft.id, { revision: draft.revision })).rejects.toEqual(refusal('claim_incomplete', /demand\.documents$/));
    await h.attach(draft.id, firm.owner);
    const view = full(await service.submit(firm.owner.user, firm.orgId, draft.id, { revision: draft.revision }));
    expect(view).toMatchObject({ caseNumber: 'ARCA-CLM-2027-000001', label: 'Under review', reportedAt: h.at(), policyNumber: 'ARCA-FL-2026-000001' });
    expect(view.timeline).toEqual([{ event: 'reported', at: h.at() }]);
    expect(await h.repository.get(draft.id)).toMatchObject({ state: 'triage', insured_name: 'Smith & Co' });
  });
  it.each<[string, FnolSubmission, string]>([
    ['third-party with nobody demanding is a circumstance', circumstance(), 'circumstance_noted'],
    ['first-party with nobody demanding is a claim', firstParty(), 'triage'],
    ['something else is a claim to classify', circumstance({ incidentCategory: 'other' }), 'triage'],
  ])('%s', async (_what, report, state) => {
    const { h, firm } = await setup();
    const view = await sent(h, firm, report);
    expect((await h.repository.get(view.id))!.state).toBe(state);
    expect(view.label).toBe(state === 'triage' ? 'Under review' : 'Logged');
  });
  it('keeps the contact as sent: lower case, and told by email', async () => {
    const { h, firm } = await setup();
    const view = await sent(h, firm, firstParty({ contact: { ...fullReport().contact, email: 'Dana@Firm.Example' } }));
    expect(view.report.contact.email).toBe('dana@firm.example');
    const emails = await h.repository.leaseEmails(h.at(), h.at(), 10);
    expect(emails.map(email => [email.kind, email.to_address]).sort()).toEqual([['claim_received', 'dana@firm.example'], ['claim_received', 'owner@firm.example']]);
  });
  it('tells the leads at once of a circumstance with a court deadline, and no one of one without', async () => {
    const { h, firm, lead } = await setup();
    await sent(h, firm, circumstance());
    expect((await h.repository.notices(lead.user.userId, 10)).notices).toEqual([]);
    await sent(h, firm, circumstance({ deadlines: [{ kind: 'court', date: '2027-01-20' }] }));
    expect((await h.repository.notices(lead.user.userId, 10)).notices.map(notice => notice.kind)).toEqual(['urgent_circumstance']);
  });
  it.each([[30, false], [31, true]])('known for %i days: late notice %s', async (days, late) => {
    const { h, firm } = await setup();
    const view = await sent(h, firm, firstParty({ awarenessDate: addDays(DAY, -days) }));
    expect(await h.repository.get(view.id)).toMatchObject({ late_notice: late, days_since_awareness: days });
  });
});

describe('the policy a report falls under', () => {
  it.each([[59, false], [60, true], [61, true]])('ended %i days ago: accepted, out of period %s', async (days, out) => {
    const { h, firm } = await setup({ policy: false });
    h.policies.push(issuedPolicy(firm.orgId, { effective_from: '2025-11-01', effective_to: addDays(DAY, -days) }));
    expect((await h.claims.firm.list(firm.owner.user, firm.orgId)).canOpen).toBe(true);
    const view = await sent(h, firm, firstParty());
    expect(await h.repository.get(view.id)).toMatchObject({ state: 'triage', out_of_period: out });
  });
  it('is the one in force, or else the last that ended', async () => {
    const { h, firm } = await setup({ policy: false });
    h.policies.push(issuedPolicy(firm.orgId, { policy_number: 'ENDED-LAST', effective_from: '2025-01-10', effective_to: '2026-01-10' }),
      issuedPolicy(firm.orgId, { policy_number: 'ENDED-FIRST', effective_from: '2024-01-10', effective_to: '2025-01-10' }));
    expect((await sent(h, firm, firstParty())).policyNumber).toBe('ENDED-LAST');
    h.policies.push(issuedPolicy(firm.orgId, { policy_number: 'IN-FORCE' }));
    expect((await sent(h, firm, firstParty())).policyNumber).toBe('IN-FORCE');
  });
  it('without any, nothing opens and the list says so', async () => {
    const { h, firm, service } = await setup({ policy: false });
    h.policies.push(issuedPolicy(firm.orgId, { status: 'pending_payment' }), issuedPolicy(randomUUID()));
    await expect(service.create(firm.owner.user, firm.orgId)).rejects.toEqual(refusal('claim_no_policy'));
    expect(await service.list(firm.owner.user, firm.orgId)).toEqual({ claims: [], canOpen: false });
  });
});

describe('after it was sent', () => {
  it('a circumstance becomes a claim, with its number and the moment of the notice', async () => {
    const { h, firm, service } = await setup();
    const handler = await h.staff('handler@arca.example', 'claims_handler');
    const logged = await sent(h, firm, circumstance({ deadlines: [{ kind: 'other', date: '2027-03-01' }] }));
    h.advance(40 * 86_400_000);
    const demand = { kind: 'lawsuit', receivedDate: '2027-02-20' } as const;
    const request = { revision: logged.revision, demand, deadlines: [{ kind: 'court' as const, date: '2027-03-10' }] };
    await expect(service.convert(firm.owner.user, firm.orgId, logged.id, request)).rejects.toEqual(refusal('claim_incomplete', /: demand\.documents$/));
    await h.attach(logged.id, firm.owner);
    await expect(service.convert(firm.owner.user, firm.orgId, logged.id, { ...request, demand: { ...demand, receivedDate: '2027-02-25' } }))
      .rejects.toEqual(refusal('claim_incomplete', /: demand\.receivedDate \(after today\)$/));
    const view = full(await service.convert(firm.owner.user, firm.orgId, logged.id, request));
    expect(view).toMatchObject({ caseNumber: logged.caseNumber, reportedAt: logged.reportedAt, label: 'Under review', report: { demand: { exists: true, ...demand },
      deadlines: [{ kind: 'other', date: '2027-03-01' }, { kind: 'court', date: '2027-03-10' }] } });
    expect(view.timeline.map(row => row.event)).toEqual(['circumstance_logged', 'converted']);
    expect(await h.repository.get(logged.id)).toMatchObject({ state: 'triage', urgent: true, converted_at: h.at() });
    expect((await h.repository.notices(handler.user.userId, 10)).notices.map(notice => notice.kind)).toEqual(['claim_queued']);
    await expect(service.convert(firm.owner.user, firm.orgId, logged.id, { ...request, revision: view.revision })).rejects.toEqual(refusal('claim_move_refused'));
  });
  it('deadlines never add up to more than a report can hold', async () => {
    const { h, firm, service } = await setup();
    const deadlines = (from: number, count: number) => Array.from({ length: count }, (_, day) => ({ kind: 'court' as const, date: addDays('2027-03-01', from + day) }));
    const logged = await sent(h, firm, circumstance({ deadlines: deadlines(0, 15) }), 1);
    const convert = (more: FnolSubmission['deadlines']) => service.convert(firm.owner.user, firm.orgId, logged.id,
      { revision: logged.revision, demand: { kind: 'lawsuit', receivedDate: DAY }, deadlines: more });
    await expect(convert(deadlines(15, 6))).rejects.toEqual(refusal('claim_incomplete', /deadlines/));
    expect(() => withDemand({ report: circumstance({ deadlines: deadlines(0, 20) }) } as never, null, deadlines(20, 1))).toThrow(/at most 20/);
    // Repeated ones count once.
    expect(full(await convert([...deadlines(0, 5), ...deadlines(15, 5)])).report.deadlines).toHaveLength(20);
  });

  it('is withdrawn before the decision, and never from there on', async () => {
    const { h, firm, lead, service } = await setup();
    const { user } = firm.owner;
    const withdraw = (view: Full) => service.withdraw(user, firm.orgId, view.id, { revision: view.revision });
    const again = async (id: string) => full(await service.view(user, firm.orgId, id));
    for (const view of [await drafted(h, firm, EMPTY_FNOL), await sent(h, firm, circumstance()), await sent(h, firm, firstParty())]) {
      expect(view.actions).toContain('withdraw');
      const gone = full(await withdraw(view));
      expect(gone).toMatchObject({ label: 'Withdrawn', actions: [] });
      await expect(withdraw(gone)).rejects.toEqual(refusal('claim_move_refused'));
    }
    const { id } = await sent(h, firm, firstParty());
    await ops(h, id, lead, { moves: step('coverage_review') });
    expect((await again(id)).actions).toContain('withdraw');
    await ops(h, id, lead, { moves: step('decision_pending') });
    const pending = await again(id);
    expect(pending.actions).toEqual([]);
    // Not the name of an internal state.
    await expect(withdraw(pending)).rejects.toEqual(refusal('claim_move_refused', /^This claim can no longer be withdrawn$/));
    expect((await h.repository.get(id))!.state).toBe('decision_pending');
  });

  it('a denial is reviewed until its last day, and once', async () => {
    const { h, firm, lead, service } = await setup();
    const { user } = firm.owner;
    const view = async (id: string) => full(await service.view(user, firm.orgId, id));
    const review = async (id: string) => full(await service.requestReview(user, firm.orgId, id, { revision: (await view(id)).revision, reason: 'New evidence' }));
    const [first, second] = [await sent(h, firm, firstParty()), await sent(h, firm, firstParty())];
    await expect(review(first.id)).rejects.toEqual(refusal('claim_move_refused'));
    await decided(h, first.id, lead, 'denied');
    await decided(h, second.id, lead, 'denied');
    expect((await view(first.id)).decisions).toEqual([{ result: 'denied', message: 'What the firm reads', decidedAt: h.at(), reviewUntil: '2027-02-14' }]);

    h.setNow('2027-02-15T04:30:00.000Z'); // 23:30 of the 30th day in New York
    const reviewed = await review(first.id);
    expect(reviewed).toMatchObject({ label: 'Under review', decisions: [{ result: 'denied', reviewUntil: null }] });
    expect(reviewed.timeline.map(row => row.event)).toEqual(['reported', 'decision', 'review_requested']);
    expect(await h.repository.get(first.id)).toMatchObject({ state: 'triage', review_reason: 'New evidence', closes_on: null });
    expect((await h.repository.notices(lead.user.userId, 20)).notices.map(notice => notice.kind)).toContain('review_requested');

    h.setNow('2027-02-15T05:00:00.000Z'); // the 31st, with the timer still to run
    expect(await view(second.id)).toMatchObject({ actions: [], decisions: [{ reviewUntil: null }] });
    await expect(review(second.id)).rejects.toEqual(refusal('claim_move_refused'));

    await decided(h, first.id, lead, 'denied');
    const twice = await view(first.id);
    expect(twice).toMatchObject({ label: 'Not covered', actions: [] });
    expect(twice.decisions).toHaveLength(2);
    expect(twice.decisions[0]!.decidedAt > twice.decisions[1]!.decidedAt).toBe(true);
    await expect(review(first.id)).rejects.toEqual(refusal('claim_move_refused'));
  });

  it('an answer needs every item, tells the handler and goes back to triage', async () => {
    const { h, firm, lead, service } = await setup();
    const { id } = await sent(h, firm, firstParty());
    await ops(h, id, lead, { patch: { assigned_to: lead.user.userId } });
    const [question, file, other] = [randomUUID(), randomUUID(), randomUUID()], requestId = randomUUID();
    await ops(h, id, lead, { moves: step('info_requested'), openRequest: { id: requestId, due_date: '2027-01-29', items: [
      { id: question, kind: 'answer', prompt: 'When was it filed?' }, { id: file, kind: 'document', prompt: 'The invoice of the vendor' }] } });
    const { user } = firm.member;
    const { revision } = await service.view(user, firm.orgId, id) as Full;
    const answer = (answers: Array<{ itemId: string; answer: string }>, change = {}) =>
      service.answerInfo(user, firm.orgId, id, { revision, requestId, answers, ...change });
    await expect(answer([])).rejects.toEqual(refusal('claim_incomplete', /: item 1, item 2$/));
    await expect(answer([{ itemId: question, answer: 'In May' }])).rejects.toEqual(refusal('claim_incomplete', /: item 2$/));
    await h.attach(id, firm.member, { purpose: 'info', itemId: file, name: 'invoice.pdf' });
    await expect(answer([{ itemId: question, answer: 'In May' }, { itemId: other, answer: 'Lost' }])).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(answer([{ itemId: question, answer: 'In May' }], { requestId: other })).rejects.toEqual(refusal('claim_move_refused'));
    expect((await h.repository.get(id))!.state).toBe('info_requested');

    expect(await answer([{ itemId: question, answer: 'In May' }])).toMatchObject({ access: 'contributor', label: 'Under review', infoRequest: null, actions: [] });
    expect((await h.repository.get(id))!.state).toBe('triage');
    expect((await h.repository.notices(lead.user.userId, 20)).notices.map(notice => notice.kind)).toContain('info_provided');
    const owner = full(await service.view(firm.owner.user, firm.orgId, id));
    expect(owner.infoRequests).toMatchObject([{ status: 'answered', answeredAt: h.at(), items: [{ answer: 'In May', documents: [] },
      { answer: null, documents: [{ name: 'invoice.pdf', uploadedBy: 'member@firm.example' }] }] }]);
    expect(owner.timeline.map(row => row.event)).toEqual(['reported', 'info_requested', 'info_provided']);
  });
  it('after acceptance an answer moves nothing', async () => {
    const { h, firm, lead, service } = await setup();
    const { id } = await sent(h, firm, firstParty());
    await decided(h, id, lead, 'accepted');
    await ops(h, id, lead, { moves: step('response_active') });
    const itemId = randomUUID(), requestId = randomUUID();
    await ops(h, id, lead, { openRequest: { id: requestId, due_date: '2027-01-29', items: [{ id: itemId, kind: 'answer', prompt: 'The total?' }] } });
    const asked = full(await service.view(firm.admin.user, firm.orgId, id));
    expect(asked).toMatchObject({ label: 'Covered — in progress', actions: ['answer_info'] });
    const updated = (await h.repository.get(id))!.last_update_at;
    h.advance(60_000);
    const view = full(await service.answerInfo(firm.admin.user, firm.orgId, id, { revision: asked.revision, requestId, answers: [{ itemId, answer: '12' }] }));
    expect(view).toMatchObject({ label: 'Covered — in progress', actions: [], infoRequests: [{ status: 'answered' }] });
    // The firm answering is not ARCA keeping it posted.
    expect(await h.repository.get(id)).toMatchObject({ state: 'response_active', last_update_at: updated });
  });
});

describe('two people on one claim', () => {
  it('the second gets claim_changed and overwrites nothing', async () => {
    const { h, firm, service } = await setup();
    const draft = await drafted(h, firm, firstParty({ shortDescription: 'First' }));
    await service.save(firm.admin.user, firm.orgId, draft.id, { revision: draft.revision, report: firstParty({ shortDescription: 'Second' }) });
    const stale = { revision: draft.revision };
    await expect(service.save(firm.owner.user, firm.orgId, draft.id, { ...stale, report: firstParty({ shortDescription: 'Third' }) }))
      .rejects.toEqual(refusal('claim_changed'));
    await expect(service.submit(firm.owner.user, firm.orgId, draft.id, stale)).rejects.toEqual(refusal('claim_changed'));
    await expect(service.withdraw(firm.owner.user, firm.orgId, draft.id, stale)).rejects.toEqual(refusal('claim_changed'));
    expect(await h.repository.get(draft.id)).toMatchObject({ state: 'draft', report: { shortDescription: 'Second' } });
    // Sent meanwhile: what they are told is that it changed, before anything about what it can do now.
    await service.submit(firm.admin.user, firm.orgId, draft.id, { revision: draft.revision + 1 });
    await expect(service.save(firm.owner.user, firm.orgId, draft.id, { ...stale, report: firstParty() })).rejects.toEqual(refusal('claim_changed'));
  });
  it('two sent at the same moment: one goes in, with one number and one round of emails', async () => {
    const { h, firm, service } = await setup();
    const draft = await drafted(h, firm, firstParty());
    const results = await Promise.allSettled([firm.owner, firm.admin].map(({ user }) => service.submit(user, firm.orgId, draft.id, { revision: draft.revision })));
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(result => result.status === 'rejected')).toMatchObject({ reason: refusal('claim_changed') });
    expect((await h.repository.leaseEmails(h.at(), h.at(), 10))).toHaveLength(2);
  });
  it('a note of ARCA does not make the firm\'s next write fail', async () => {
    const { h, firm, lead, service } = await setup();
    const view = await sent(h, firm, firstParty());
    await ops(h, view.id, lead, { patch: { reserve_cents: 5 }, events: [{ id: randomUUID(), kind: 'note', text: 'A note', data: {} }] });
    expect(await service.withdraw(firm.owner.user, firm.orgId, view.id, { revision: view.revision })).toMatchObject({ label: 'Withdrawn' });
  });
});
