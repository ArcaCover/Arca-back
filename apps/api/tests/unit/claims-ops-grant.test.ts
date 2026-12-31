import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isEntryPoint } from '../../src/claims/command-cli.js';
import { InMemoryClaimsRepository } from '../../src/claims/in-memory.js';
import { OpsGrantError, opsGrant, parseOpsRoleArgs } from '../../src/claims/ops-grant.js';
import { opsRoleCommand } from '../../src/claims/ops-role-cli.js';
import { storageBucketCommand } from '../../src/claims/storage-bucket-cli.js';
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

// The production image has neither tsx nor the scripts, so both commands live in src, where the build compiles them.
describe('the commands of claims', () => {
  afterEach(() => { process.exitCode = undefined; vi.restoreAllMocks(); });

  it('run only as the file given to node: imported here, neither did', () => {
    const cli = new URL('../../src/claims/ops-role-cli.ts', import.meta.url);
    expect(isEntryPoint(cli.href, fileURLToPath(cli))).toBe(true);
    for (const entry of [fileURLToPath(import.meta.url), 'no-such-file.js', undefined, process.argv[1]]) expect(isEntryPoint(cli.href, entry)).toBe(false);
    expect(process.exitCode).toBeUndefined();
  });
  it('say what is wrong with their arguments and exit with 1, before asking for a database', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined), log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    for (const [command, argv, usage] of [[opsRoleCommand, [EMAIL, 'owner'], 'Usage: npm run ops:role'],
      [storageBucketCommand, ['--aply'], 'Usage: npm run storage:bucket']] as const) {
      process.exitCode = undefined;
      await command(argv);
      expect(process.exitCode).toBe(1);
      expect(error.mock.lastCall![0]).toContain(usage);
    }
    expect(log).not.toHaveBeenCalled();
  });
  it('are what the npm scripts call, and what the runbook runs in the container', () => {
    const read = (path: string) => readFileSync(new URL(`../../../../${path}`, import.meta.url), 'utf8');
    const runbook = read('docs/deployment/AWS_DEMO_RUNBOOK.md');
    for (const name of ['ops-role', 'storage-bucket']) {
      expect(read(`apps/api/scripts/${name}.ts`)).toContain(`from '../src/claims/${name}-cli.js'`);
      expect(runbook).toMatch(new RegExp(`exec -T api \\\\\\s+node apps/api/dist/claims/${name}-cli\\.js`));
    }
  });
});
