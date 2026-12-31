import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { InMemoryClaimsRepository } from '../../src/claims/in-memory.js';
import { OpsGrantError, opsGrant, parseOpsRoleArgs } from '../../src/claims/ops-grant.js';
import { InMemoryWebappRepository } from '../../src/webapp/in-memory.js';
import { DEFAULT_PLANS } from '../../src/webapp/plans.js';

// `npm run ops:role -- <email> <role> [--revoke] [--dry-run]` (DN-15 §5), on the in-memory stores.
const NOW = Date.parse('2027-01-15T15:00:00.000Z');
const AT = new Date(NOW).toISOString();
const EMAIL = 'handler@arca.example';

async function setup() {
  const profiles = new InMemoryWebappRepository(DEFAULT_PLANS);
  const claims = new InMemoryClaimsRepository(profiles);
  const userId = randomUUID();
  await profiles.upsertProfile({ user_id: userId, email: EMAIL, full_name: null, last_org_id: null, created_at: AT });
  const audited = async () => (await profiles.listAllAudit({ limit: 50 })).reverse().map(({ action, actor_kind, actor_user_id, org_id, target, data,
    created_at }) => ({ action, actor_kind, actor_user_id, org_id, target, data, created_at }));
  return { profiles, claims, stores: { profiles, claims }, userId, audited, now: () => NOW };
}

describe('ops:role', () => {
  it('grants one role by email, in any case, auditing it as ARCA with no user and no organization', async () => {
    const { claims, stores, userId, audited, now } = await setup();
    expect(await opsGrant(stores, { email: '  Handler@ARCA.example ', role: 'claims_handler', now })).toEqual({ action: 'grant', email: EMAIL,
      role: 'claims_handler', userId, result: 'granted' });
    expect(await claims.opsRoles(userId)).toEqual(['claims_handler']);
    const granted = { action: 'ops_role.granted', actor_kind: 'platform', actor_user_id: null, org_id: null, target: userId,
      data: { role: 'claims_handler' }, created_at: AT };
    expect(await audited()).toEqual([granted]);
    // Again: nothing changes and nothing more is audited. Another role is added to the first.
    expect(await opsGrant(stores, { email: EMAIL, role: 'claims_handler', now })).toMatchObject({ result: 'unchanged' });
    expect(await audited()).toEqual([granted]);
    expect(await opsGrant(stores, { email: EMAIL, role: 'claims_lead', now })).toMatchObject({ result: 'granted' });
    expect(await claims.opsRoles(userId)).toEqual(['claims_handler', 'claims_lead']);
  });

  it('revokes only the role it names, and says so when there was nothing to revoke', async () => {
    const { claims, stores, userId, audited, now } = await setup();
    await opsGrant(stores, { email: EMAIL, role: 'claims_handler', now });
    await opsGrant(stores, { email: EMAIL, role: 'claims_lead', now });
    expect(await opsGrant(stores, { email: EMAIL, role: 'underwriter', revoke: true, now })).toMatchObject({ action: 'revoke', result: 'unchanged' });
    expect(await opsGrant(stores, { email: EMAIL, role: 'claims_lead', revoke: true, now })).toEqual({ action: 'revoke', email: EMAIL,
      role: 'claims_lead', userId, result: 'revoked' });
    expect(await claims.opsRoles(userId)).toEqual(['claims_handler']);
    expect((await audited()).map(row => [row.action, row.data.role])).toEqual([['ops_role.granted', 'claims_handler'],
      ['ops_role.granted', 'claims_lead'], ['ops_role.revoked', 'claims_lead']]);
  });

  it('with --dry-run says what it would do and writes nothing', async () => {
    const { claims, stores, userId, audited, now } = await setup();
    expect(await opsGrant(stores, { email: EMAIL, role: 'underwriter', dryRun: true, now })).toMatchObject({ result: 'would_grant', userId });
    expect(await claims.opsRoles(userId)).toEqual([]);
    await opsGrant(stores, { email: EMAIL, role: 'underwriter', now });
    expect(await opsGrant(stores, { email: EMAIL, role: 'underwriter', revoke: true, dryRun: true, now })).toMatchObject({ result: 'would_revoke' });
    expect(await opsGrant(stores, { email: EMAIL, role: 'underwriter', dryRun: true, now })).toMatchObject({ result: 'unchanged' });
    expect(await claims.opsRoles(userId)).toEqual(['underwriter']);
    expect(await audited()).toHaveLength(1);
  });

  it('refuses an email nobody has signed in with, and that of a closed account', async () => {
    const { profiles, claims, stores, userId, audited, now } = await setup();
    await expect(opsGrant(stores, { email: 'nobody@arca.example', role: 'claims_lead', now })).rejects.toThrow('sign in to the webapp once');
    await expect(opsGrant(stores, { email: 'not-an-email', role: 'claims_lead', now })).rejects.toThrow('valid email');
    await profiles.deleteAccount(userId, AT);
    await expect(opsGrant(stores, { email: EMAIL, role: 'claims_lead', now })).rejects.toThrow(OpsGrantError);
    expect(await claims.opsHolders('claims_lead')).toEqual([]);
    expect(await audited()).toEqual([]);
  });

  it('reads one email, one known role and the two flags from the command line, and nothing else', () => {
    expect(parseOpsRoleArgs([EMAIL, 'claims_lead'])).toEqual({ email: EMAIL, role: 'claims_lead', revoke: false, dryRun: false });
    expect(parseOpsRoleArgs(['--dry-run', EMAIL, '--revoke', 'underwriter'])).toEqual({
      email: EMAIL, role: 'underwriter', revoke: true, dryRun: true });
    for (const argv of [[], [EMAIL], ['claims_lead'], ['claims_lead', EMAIL], [EMAIL, 'owner'], [EMAIL, 'Claims_Lead'],
      [EMAIL, 'claims_lead', 'underwriter'], [EMAIL, 'claims_lead', '--force'], [EMAIL, '--revoke']]) {
      expect(() => parseOpsRoleArgs(argv), argv.join(' ')).toThrow('Usage: npm run ops:role');
    }
  });
});
