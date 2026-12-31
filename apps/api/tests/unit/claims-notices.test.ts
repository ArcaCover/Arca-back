import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ClaimNoticeList, EMPTY_FNOL } from '@arca/contracts';
import { ClaimMessenger, joinMessages } from '../../src/claims/messenger.js';
import { CLAIMS_CONFIG } from '../../src/claims/config.js';
import type { ClaimMessages, ClaimRecord } from '../../src/claims/types.js';
import { claimsHarness, NOW, type ClaimsHarness, type Firm, type Person } from '../fixtures/claims.js';

// Who is told of a claim (spec §5, DN-15 §8), and the bell each person reads.
const claimOf = (firm: Firm, contact = 'dana@elsewhere.example', change: Partial<ClaimRecord> = {}) => ({ id: randomUUID(), org_id: firm.orgId,
  state: 'draft', config_version: CLAIMS_CONFIG.version, revision: 1, firm_revision: 1, created_by: firm.owner.user.userId,
  created_at: new Date(NOW).toISOString(), updated_at: new Date(NOW).toISOString(), case_seq: null, assigned_to: null,
  report: { ...EMPTY_FNOL, contact: { name: 'Dana Reyes', email: contact, phone: '+1 305 555 0100' } }, ...change }) as unknown as ClaimRecord;
const addresses = (messages: ClaimMessages) => messages.emails.map(email => email.to_address).sort();
const people = (messages: ClaimMessages) => messages.notices.map(notice => notice.user_id).sort();
const ids = (...who: Array<{ user: { userId: string } }>) => who.map(person => person.user.userId).sort();
const messenger = (h: ClaimsHarness) => h.claims.deps.messenger;

describe('who at the firm is told', () => {
  it('tells the owner and the contact, and the contact in the app only as a member', async () => {
    const h = claimsHarness(), firm = await h.firm();
    const outside = await messenger(h).toFirm(claimOf(firm), 'claim_received', 'sent');
    expect(addresses(outside)).toEqual(['dana@elsewhere.example', 'owner@firm.example']);
    expect(people(outside)).toEqual(ids(firm.owner));
    expect(outside.notices[0]).toMatchObject({ org_id: firm.orgId, kind: 'claim_received' });
    const member = await messenger(h).toFirm(claimOf(firm, 'Member@Firm.example'), 'claim_received', 'sent');
    expect(addresses(member)).toEqual(['member@firm.example', 'owner@firm.example']);
    expect(people(member)).toEqual(ids(firm.owner, firm.member));
  });

  it('tells the admins only once the organization asks for it', async () => {
    const h = claimsHarness(), firm = await h.firm(), claim = claimOf(firm);
    expect(addresses(await messenger(h).toFirm(claim, 'decision_available', 'a'))).not.toContain('admin@firm.example');
    await h.repository.setSettings(firm.orgId, { notify_admins: true });
    const told = await messenger(h).toFirm(claim, 'decision_available', 'a');
    expect(addresses(told)).toEqual(['admin@firm.example', 'dana@elsewhere.example', 'owner@firm.example']);
    expect(people(told)).toEqual(ids(firm.owner, firm.admin));
  });

  it('writes one email to an address with two reasons to get it', async () => {
    const h = claimsHarness(), firm = await h.firm();
    expect(addresses(await messenger(h).toFirm(claimOf(firm, ' OWNER@firm.example '), 'info_requested', 'r1'))).toEqual(['owner@firm.example']);
  });

  it('skips a closed account', async () => {
    const h = claimsHarness(), firm = await h.firm(), getProfile = h.webapp.getProfile.bind(h.webapp);
    // The members of the organization are read just before the owner's account closes.
    h.webapp.getProfile = async id => { const found = await getProfile(id);
      return found && id === firm.owner.user.userId ? { ...found, deleted_at: new Date(NOW).toISOString() } : found; };
    const told = await messenger(h).toFirm(claimOf(firm), 'claim_received', 'sent');
    expect(addresses(told)).toEqual(['dana@elsewhere.example']);
    expect(told.notices).toEqual([]);
  });

  it('says that a claim is resolved or closed by email only', async () => {
    const h = claimsHarness(), firm = await h.firm();
    for (const kind of ['claim_resolved', 'claim_closed'] as const) {
      const told = await messenger(h).toFirm(claimOf(firm), kind, 'x');
      expect(told.notices).toEqual([]);
      expect(told.emails).toHaveLength(2);
    }
  });
});

describe('who at ARCA is told', () => {
  it('tells the handler who has the claim, in the app and with no organization', async () => {
    const h = claimsHarness(), firm = await h.firm();
    const handler = await h.staff('handler@arca.example', 'claims_handler');
    await h.staff('lead@arca.example', 'claims_lead');
    const told = await messenger(h).toAssignee(claimOf(firm, undefined, { assigned_to: handler.user.userId }), 'info_provided', 'r1');
    expect(people(told)).toEqual(ids(handler));
    expect(told.notices[0]!.org_id).toBeNull();
    expect(told.emails).toEqual([]);
  });

  it('tells the leads when nobody has it, or whoever has it lost the role', async () => {
    const h = claimsHarness(), firm = await h.firm();
    const handler = await h.staff('handler@arca.example', 'claims_handler', 'underwriter');
    const lead = await h.staff('lead@arca.example', 'claims_lead'), other = await h.staff('other@arca.example', 'claims_lead');
    expect(people(await messenger(h).toAssignee(claimOf(firm), 'info_provided', 'r1'))).toEqual(ids(lead, other));
    const held = claimOf(firm, undefined, { assigned_to: handler.user.userId });
    await h.repository.revokeOpsRole(handler.user.userId, 'claims_handler', { actor: { actor_kind: 'system', actor_user_id: null }, at: h.at() });
    expect(people(await messenger(h).toAssignee(held, 'info_provided', 'r1'))).toEqual(ids(lead, other));
    // A lead who works the case needs no other role.
    expect(people(await messenger(h).toAssignee({ ...held, assigned_to: lead.user.userId }, 'info_provided', 'r1'))).toEqual(ids(lead));
  });
});

/** A numbered claim, without the services: the store only needs its report and its policy. */
async function filed(h: ClaimsHarness, firm: Firm): Promise<ClaimRecord> {
  const claim = await h.repository.create(claimOf(firm));
  return h.repository.apply({ claimId: claim.id, revision: 1, at: h.at(), actor: { type: 'insured', userId: firm.owner.user.userId },
    moves: [{ to: 'submitted', by: 'actor', note: null }],
    patch: { report: claim.report, policy_id: randomUUID(), policy_number: 'ARCA-FL-2026-000001', insured_name: 'Smith & Co' } });
}

describe('the bell', () => {
  it('shows a person their own notices, newest first, as the contract says', async () => {
    const h = claimsHarness(), firm = await h.firm(), claim = await filed(h, firm);
    const lead = await h.staff('lead@arca.example', 'claims_lead');
    await h.repository.enqueue(claim.id, joinMessages(await messenger(h).toFirm(claim, 'claim_received', 'sent'),
      await messenger(h).toRole('claims_lead', claim, 'target_missed', 'human_contact', { clock: 'human_contact' })), h.at());
    h.advance(60_000);
    await h.repository.enqueue(claim.id, await messenger(h).toFirm(claim, 'info_requested', 'r1', { dueDate: '2027-01-29' }), h.at());

    const mine = await h.call('GET', '/notifications', firm.owner.token);
    expect(mine.status).toBe(200);
    expect(ClaimNoticeList.parse(mine.body)).toEqual(mine.body);
    expect(mine.body).toMatchObject({ unread: 2, notices: [
      { kind: 'info_requested', orgId: firm.orgId, claimId: claim.id, caseNumber: 'ARCA-CLM-2027-000001', dueDate: '2027-01-29', clock: null, read: false },
      { kind: 'claim_received', dueDate: null }] });
    const theirs = await h.call('GET', '/notifications', lead.token);
    expect(ClaimNoticeList.parse(theirs.body)).toMatchObject({ unread: 1, notices: [{ kind: 'target_missed', clock: 'human_contact', orgId: null }] });
    expect((await h.call('GET', '/notifications', firm.viewer.token)).body).toEqual({ notices: [], unread: 0 });
    expect((await h.call('GET', '/notifications')).status).toBe(401);
  });

  it('marks as read only what is the person\'s own', async () => {
    const h = claimsHarness(), firm = await h.firm(), claim = await filed(h, firm);
    const lead = await h.staff('lead@arca.example', 'claims_lead');
    await h.repository.enqueue(claim.id, joinMessages(await messenger(h).toFirm(claim, 'claim_received', 'sent'),
      await messenger(h).toRole('claims_lead', claim, 'claim_queued', 'sent')), h.at());
    const [notice] = (await h.call('GET', '/notifications', firm.owner.token)).body.notices;
    expect((await h.call('POST', '/notifications/read', lead.token, { ids: [notice.id] })).status).toBe(204);
    expect((await h.call('GET', '/notifications', firm.owner.token)).body.unread).toBe(1);
    expect((await h.call('POST', '/notifications/read', firm.owner.token, { ids: [notice.id] })).status).toBe(204);
    expect((await h.call('GET', '/notifications', firm.owner.token)).body).toMatchObject({ unread: 0, notices: [{ read: true }] });
    expect((await h.call('GET', '/notifications', lead.token)).body.unread).toBe(1);
  });

  it('marks everything up to a moment and nothing after it, however the moment is written', async () => {
    const h = claimsHarness(), firm = await h.firm(), claim = await filed(h, firm);
    await h.repository.enqueue(claim.id, await messenger(h).toFirm(claim, 'claim_received', 'sent'), h.at());
    // Half a second later: '15:00:00.500Z' sorts before '15:00:00Z' as text.
    h.advance(500);
    await h.repository.enqueue(claim.id, await messenger(h).toFirm(claim, 'info_requested', 'r1'), h.at());
    expect((await h.call('POST', '/notifications/read', firm.owner.token, { upTo: '2027-01-15T15:00:00Z' })).status).toBe(204);
    expect((await h.call('GET', '/notifications', firm.owner.token)).body).toMatchObject({ unread: 1,
      notices: [{ kind: 'info_requested', read: false }, { kind: 'claim_received', read: true }] });
  });

  it('forgets a firm for who left it, and ARCA for who lost the role, though an old notice can still be marked', async () => {
    const h = claimsHarness(), firm = await h.firm(), claim = await filed(h, firm);
    const handler = await h.staff('handler@arca.example', 'claims_handler');
    await h.repository.setSettings(firm.orgId, { notify_admins: true });
    await h.repository.enqueue(claim.id, joinMessages(await messenger(h).toFirm(claim, 'claim_received', 'sent'),
      await messenger(h).toRole('claims_handler', claim, 'claim_queued', 'sent')), h.at());
    const bell = async (who: Person) => (await h.call('GET', '/notifications', who.token)).body as ClaimNoticeList;
    const { notices: [told] } = await bell(firm.admin);
    expect([(await bell(firm.admin)).unread, (await bell(handler)).unread]).toEqual([1, 1]);
    expect((await h.call('DELETE', `/orgs/${firm.orgId}/members/${firm.admin.user.userId}`, firm.owner.token)).status).toBe(204);
    await h.repository.revokeOpsRole(handler.user.userId, 'claims_handler', { actor: { actor_kind: 'system', actor_user_id: null }, at: h.at() });
    for (const who of [firm.admin, handler]) expect(await bell(who)).toEqual({ unread: 0, notices: [] });
    expect((await h.call('POST', '/notifications/read', firm.admin.token, { ids: [told!.id] })).status).toBe(204);
    expect((await bell(firm.owner)).unread).toBe(1);
    await h.webapp.markOrganizationDeleted(firm.orgId, h.at());
    expect(await bell(firm.owner)).toEqual({ unread: 0, notices: [] });
  });

  it('counts the unread it does not list', async () => {
    const h = claimsHarness(), firm = await h.firm(), claim = await filed(h, firm);
    for (let day = 0; day < 60; day += 1) await h.repository.enqueue(claim.id, await messenger(h).toFirm(claim, 'info_reminder', `r:${day}`), h.at());
    const { body } = await h.call('GET', '/notifications', firm.owner.token);
    expect(body.unread).toBe(60);
    expect(body.notices.length).toBeLessThan(60);
  });
});

it('is built from the store\'s settings and role holders alone', async () => {
  const h = claimsHarness(), firm = await h.firm();
  const alone = new ClaimMessenger({ claims: { settings: async () => ({ notify_admins: false }), opsHolders: async () => [] }, members: h.webapp, profiles: h.webapp });
  expect((await alone.toRole('claims_lead', claimOf(firm), 'claim_queued', 'sent')).notices).toEqual([]);
});
