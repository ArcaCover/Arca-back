import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_FNOL, type ClaimState, type FnolSubmission } from '@arca/contracts';
import { CLAIMS_CONFIG } from '../../src/claims/config.js';
import { movePatch, submission } from '../../src/claims/lifecycle.js';
import { ClaimsSweep } from '../../src/claims/sweep.js';
import type { ClaimChange, ClaimRecord } from '../../src/claims/types.js';
import { claimsHarness, issuedPolicy, type Firm, type Person } from '../fixtures/claims.js';

// What time does to a claim (DN-15 §4, §6, §8). The claims are moved through the store and the lifecycle, not the services.
let error: ReturnType<typeof vi.spyOn>;
beforeEach(() => { error = vi.spyOn(console, 'error').mockImplementation(() => undefined); });
afterEach(() => vi.restoreAllMocks());
const logged = () => error.mock.calls.map((call: unknown[]) => call.join(' '));

async function world(options?: Parameters<typeof claimsHarness>[0]) {
  const h = claimsHarness(options), firm = await h.firm();
  const lead = await h.staff('lead@arca.example', 'claims_lead'), handler = await h.staff('handler@arca.example', 'claims_handler');
  const { repository } = h;
  const by = (who: Person | null, type: 'insured' | 'operations' | 'system' = 'operations') =>
    (who ? { type, userId: who.user.userId } : { type: 'system', userId: null }) as ClaimChange['actor'];
  /** Reports an incident of the firm's own costs, which goes straight to triage. */
  async function filed(of: Firm = firm, change: Partial<FnolSubmission> = {}): Promise<ClaimRecord> {
    const claim = await repository.create({ id: randomUUID(), org_id: of.orgId, state: 'draft', config_version: CLAIMS_CONFIG.version, revision: 1,
      firm_revision: 1, created_by: of.owner.user.userId, created_at: h.at(), updated_at: h.at(), report: EMPTY_FNOL, case_seq: null,
      assigned_to: null, on_hold_since: null, closes_on: null, coverage_paused_at: null } as unknown as ClaimRecord);
    const report = { ...EMPTY_FNOL, awarenessDate: '2027-01-10', demand: { exists: false, kind: null, receivedDate: null }, incidentCategory: 'fix_needed',
      shortDescription: 'x', aiSystems: [{ vendor: 'v', tool: 't', version: null }], contact: { name: 'D', email: 'dana@firm.example', phone: '3055550100' },
      ...change } as FnolSubmission;
    return repository.apply({ claimId: claim.id, revision: 1, at: h.at(), actor: by(of.owner, 'insured'),
      ...submission(claim, report, issuedPolicy(of.orgId), 'Smith & Co', h.clock()) });
  }
  const move = (claim: ClaimRecord, path: ClaimState[], change: Partial<ClaimChange> = {}, who = lead) => repository.apply({ claimId: claim.id,
    revision: claim.revision, at: h.at(), actor: by(who), moves: path.map(to => ({ to, by: 'actor', note: 'n' })), ...change,
    patch: movePatch(claim, path, h.clock(), change.patch) });
  const assign = (claim: ClaimRecord, to: Person) => repository.apply({ claimId: claim.id, revision: claim.revision, at: h.at(), actor: by(lead),
    patch: { assigned_to: to.user.userId, human_contact_due_at: null } });
  const request = (dueDate: string) => ({ id: randomUUID(), due_date: dueDate, items: [{ id: randomUUID(), kind: 'answer' as const, prompt: 'What happened?' }] });
  async function decided(claim: ClaimRecord, result: 'accepted' | 'denied') {
    const pending = await move(claim, ['coverage_review', 'decision_pending']), id = randomUUID();
    const proposed = await repository.apply({ claimId: claim.id, revision: pending.revision, at: h.at(), actor: by(lead), propose: { id, result, reason: 'r', message: 'm' } });
    return move(proposed, [result], { review: { proposalId: id, status: 'approved', note: null } });
  }
  const answered = async (claim: ClaimRecord) => {
    const open = (await repository.bundle(claim.id))!.requests.find(item => item.status === 'open')!;
    return repository.apply({ claimId: claim.id, revision: claim.firm_revision, at: h.at(), actor: by(firm.owner, 'insured'), moves: [{ to: 'triage', by: 'actor', note: null }],
      patch: movePatch(claim, ['triage'], h.clock()), endRequest: { id: open.id, status: 'answered', answers: open.items.map(item => ({ itemId: item.id, answer: 'a' })) } });
  };
  const mails = (word: RegExp, to = 'owner@firm.example') => h.mailer.sent.filter(email => email.to === to && word.test(email.subject)).length;
  const bell = async (who: Person, kind: string) => (await repository.notices(who.user.userId, 100)).notices.filter(notice => notice.kind === kind);
  const state = async (claim: ClaimRecord) => (await repository.get(claim.id))!;
  /** Another process, which remembers nothing. */
  const restarted = () => new ClaimsSweep(h.claims.deps, h.claims.outbox, h.claims.documents).run();
  return { h, firm, lead, handler, filed, move, assign, request, decided, answered, mails, bell, state, restarted, run: () => h.claims.sweep.run() };
}
const REMINDER = /reminder/i;

describe('a request the firm does not answer', () => {
  it('is reminded at 09:00 New York on each day, and put on hold the day after the last', async () => {
    const w = await world(), { h } = w;
    const claim = await w.move(await w.assign(await w.filed(), w.handler), ['info_requested'], { openRequest: w.request('2027-01-29') });
    let sent = 0;
    for (const day of ['2027-01-27', '2027-01-29', '2027-02-01']) {
      h.setNow(`${day}T13:59:59.000Z`);
      expect(await w.run()).toMatchObject({ reminded: 0, held: 0 });
      h.setNow(`${day}T14:00:00.000Z`);
      expect(await w.run()).toMatchObject({ reminded: 1, held: 0, failed: 0, sent: 2 });
      sent += 1;
      // The next run, and the first one after a deploy, tell nobody again.
      expect(await w.run()).toMatchObject({ reminded: 0, sent: 0 });
      expect(await w.restarted()).toMatchObject({ sent: 0 });
      expect([w.mails(REMINDER), w.mails(REMINDER, 'dana@firm.example')]).toEqual([sent, sent]);
    }
    expect((await w.bell(w.firm.owner, 'info_reminder')).map(notice => notice.due_date)).toEqual(Array(3).fill('2027-01-29'));

    h.setNow('2027-02-02T04:59:59.000Z');
    expect((await w.run()).held).toBe(0);
    h.setNow('2027-02-02T05:00:00.000Z');
    expect(await w.run()).toMatchObject({ held: 1, reminded: 0, sent: 0 });
    expect(await w.restarted()).toMatchObject({ held: 0, sent: 0 });
    // The firm still sees a request to answer, and its next write does not fail for this.
    expect(await w.state(claim)).toMatchObject({ state: 'info_requested', on_hold_since: '2027-02-02T05:00:00.000Z', revision: claim.revision,
      firm_revision: claim.firm_revision });
    expect(await w.bell(w.handler, 'claim_on_hold')).toHaveLength(1);
    expect(await w.bell(w.lead, 'claim_on_hold')).toEqual([]);
    expect(await w.bell(w.firm.owner, 'claim_on_hold')).toEqual([]);
    expect((await w.answered(await w.state(claim))).on_hold_since).toBeNull();
  });

  it('gets only the latest reminder after a stop, and the hold with it when that day passed too', async () => {
    const w = await world(), { h } = w;
    await w.move(await w.filed(), ['info_requested'], { openRequest: w.request('2027-01-29') });
    // Down since before the first reminder, past the second.
    h.setNow('2027-01-30T15:00:00.000Z');
    expect(await w.run()).toMatchObject({ reminded: 1, held: 0 });
    h.setNow('2027-02-10T15:00:00.000Z');
    expect(await w.run()).toMatchObject({ reminded: 1, held: 1 });
    expect(await w.run()).toMatchObject({ reminded: 0, held: 0, sent: 0 });
    expect(w.mails(REMINDER)).toBe(2);
  });

  it('is not reminded of a day that came before it was asked', async () => {
    const w = await world(), { h } = w;
    await w.move(await w.filed(), ['info_requested'], { openRequest: w.request('2027-01-16') });
    const today = await w.filed();
    await w.move(today, ['info_requested'], { openRequest: w.request('2027-01-17') });
    expect((await w.run()).reminded).toBe(0);
    h.setNow('2027-01-16T14:00:00.000Z');
    expect((await w.run()).reminded).toBe(1);
  });

  it('is left alone once answered', async () => {
    const w = await world(), { h } = w;
    await w.answered(await w.move(await w.assign(await w.filed(), w.handler), ['info_requested'], { openRequest: w.request('2027-01-29') }));
    h.setNow('2027-02-10T15:00:00.000Z');
    expect(await w.run()).toMatchObject({ reminded: 0, held: 0 });
  });

  it('after acceptance is never on hold: the reminders, and one notice to ARCA', async () => {
    const w = await world(), { h } = w;
    const accepted = await w.decided(await w.assign(await w.filed(), w.handler), 'accepted');
    const asked = await w.move(await w.move(accepted, ['response_active']), [], { openRequest: w.request('2027-01-29') });
    h.setNow('2027-01-29T14:00:00.000Z');
    expect(await w.run()).toMatchObject({ reminded: 1, missed: 0 });
    h.setNow('2027-01-30T05:00:00.000Z');
    expect(await w.run()).toMatchObject({ reminded: 0, missed: 1 });
    h.setNow('2027-03-01T15:00:00.000Z');
    expect(await w.run()).toMatchObject({ reminded: 1, held: 0 });
    await w.restarted();
    expect(await w.state(asked)).toMatchObject({ state: 'response_active', on_hold_since: null });
    expect(await w.bell(w.handler, 'target_missed')).toMatchObject([{ clock: 'insured_response', due_date: '2027-01-29' }]);
    expect(await w.bell(w.firm.owner, 'target_missed')).toEqual([]);
    expect(w.mails(REMINDER)).toBe(2);
  });
});

describe('the targets of ARCA', () => {
  it('tell every lead once when nobody took the claim by the end of the next business day', async () => {
    const w = await world(), { h } = w, other = await h.staff('other@arca.example', 'claims_lead');
    await w.filed();
    // Friday the 15th; Monday is a federal holiday.
    h.setNow('2027-01-19T22:00:00.000Z');
    expect((await w.run()).missed).toBe(0);
    h.advance(1);
    expect((await w.run()).missed).toBe(1);
    expect((await w.run()).missed).toBe(0);
    await w.restarted();
    for (const who of [w.lead, other]) expect(await w.bell(who, 'target_missed')).toMatchObject([{ clock: 'human_contact', org_id: null }]);
    expect(await w.bell(w.handler, 'target_missed')).toEqual([]);
    expect(h.mailer.sent).toEqual([]);
  });

  it('are told later to a role nobody held when they were missed', async () => {
    const w = await world(), { h } = w;
    await w.filed();
    await h.repository.revokeOpsRole(w.lead.user.userId, 'claims_lead', { actor: { actor_kind: 'system', actor_user_id: null }, at: h.at() });
    h.setNow('2027-01-20T15:00:00.000Z');
    expect((await w.run()).missed).toBe(0);
    const late = await h.staff('late@arca.example', 'claims_lead');
    expect((await w.run()).missed).toBe(1);
    expect(await w.bell(late, 'target_missed')).toHaveLength(1);
  });

  it('do not run while ARCA waits for the firm, and go on with the days that were left', async () => {
    const w = await world(), { h } = w;
    const asked = await w.move(await w.assign(await w.filed(), w.handler), ['info_requested'], { openRequest: w.request('2027-03-15') });
    h.setNow('2027-02-14T15:00:00.000Z');
    expect((await w.run()).missed).toBe(0);
    const back = await w.answered(asked);
    expect((await w.run()).missed).toBe(0);
    h.setNow(Date.parse(back.coverage_due_at!) + 1);
    expect((await w.run()).missed).toBe(1);
    expect(await w.bell(w.lead, 'target_missed')).toMatchObject([{ clock: 'coverage_position' }]);
  });

  it('do not exist for a circumstance', async () => {
    const w = await world();
    const noted = await w.filed(w.firm, { incidentCategory: 'work_product_harm' });
    expect(noted.state).toBe('circumstance_noted');
    w.h.setNow('2027-06-01T15:00:00.000Z');
    expect(await w.run()).toMatchObject({ missed: 0, closed: 0, reminded: 0, held: 0 });
  });
});

describe('the end of a claim', () => {
  it('comes by itself the day after the last one to ask for a review, and again after a reopening', async () => {
    const w = await world(), { h } = w;
    const denied = await w.decided(await w.assign(await w.filed(), w.handler), 'denied');
    expect(denied.closes_on).toBe('2027-02-15');
    h.setNow('2027-02-15T04:59:59.000Z');
    expect((await w.run()).closed).toBe(0);
    h.setNow('2027-02-15T05:00:00.000Z');
    expect(await w.run()).toMatchObject({ closed: 1, sent: 2 });
    const closed = await w.state(denied);
    expect(closed).toMatchObject({ state: 'closed', closed_at: h.at(), closes_on: null, revision: denied.revision + 1, firm_revision: denied.firm_revision + 1 });
    expect((await h.repository.bundle(denied.id))!.transitions.at(-1)).toMatchObject({ from_state: 'denied', to_state: 'closed', actor_type: 'system', actor_id: null });
    expect(await w.bell(w.firm.owner, 'claim_closed')).toEqual([]);
    expect(await w.run()).toMatchObject({ closed: 0, sent: 0 });

    const again = await h.repository.apply({ claimId: closed.id, revision: closed.revision, at: h.at(), actor: { type: 'operations', userId: w.lead.user.userId },
      moves: [{ to: 'reopened', by: 'actor', note: 'n' }, { to: 'triage', by: 'system', note: null }], patch: movePatch(closed, ['reopened', 'triage'], h.clock()) });
    h.setNow(`${(await w.decided(again, 'denied')).closes_on}T15:00:00.000Z`);
    expect((await w.run()).closed).toBe(1);
    expect(w.mails(/closed/i)).toBe(2);
  });

  it('comes on its day for a resolved claim', async () => {
    const w = await world(), { h } = w;
    const resolved = await w.move(await w.decided(await w.filed(), 'accepted'), ['response_active', 'settlement_agreed', 'payment_pending', 'resolved']);
    h.setNow(`${resolved.closes_on}T04:59:00.000Z`);
    expect((await w.run()).closed).toBe(0);
    h.setNow(`${resolved.closes_on}T05:00:00.000Z`);
    expect((await w.run()).closed).toBe(1);
  });
});

describe('a run', () => {
  it('goes on past a claim that fails, and says which with no more than the name of the error', async () => {
    const w = await world(), { h } = w, second = await h.firm('second');
    const bad = await w.move(await w.filed(), ['info_requested'], { openRequest: w.request('2027-01-29') });
    await w.move(await w.filed(second), ['info_requested'], { openRequest: w.request('2027-01-29') });
    const toFirm = h.claims.deps.messenger.toFirm.bind(h.claims.deps.messenger);
    const broken = vi.spyOn(h.claims.deps.messenger, 'toFirm').mockImplementation(async (claim, ...rest) => {
      if (claim.id === bad.id) throw new RangeError('dana@firm.example said x');
      return toFirm(claim, ...rest);
    });
    h.setNow('2027-01-27T14:00:00.000Z');
    expect(await w.run()).toMatchObject({ reminded: 1, failed: 1 });
    expect(w.mails(REMINDER, 'owner@second.example')).toBe(1);
    expect(logged()).toEqual([`[claims] sweep claim ${bad.id} failed (RangeError)`]);
    // Nothing of it was lost: the next run tells them.
    broken.mockRestore();
    expect(await w.run()).toMatchObject({ reminded: 1, failed: 0 });
    expect(w.mails(REMINDER)).toBe(1);
  });

  it('leaves a claim somebody changed meanwhile to the next one, and calls it no failure', async () => {
    const w = await world(), { h } = w;
    const denied = await w.decided(await w.filed(), 'denied');
    const stale = await h.repository.openClaims();
    await w.assign(denied, w.handler);
    vi.spyOn(h.repository, 'openClaims').mockResolvedValueOnce(stale);
    h.setNow('2027-02-16T15:00:00.000Z');
    expect(await w.run()).toMatchObject({ closed: 0, failed: 0, sent: 0 });
    expect(logged()).toEqual([]);
    expect(await w.run()).toMatchObject({ closed: 1, failed: 0 });
  });

  it('removes the files once the claim and its policy ended longer ago than the retention period, keeps their rows, and none without a period', async () => {
    for (const retentionDays of [90, null]) {
      const w = await world({ retentionDays }), { h } = w;
      const denied = await w.decided(await w.filed(), 'denied');
      await h.attach(denied.id, w.firm.owner);
      h.setNow('2027-02-15T15:00:00.000Z');
      // Closed in this very run: its period only starts.
      expect(await w.run()).toMatchObject({ closed: 1, purged: 0 });
      // Closed long enough ago, but its policy runs to 2027-12-03 and only then its period starts.
      for (const day of ['2027-05-17', '2028-03-02']) {
        h.setNow(`${day}T15:00:00.000Z`);
        expect((await w.run()).purged).toBe(0);
      }
      expect(h.documents.size).toBe(1);
      h.setNow('2028-03-03T15:00:00.000Z');
      expect((await w.run()).purged).toBe(retentionDays ? 1 : 0);
      expect((await w.run()).purged).toBe(0);
      expect(h.documents.size).toBe(retentionDays ? 0 : 1);
      expect((await h.repository.bundle(denied.id))!.documents).toMatchObject([{ name: 'demand.pdf', purged_at: retentionDays ? h.at() : null }]);
    }
  });

  it('removes the files of a report never sent, longer after its last change than the period', async () => {
    const w = await world({ retentionDays: 90 }), { h } = w;
    const created = await h.call('POST', `/orgs/${w.firm.orgId}/claims`, w.firm.owner.token);
    expect(created.status).toBe(201);
    await h.attach(created.body.id, w.firm.owner);
    h.advance(90 * 86_400_000);
    expect((await w.run()).purged).toBe(0);
    h.advance(1);
    expect((await w.run()).purged).toBe(1);
    expect(h.documents.size).toBe(0);
  });

  it('purges at its own time, and still sends the emails when that or the claims fail', async () => {
    const w = await world(), { h } = w;
    const claim = await w.filed();
    const purge = vi.spyOn(h.claims.documents, 'purgeExpired').mockResolvedValueOnce(3).mockRejectedValueOnce(new TypeError('path/of/a/file'));
    expect((await w.run()).purged).toBe(3);
    expect(purge).toHaveBeenCalledWith(h.clock());
    await h.repository.enqueue(claim.id, await h.claims.deps.messenger.toFirm(claim, 'claim_received', 'sent'), h.at());
    vi.spyOn(h.repository, 'openClaims').mockRejectedValueOnce(new RangeError('no'));
    expect(await w.run()).toMatchObject({ purged: 0, failed: 2, sent: 2 });
    expect(logged()).toEqual(['[claims] sweep claims failed (RangeError)', '[claims] sweep purge failed (TypeError)']);
  });
});
