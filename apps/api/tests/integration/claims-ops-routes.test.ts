import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { OpsClaimCommandResponse, OpsClaimDetail, OpsClaimExposure, OpsClaimLog, OpsClaimPage, OpsHandlerList, type FnolSubmission,
  type OpsClaimCommand } from '@arca/contracts';
import { CLAIMS_CONFIG } from '../../src/claims/config.js';
import { submission } from '../../src/claims/lifecycle.js';
import { ClaimMoveRefused, type ClaimRecord } from '../../src/claims/types.js';
import { claimsHarness, fullReport, type Person } from '../fixtures/claims.js';

const SECRET = 'The Pelican matter';

/** The console over HTTP: one person of each column of the permission table (DN-15 §5), and reports as the firm would leave them. */
async function setup() {
  const h = claimsHarness();
  const firm = await h.firm();
  const [handler, other, lead, underwriter, admin] = await Promise.all([h.staff('handler@arca.example', 'claims_handler'),
    h.staff('other@arca.example', 'claims_handler'), h.staff('lead@arca.example', 'claims_lead'), h.staff('uw@arca.example', 'underwriter'),
    h.person('admin@arca.example')]);
  await h.webapp.grantPlatformAdmin(admin.user.userId, null);

  async function draft(change: Partial<FnolSubmission> = {}): Promise<ClaimRecord> {
    const at = h.at(), blank = { incidentDescription: '', aiOutputDescription: '', aiHowUsed: '', harmDescription: '', affectedMatterRef: '' };
    return h.repository.create({ id: randomUUID(), org_id: firm.orgId, state: 'draft', config_version: CLAIMS_CONFIG.version, revision: 1, firm_revision: 1,
      created_by: firm.owner.user.userId, created_at: at, updated_at: at, report: fullReport({ shortDescription: SECRET, ...change }), case_seq: null,
      case_number: null, reported_at: null, policy_id: null, policy_number: null, policy_effective_from: null, policy_effective_to: null,
      policy_limit_cents: null, insured_name: null, days_since_awareness: null, late_notice: false, out_of_period: false, reporting_ends_on: null,
      converted_at: null, urgent: false, on_hold_since: null, assigned_to: null, confirmed_category: null, narrative: blank,
      coverage: { inForce: null, withinPeriod: null, withinRetro: null, triggered: [], reservationOfRights: false }, reserve_cents: null,
      investigation: { causation: { system: '', input: '', output: '', howUsed: '', reviewProcess: '', linkToHarm: '' }, forensicVendor: null },
      response: { arcaControlsDefense: false, counselAssigned: null, approvedCosts: [] }, settlement: null, payable: null, outcome: null,
      loss_lessons: null, resolved_at: null, closed_at: null, closes_on: null, review_reason: null, review_requested_at: null,
      human_contact_due_at: null, coverage_due_at: null, coverage_paused_at: null, last_update_at: at });
  }
  async function report(change: Partial<FnolSubmission> = {}): Promise<string> {
    const claim = await draft(change), sent = claim.report as FnolSubmission;
    if (sent.demand.exists) await h.attach(claim.id, firm.owner);
    await h.repository.apply({ claimId: claim.id, revision: 1, at: h.at(), actor: { type: 'insured', userId: firm.owner.user.userId },
      ...submission(claim, sent, h.policies[0]!, 'Smith & Co', h.clock()) });
    return claim.id;
  }
  const revision = async (id: string) => (await h.repository.get(id))!.revision;
  const send = async (id: string, who: Person, command: OpsClaimCommand, at?: number) =>
    h.call('POST', `/admin/claims/${id}/commands`, who.token, { revision: at ?? await revision(id), command });
  return { ...h, home: firm, handler, other, lead, underwriter, admin, draft, report, revision, send };
}
const NOTE: OpsClaimCommand = { type: 'add_note', text: 'Called the firm' };
const status = (answer: { status: number }) => answer.status;

describe('who may do what at ARCA (DN-15 §5)', () => {
  it('the table, row by row', async () => {
    const s = await setup();
    const id = await s.report();
    expect(status(await s.send(id, s.lead, { type: 'assign', handlerUserId: s.handler.user.userId }))).toBe(200);
    const people = [s.handler, s.other, s.lead, s.underwriter, s.admin];
    const row = async (ask: (who: Person) => Promise<{ status: number }>) => {
      const answers: number[] = [];
      for (const who of people) answers.push(status(await ask(who)));
      return answers;
    };
    //                                                                                           handler, other, lead, underwriter, admin
    expect(await row(who => s.call('GET', '/admin/claims', who.token))).toEqual([200, 200, 200, 403, 200]);
    expect(await row(who => s.call('GET', `/admin/claims/${id}`, who.token))).toEqual([200, 403, 200, 403, 403]);
    expect(await row(who => s.call('GET', `/admin/claims/${id}/log`, who.token))).toEqual([200, 403, 200, 403, 403]);
    expect(await row(who => s.send(id, who, NOTE))).toEqual([200, 403, 200, 403, 403]);
    expect(await row(who => s.send(id, who, { type: 'take' }))).toEqual([409, 403, 409, 403, 403]);
    expect(await row(who => s.call('GET', '/admin/claims/exposure', who.token))).toEqual([403, 403, 200, 200, 200]);
    expect(await row(who => s.call('GET', '/admin/claims/handlers', who.token))).toEqual([403, 403, 200, 403, 403]);
  });
  it('to approve, to return, to reopen and to assign take a lead, even from the handler of the claim', async () => {
    const s = await setup();
    const id = await s.report();
    await s.send(id, s.handler, { type: 'take' });
    const move = async (...path: Array<'coverage_review' | 'decision_pending'>) => s.repository.apply({ claimId: id, revision: await s.revision(id), at: s.at(),
      actor: { type: 'operations', userId: s.handler.user.userId }, moves: path.map(to => ({ to, by: 'actor' as const, note: null })) });
    await move('coverage_review', 'decision_pending');
    const proposed = await s.send(id, s.handler, { type: 'propose_decision', result: 'denied', reason: 'Outside the period', message: 'Our answer' });
    const { proposals: [{ id: proposalId }] } = proposed.body.claim;
    const before = await s.repository.bundle(id);
    for (const command of [{ type: 'approve_decision', proposalId }, { type: 'return_decision', proposalId, note: 'No' }, { type: 'reopen', note: 'Again' },
      { type: 'assign', handlerUserId: s.other.user.userId }] as const) {
      expect(await s.send(id, s.handler, command), command.type).toMatchObject({ status: 409, body: { error: 'claim_move_refused' } });
    }
    expect(await s.repository.bundle(id)).toEqual(before);
    const approved = await s.send(id, s.lead, { type: 'approve_decision', proposalId });
    expect(OpsClaimCommandResponse.parse(approved.body).claim).toMatchObject({ state: 'denied', label: 'Not covered' });
  });
  it('a handler who loses the case loses everything at once, and one who loses the role too', async () => {
    const s = await setup();
    const id = await s.report(), paths = [`/admin/claims/${id}`, `/admin/claims/${id}/log`];
    await s.send(id, s.handler, { type: 'take' });
    for (const path of paths) expect(status(await s.call('GET', path, s.handler.token))).toBe(200);
    expect(status(await s.send(id, s.lead, { type: 'assign', handlerUserId: s.other.user.userId }))).toBe(200);
    for (const path of paths) expect(status(await s.call('GET', path, s.handler.token))).toBe(403);
    expect(await s.send(id, s.handler, NOTE)).toMatchObject({ status: 403, body: { error: 'forbidden' } });
    const [row] = OpsClaimPage.parse((await s.call('GET', '/admin/claims', s.handler.token)).body).claims;
    expect(row).toMatchObject({ canOpen: false, canTake: false, assignedTo: { email: 'other@arca.example' } });

    expect(status(await s.send(id, s.other, NOTE))).toBe(200);
    await s.repository.revokeOpsRole(s.other.user.userId, 'claims_handler', { actor: { actor_kind: 'system', actor_user_id: null }, at: s.at() });
    for (const path of paths) expect(status(await s.call('GET', path, s.other.token))).toBe(403);
    expect(status(await s.send(id, s.other, NOTE))).toBe(403);
  });
  it('a draft, and an id that is no claim, are a 404 to a lead and to a handler, whatever they send', async () => {
    const s = await setup();
    const { id } = await s.draft();
    for (const missing of [id, randomUUID(), 'not-an-id']) for (const who of [s.lead, s.handler]) {
      expect(status(await s.call('GET', `/admin/claims/${missing}`, who.token))).toBe(404);
      expect(status(await s.call('GET', `/admin/claims/${missing}/log`, who.token))).toBe(404);
      for (const command of [NOTE, { type: 'take' }]) {
        expect(status(await s.call('POST', `/admin/claims/${missing}/commands`, who.token, { revision: 1, command }))).toBe(404);
      }
    }
  });
});

describe('taking a claim from the queue', () => {
  it('works with the revision of its row, without having been able to open it', async () => {
    const s = await setup();
    const id = await s.report();
    const rowOf = async (who: Person) => OpsClaimPage.parse((await s.call('GET', '/admin/claims?queue=unassigned', who.token)).body).claims[0]!;
    expect(status(await s.call('GET', `/admin/claims/${id}`, s.handler.token))).toBe(403);
    expect(status(await s.send(id, s.handler, NOTE))).toBe(403);
    for (const who of [s.lead, s.admin]) expect((await rowOf(who)).canTake).toBe(false);
    const row = await rowOf(s.handler), late = await rowOf(s.other);
    expect(row).toMatchObject({ canOpen: false, canTake: true, assignedTo: null, nextDue: { clock: 'human_contact' } });

    const taken = OpsClaimCommandResponse.parse((await s.send(id, s.handler, { type: 'take' }, row.revision)).body);
    expect(taken.claim).toMatchObject({ id, assignedTo: { email: 'handler@arca.example' }, report: { shortDescription: SECRET } });
    expect(taken.claim!.commands).not.toContain('take');
    // The slower one read the same row: it changed, and nothing of the case comes with the answer.
    const refused = await s.send(id, s.other, { type: 'take' }, late.revision);
    expect(refused).toMatchObject({ status: 409, body: { error: 'claim_changed' } });
    expect(JSON.stringify(refused.body)).not.toContain(SECRET);
    expect((await s.repository.get(id))!.assigned_to).toBe(s.handler.user.userId);
  });
  it('is for a handler: not for a lead who is none, an underwriter or a platform admin', async () => {
    const s = await setup();
    const id = await s.report();
    expect(await s.send(id, s.lead, { type: 'take' })).toMatchObject({ status: 409, body: { error: 'claim_move_refused' } });
    for (const who of [s.underwriter, s.admin]) expect(status(await s.send(id, who, { type: 'take' }))).toBe(403);
    expect((await s.repository.get(id))!.assigned_to).toBeNull();
  });
});

describe('what each table shows', () => {
  it('a row of the queue has these fields and nothing of the content', async () => {
    const s = await setup();
    await s.report({ deadlines: [{ kind: 'court', date: '2027-02-01' }] });
    const { body } = await s.call('GET', '/admin/claims', s.admin.token);
    const [row] = OpsClaimPage.parse(body).claims;
    expect(Object.keys(body.claims[0]).sort()).toEqual(['assignedTo', 'canOpen', 'canTake', 'caseNumber', 'flags', 'id', 'nextDue', 'reportedAt', 'revision', 'state']);
    expect(row).toMatchObject({ caseNumber: 'ARCA-CLM-2027-000001', state: 'triage', flags: { urgent: true, lateNotice: false, outOfPeriod: false, onHold: false } });
    const { orgId } = s.home;
    for (const content of [SECRET, orgId, 'Smith', 'Dana', 'work_product_harm', 'ARCA-FL']) expect(JSON.stringify(body)).not.toContain(content);
  });
  it('the exposure has the amount and no way into the case', async () => {
    const s = await setup();
    const id = await s.report();
    await s.report({ demand: { exists: false, kind: null, receivedDate: null } });
    await s.send(id, s.handler, { type: 'take' });
    await s.send(id, s.handler, { type: 'set_reserve', reserveCents: 0, note: 'Nothing expected' });
    const { body } = await s.call('GET', '/admin/claims/exposure', s.underwriter.token);
    expect(OpsClaimExposure.parse(body).claims).toEqual([
      { caseNumber: 'ARCA-CLM-2027-000002', policyNumber: 'ARCA-FL-2026-000001', reportedAt: s.at(), open: true, amountCents: null, amountKind: null },
      { caseNumber: 'ARCA-CLM-2027-000001', policyNumber: 'ARCA-FL-2026-000001', reportedAt: s.at(), open: true, amountCents: 0, amountKind: 'reserve' }]);
  });
  it('the queues split the claims, and page without skipping or repeating any', async () => {
    const s = await setup();
    const ids: string[] = [];
    for (let index = 0; index < 5; index += 1) ids.unshift(await s.report());
    const noted = await s.report({ demand: { exists: false, kind: null, receivedDate: null } });
    await s.send(ids[0]!, s.handler, { type: 'take' });
    await s.send(noted, s.handler, { type: 'take' });
    const page = async (query: string) => OpsClaimPage.parse((await s.call('GET', `/admin/claims?${query}`, s.handler.token)).body);
    const listed = async (queue: string) => (await page(`queue=${queue}`)).claims.map(claim => claim.id);
    expect(await listed('open')).toEqual(ids);
    expect(await listed('unassigned')).toEqual(ids.slice(1));
    expect(await listed('mine')).toEqual([noted, ids[0]]);
    expect(await listed('circumstances')).toEqual([noted]);
    expect(await listed('closed')).toEqual([]);
    const seen: string[] = [];
    let before = '';
    for (const size of [2, 2, 1]) {
      const { claims, nextBefore } = await page(`limit=2${before}`);
      expect(claims).toHaveLength(size);
      seen.push(...claims.map(claim => claim.id));
      expect(nextBefore === null).toBe(size === 1);
      before = `&before=${nextBefore}`;
    }
    expect(seen).toEqual(ids);
    // Exactly full: there is no next page to ask for.
    expect((await page('limit=5')).nextBefore).toBeNull();
  });
});

describe('a command over HTTP', () => {
  it('with an old revision is refused and writes nothing', async () => {
    const s = await setup();
    const id = await s.report();
    await s.send(id, s.handler, { type: 'take' });
    const read = await s.revision(id);
    expect(status(await s.send(id, s.lead, NOTE, read))).toBe(200);
    const before = await s.repository.bundle(id);
    expect(await s.send(id, s.handler, { type: 'set_reserve', reserveCents: 5, note: null }, read)).toMatchObject({ status: 409, body: { error: 'claim_changed' } });
    expect(await s.repository.bundle(id)).toEqual(before);
  });
  it('of two at the same moment, one is written', async () => {
    const s = await setup();
    const id = await s.report(), read = await s.revision(id);
    const answers = await Promise.all([s.send(id, s.handler, { type: 'take' }, read), s.send(id, s.other, { type: 'take' }, read)]);
    expect(answers.map(status).sort()).toEqual([200, 409]);
    expect((await s.repository.bundle(id))!.events.filter(event => event.kind === 'assigned')).toHaveLength(1);
  });
  it('that the store refuses is a 409, not a server error, and says nothing of the inside', async () => {
    const s = await setup();
    const id = await s.report();
    s.repository.apply = async () => { throw new ClaimMoveRefused('triage > accepted'); };
    const answer = await s.send(id, s.lead, NOTE);
    expect(answer).toMatchObject({ status: 409, body: { error: 'claim_move_refused' } });
    expect(answer.body.message).not.toContain('triage');
  });
  it('answers null once the case went to somebody else meanwhile', async () => {
    const s = await setup();
    const id = await s.report();
    await s.send(id, s.handler, { type: 'take' });
    const apply = s.repository.apply.bind(s.repository);
    s.repository.apply = async change => {
      const written = await apply(change);
      return apply({ claimId: id, revision: written.revision, at: s.at(), actor: { type: 'operations', userId: s.lead.user.userId },
        patch: { assigned_to: s.other.user.userId } });
    };
    expect(await s.send(id, s.handler, NOTE)).toEqual({ status: 200, body: { claim: null } });
  });
  it('something missing is a 422 that names it', async () => {
    const s = await setup();
    const id = await s.report();
    const answer = await s.send(id, s.lead, { type: 'start_coverage_review', note: null });
    expect(answer).toMatchObject({ status: 422, body: { error: 'claim_incomplete' } });
    expect(answer.body.message).toContain('category');
  });
  it('the detail, the log and the handlers are what the contract says, with the documents of each side', async () => {
    const s = await setup();
    const id = await s.report();
    await s.send(id, s.handler, { type: 'take' });
    const detail = OpsClaimDetail.parse((await s.call('GET', `/admin/claims/${id}`, s.handler.token)).body);
    expect(detail).toMatchObject({ insuredName: 'Smith & Co', orgId: s.home.orgId, daysSinceAwareness: 5, reportingEndsOn: '2028-02-01', otherPolicies: [],
      policy: { number: 'ARCA-FL-2026-000001', limitCents: 25_000_000 }, documents: [{ uploadedByArca: false, uploadedBy: { email: 'owner@firm.example' } }] });
    const { transitions } = OpsClaimLog.parse((await s.call('GET', `/admin/claims/${id}/log`, s.handler.token)).body);
    expect(transitions.map(move => [move.from, move.to, move.actorType])).toEqual([[null, 'draft', 'insured'], ['draft', 'submitted', 'insured'],
      ['submitted', 'acknowledged', 'system'], ['acknowledged', 'triage', 'system']]);
    expect(OpsHandlerList.parse((await s.call('GET', '/admin/claims/handlers', s.lead.token)).body).handlers.map(person => person.email).sort())
      .toEqual(['handler@arca.example', 'other@arca.example']);
  });
});
