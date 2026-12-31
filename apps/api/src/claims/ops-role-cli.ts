import { createStorageClient } from '../repositories/supabase.js';
import { SupabaseWebappRepository } from '../webapp/supabase.js';
import { isEntryPoint, runCommand, supabaseTarget } from './command-cli.js';
import { OpsGrantError, opsGrant, parseOpsRoleArgs } from './ops-grant.js';
import { SupabaseClaimsRepository } from './supabase.js';

// npm run ops:role -- <email> <claims_handler|claims_lead|underwriter> [--revoke] [--dry-run]   (DN-15 §5)
//
// Grants or revokes one claims role over the Supabase project named by SUPABASE_URL and SUPABASE_SECRET_KEY (or the legacy
// SUPABASE_SERVICE_ROLE_KEY), read from the environment or from .env.local, as `npm run admin:grant` does. The person must have signed
// in once. Against production only with the founder's approval and from the host (SSM), never by copying the production key to a laptop:
// there it is `node apps/api/dist/claims/ops-role-cli.js` inside the API's container (docs/deployment/AWS_DEMO_RUNBOOK.md §10). Try it
// first with --dry-run: the target host is printed, never the key.
export const opsRoleCommand = (argv: readonly string[] = process.argv.slice(2)) => runCommand('ops:role', OpsGrantError, async () => {
  const args = parseOpsRoleArgs(argv);
  const target = supabaseTarget();
  if (!target) throw new OpsGrantError('Set SUPABASE_URL and SUPABASE_SECRET_KEY (or SUPABASE_SERVICE_ROLE_KEY)');
  console.log(`Supabase: ${new URL(target.url).host}${args.dryRun ? ' (dry run: nothing is written)' : ''}`);
  const client = createStorageClient(target.url, target.key);
  const outcome = await opsGrant({ profiles: new SupabaseWebappRepository(client), claims: new SupabaseClaimsRepository(client) }, args);
  const said = { granted: 'now has', revoked: 'no longer has', unchanged: outcome.action === 'grant' ? 'already had' : 'did not have',
    would_grant: 'would get', would_revoke: 'would lose' }[outcome.result];
  console.log(`${outcome.email} (${outcome.userId}) ${said} the role ${outcome.role}.`);
});

if (isEntryPoint(import.meta.url)) await opsRoleCommand();
