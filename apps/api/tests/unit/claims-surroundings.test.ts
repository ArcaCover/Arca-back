import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_FNOL, type OpsRole } from '@arca/contracts';
import { CLAIMS_CONFIG } from '../../src/claims/config.js';
import { movePatch, policyForReport, submission } from '../../src/claims/lifecycle.js';
import type { ClaimRecord } from '../../src/claims/types.js';
import { AuthAdminUnavailable, InMemoryAuthAdmin } from '../../src/webapp/auth-admin.js';
import { MockAppAuth } from '../../src/webapp/auth.js';
import type { MockBillingProvider } from '../../src/webapp/billing.js';
import { webappRoutes } from '../../src/webapp/routes.js';
import { composeWebapp } from '../../src/webapp/services.js';
import { claimsHarness, fullReport, type ClaimsHarness, type Firm, type Person } from '../fixtures/claims.js';

// What an insurance claim changes around it (DN-15 §4, §5): the deletion of its organization, who belongs to it, /me, and the account of who
// works it at ARCA.

afterEach(() => { vi.restoreAllMocks(); });

const OPEN = { status: 409, body: { error: 'conflict', message: expect.stringContaining('open insurance claim') } };

/** A draft of the firm, straight in the store: what is under test here is what surrounds a claim, not how it is reported. */
async function draft(h: ClaimsHarness, firm: Firm): Promise<ClaimRecord> {
  const at = h.at();
  return h.repository.create({ id: randomUUID(), org_id: firm.orgId, state: 'draft', config_version: CLAIMS_CONFIG.version, revision: 1,
    firm_revision: 1, created_by: firm.owner.user.userId, created_at: at, updated_at: at, report: EMPTY_FNOL, case_seq: null, case_number: null,
    reported_at: null, policy_id: null, policy_number: null, policy_effective_from: null, policy_effective_to: null, policy_limit_cents: null,
    insured_name: null, days_since_awareness: null, late_notice: false, out_of_period: false, reporting_ends_on: null, converted_at: null,
    urgent: false, on_hold_since: null, assigned_to: null, confirmed_category: null,
    narrative: { incidentDescription: '', aiOutputDescription: '', aiHowUsed: '', harmDescription: '', affectedMatterRef: '' },
    coverage: { inForce: null, withinPeriod: null, withinRetro: null, triggered: [], reservationOfRights: false }, reserve_cents: null,
    investigation: { causation: { system: '', input: '', output: '', howUsed: '', reviewProcess: '', linkToHarm: '' }, forensicVendor: null },
    response: { arcaControlsDefense: false, counselAssigned: null, approvedCosts: [] }, settlement: null, payable: null, outcome: null,
    loss_lessons: null, resolved_at: null, closed_at: null, closes_on: null, review_reason: null, review_requested_at: null,
    human_contact_due_at: null, coverage_due_at: null, coverage_paused_at: null, last_update_at: at });
}
/** The least a firm can have open: a circumstance, with nobody claiming anything yet. */
async function circumstance(h: ClaimsHarness, firm: Firm): Promise<ClaimRecord> {
  const claim = await draft(h, firm);
  const policy = policyForReport(h.policies.filter(row => row.org_id === firm.orgId), '2027-01-15')!;
  return h.repository.apply({ claimId: claim.id, revision: claim.firm_revision, at: h.at(), actor: { type: 'insured', userId: firm.owner.user.userId },
    ...submission(claim, fullReport({ incidentCategory: 'work_product_harm', demand: { exists: false, kind: null, receivedDate: null } }), policy,
      'Smith & Co', h.clock()) });
}
const withdraw = (h: ClaimsHarness, firm: Firm, claim: ClaimRecord) => h.repository.apply({ claimId: claim.id, revision: claim.firm_revision,
  at: h.at(), actor: { type: 'insured', userId: firm.owner.user.userId }, moves: [{ to: 'withdrawn', by: 'actor', note: null }],
  patch: movePatch(claim, ['withdrawn'], h.clock()) });

async function platformAdmin(h: ClaimsHarness): Promise<Person> {
  const who = await h.person('admin@arca.example');
  await h.webapp.grantPlatformAdmin(who.user.userId, null);
  return who;
}
const askDeletion = (h: ClaimsHarness, firm: Firm, by = firm.owner) =>
  h.call('POST', `/orgs/${firm.orgId}/deletion-request`, by.token, { reason: 'Closing the firm' });
const review = (h: ClaimsHarness, by: Person, id: string, decision: 'approve' | 'reject') =>
  h.call('POST', `/admin/deletion-requests/${id}/${decision}`, by.token, {});
const auditOf = async (h: ClaimsHarness, orgId: string) => (await h.webapp.listAudit(orgId, { limit: 50 })).map(row => row.action);

describe('deleting an organization with claims', () => {
  it('is not even asked for while a claim is open, a circumstance included, and is once it is withdrawn', async () => {
    const h = claimsHarness();
    const firm = await h.firm();
    const claim = await circumstance(h, firm);
    expect(claim.state).toBe('circumstance_noted');
    expect(await askDeletion(h, firm)).toEqual(OPEN);
    expect(await h.webapp.listDeletionRequests()).toEqual([]);
    expect(await auditOf(h, firm.orgId)).toEqual([]);

    await withdraw(h, firm, claim);
    expect((await askDeletion(h, firm)).status).toBe(201);
  });

  it('is free with a draft, and with the open claim of another organization', async () => {
    const h = claimsHarness();
    const [firm, other] = [await h.firm(), await h.firm('other')];
    await draft(h, firm);
    await circumstance(h, other);
    const asked = await askDeletion(h, firm);
    expect(asked.status).toBe(201);
    expect(await review(h, await platformAdmin(h), asked.body.id, 'approve')).toMatchObject({ status: 200, body: { status: 'approved' } });
    expect(await h.webapp.getOrganization(firm.orgId)).toMatchObject({ deleted_at: h.at() });
    expect(await h.webapp.getOrganization(other.orgId)).toMatchObject({ deleted_at: null });
  });

  it('says nothing of the claim to who could not ask for the deletion anyway', async () => {
    const h = claimsHarness();
    const firm = await h.firm();
    await circumstance(h, firm);
    for (const role of ['admin', 'member', 'viewer'] as const) expect((await askDeletion(h, firm, firm[role])).status, role).toBe(403);
    expect((await askDeletion(h, firm, await h.person('stranger@else.example'))).status).toBe(404);
  });

  it('is not approved when a claim was opened after it was asked for; it stays pending, and can still be rejected', async () => {
    const h = claimsHarness();
    const firm = await h.firm();
    const admin = await platformAdmin(h);
    const { body: { id } } = await askDeletion(h, firm);
    await circumstance(h, firm);
    expect(await review(h, admin, id, 'approve')).toEqual(OPEN);
    expect(await h.webapp.getOrganization(firm.orgId)).toMatchObject({ deleted_at: null });
    expect(await h.webapp.getDeletionRequest(id)).toMatchObject({ status: 'pending', reviewed_by: null });
    expect(await auditOf(h, firm.orgId)).toEqual(['org.deletion_requested']);
    expect((h.services.deps.billing as MockBillingProvider).canceled).toEqual([]);

    expect(await review(h, admin, id, 'reject')).toMatchObject({ status: 200, body: { status: 'rejected' } });
    // Reviewed already: that is the answer, open claim or not.
    expect((await review(h, admin, id, 'approve')).body.message).toContain('already reviewed');
  });

  it('is refused with the error, never let through, while the store of claims does not answer', async () => {
    const h = claimsHarness();
    const firm = await h.firm();
    const admin = await platformAdmin(h);
    const { id } = await h.services.organizations.requestDeletion(firm.owner.user, firm.orgId, 'Closing the firm');
    const other = await h.firm('other');
    vi.spyOn(h.repository, 'hasOpenClaim').mockRejectedValue(new Error('claims store down'));
    await expect(h.services.organizations.requestDeletion(other.owner.user, other.orgId, 'Closing the firm')).rejects.toThrow('claims store down');
    expect(await h.webapp.getPendingDeletionRequest(other.orgId)).toBeNull();
    await expect(h.services.admin.reviewDeletion(admin.user, id, 'approve')).rejects.toThrow('claims store down');
    expect(await h.webapp.getOrganization(firm.orgId)).toMatchObject({ deleted_at: null });
    // Rejecting deletes nothing, so it does not ask.
    expect(await h.services.admin.reviewDeletion(admin.user, id, 'reject')).toMatchObject({ status: 'rejected' });
  });

  it('is as it always was with claims off', async () => {
    const h = claimsHarness();
    const firm = await h.firm();
    await circumstance(h, firm);
    const off = composeWebapp({ ...h.services.deps, claims: undefined });
    const { id } = await off.organizations.requestDeletion(firm.owner.user, firm.orgId, 'Closing the firm');
    expect(await off.admin.reviewDeletion((await platformAdmin(h)).user, id, 'approve')).toMatchObject({ status: 'approved' });
  });
});

describe('the people of a firm that pays for nothing any more', () => {
  it('are listed, demoted, removed and uninvited, so whoever left reads no claim; inviting is still paid', async () => {
    const h = claimsHarness();
    const firm = await h.firm();
    const { id } = await circumstance(h, firm);
    const org = `/orgs/${firm.orgId}`;
    const invitationId = randomUUID();
    await h.webapp.createInvitation({ id: invitationId, org_id: firm.orgId, email: 'late@firm.example', role: 'admin', token_hash: 'a'.repeat(64),
      invited_by: firm.owner.user.userId, expires_at: '2027-01-20T15:00:00.000Z', accepted_at: null, revoked_at: null, created_at: h.at() });
    expect(await h.call('POST', `${org}/invitations`, firm.owner.token, { email: 'new@firm.example', role: 'member' }))
      .toMatchObject({ status: 402, body: { error: 'payment_required' } });
    expect((await h.call('GET', `${org}/claims/${id}`, firm.admin.token)).body).toMatchObject({ access: 'full' });

    const listed = await h.call('GET', `${org}/members`, firm.owner.token);
    expect(listed).toMatchObject({ status: 200, body: { invitations: [{ id: invitationId }] } });
    expect(listed.body.members).toHaveLength(4);
    const admin = `${org}/members/${firm.admin.user.userId}`;
    expect(await h.call('PATCH', admin, firm.owner.token, { role: 'viewer' })).toMatchObject({ status: 200, body: { role: 'viewer' } });
    expect((await h.call('GET', `${org}/claims/${id}`, firm.admin.token)).body).toMatchObject({ access: 'status' });
    expect((await h.call('DELETE', admin, firm.owner.token)).status).toBe(204);
    expect((await h.call('GET', `${org}/claims/${id}`, firm.admin.token)).status).toBe(404);
    expect((await h.call('DELETE', `${org}/invitations/${invitationId}`, firm.owner.token)).status).toBe(204);
    expect((await h.call('GET', `${org}/members`, firm.owner.token)).body.invitations).toEqual([]);
  });
});

describe('/me while the store of claims does not answer', () => {
  it('still answers, without the roles, and logs only the name of the error', async () => {
    const h = claimsHarness();
    const lead = await h.staff('lead@arca.example', 'claims_lead');
    const { owner, orgId } = await h.firm();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(h.repository, 'opsRoles').mockRejectedValue(new Error('no table arca_ops_roles for lead@arca.example'));
    const firm = await h.call('GET', '/me', owner.token);
    expect(firm).toMatchObject({ status: 200, body: { organizations: [{ id: orgId }], claimsEnabled: true } });
    const staff = await h.call('GET', '/me', lead.token);
    expect(staff).toMatchObject({ status: 200, body: { claimsEnabled: true } });
    expect(staff.body).not.toHaveProperty('opsRoles');
    expect(logged.mock.calls.flat().join(' ')).toBe(`[claims] ops roles of ${owner.user.userId} unavailable (Error) `
      + `[claims] ops roles of ${lead.user.userId} unavailable (Error)`);
  });
});

/** The harness with an Auth admin, which closing an account needs, and its routes. */
function accountsScene() {
  const h = claimsHarness();
  const authAdmin = new InMemoryAuthAdmin();
  const deleteUser = vi.spyOn(authAdmin, 'deleteUser');
  const services = composeWebapp({ ...h.services.deps, authAdmin });
  const app = webappRoutes({ services, auth: new MockAppAuth(h.services.deps.sessionSecret) });
  const close = async (who: Person) => {
    const response = await app.request('/me', { method: 'DELETE', headers: { Authorization: `Bearer ${who.token}` } });
    return { status: response.status, body: response.status === 204 ? null : await response.json() as unknown };
  };
  const revocations = async () => (await h.webapp.listAllAudit({ limit: 50 })).filter(row => row.action === 'ops_role.revoked').reverse()
    .map(({ actor_kind, actor_user_id, org_id, target, data }) => ({ actor_kind, actor_user_id, org_id, target, data }));
  const revoked = ({ user: { userId } }: Person, role: OpsRole) => ({ actor_kind: 'member', actor_user_id: userId, org_id: null, target: userId,
    data: { role } });
  return { ...h, deleteUser, close, revocations, revoked };
}
const NOT_FINISHED = { status: 503, body: { error: 'auth_unavailable', message: expect.stringContaining('Your account was closed') } };

describe('closing the account of someone with an ops role', () => {
  it('takes every role of theirs, audited as their own act, and nobody else\'s', async () => {
    const h = accountsScene();
    const who = await h.staff('handler@arca.example', 'claims_handler', 'claims_lead');
    const other = await h.staff('lead@arca.example', 'claims_lead');
    expect(await h.close(who)).toEqual({ status: 204, body: null });
    expect(await h.repository.opsRoles(who.user.userId)).toEqual([]);
    expect(await h.repository.opsHolders('claims_lead')).toEqual([other.user.userId]);
    expect(await h.revocations()).toEqual([h.revoked(who, 'claims_handler'), h.revoked(who, 'claims_lead')]);
    // Asked again, nothing is left to take or to audit.
    expect((await h.close(who)).status).toBe(204);
    expect(await h.revocations()).toHaveLength(2);
  });

  it('keeps the roles of who cannot close their account yet', async () => {
    const h = accountsScene();
    const { owner } = await h.firm();
    await h.repository.grantOpsRole(owner.user.userId, 'claims_lead', null, { actor: { actor_kind: 'system', actor_user_id: null }, at: h.at() });
    expect((await h.close(owner)).status).toBe(409);
    expect(await h.repository.opsRoles(owner.user.userId)).toEqual(['claims_lead']);
    expect(h.deleteUser).not.toHaveBeenCalled();
  });

  it('closes the rest when a role cannot be taken, says it is not finished, and the same token finishes it', async () => {
    const h = accountsScene();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const who = await h.staff('handler@arca.example', 'claims_handler', 'claims_lead');
    const revoke = h.repository.revokeOpsRole.bind(h.repository);
    const failing = vi.spyOn(h.repository, 'revokeOpsRole').mockImplementation(async (userId, role, audit) => {
      if (role === 'claims_lead') throw new Error('claims store down for handler@arca.example');
      return revoke(userId, role, audit);
    });
    expect(await h.close(who)).toEqual(NOT_FINISHED);
    expect(await h.webapp.getProfile(who.user.userId)).toMatchObject({ email: null, deleted_at: expect.any(String) });
    expect(h.deleteUser).toHaveBeenCalledWith(who.user.userId);
    expect(await h.repository.opsRoles(who.user.userId)).toEqual(['claims_lead']);
    expect(logged.mock.calls.flat().join(' ')).toContain(who.user.userId);
    expect(logged.mock.calls.flat().join(' ')).not.toContain('handler@arca.example');

    failing.mockRestore();
    expect(await h.close(who)).toEqual({ status: 204, body: null });
    expect(await h.repository.opsRoles(who.user.userId)).toEqual([]);
    expect(await h.revocations()).toEqual([h.revoked(who, 'claims_handler'), h.revoked(who, 'claims_lead')]);
  });

  it('takes the roles even when the Auth user cannot be deleted', async () => {
    const h = accountsScene();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const who = await h.staff('handler@arca.example', 'claims_handler');
    h.deleteUser.mockRejectedValue(new AuthAdminUnavailable('delete the user'));
    expect(await h.close(who)).toEqual(NOT_FINISHED);
    expect(await h.repository.opsRoles(who.user.userId)).toEqual([]);
  });
});
