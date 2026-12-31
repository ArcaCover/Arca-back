import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';
import { OpsGrantError, opsGrant, parseOpsRoleArgs } from '../src/claims/ops-grant.js';
import { SupabaseClaimsRepository } from '../src/claims/supabase.js';
import { createStorageClient } from '../src/repositories/supabase.js';
import { SupabaseWebappRepository } from '../src/webapp/supabase.js';

// npm run ops:role -- <email> <claims_handler|claims_lead|underwriter> [--revoke] [--dry-run]   (DN-15 §5)
//
// Grants or revokes one claims role over the Supabase project named by SUPABASE_URL and SUPABASE_SECRET_KEY (or the legacy
// SUPABASE_SERVICE_ROLE_KEY), read from the environment or from .env.local, as `npm run admin:grant` does. The person must have signed
// in once. Against production only with the founder's approval and from the host (SSM), never by copying the production key to a
// laptop. Try it first with --dry-run: the target host is printed, never the key.
const envPath = fileURLToPath(new URL('../../../.env.local', import.meta.url));
if (existsSync(envPath)) loadEnvFile(envPath);

async function main() {
  const args = parseOpsRoleArgs(process.argv.slice(2));
  const url = process.env.SUPABASE_URL?.trim();
  const key = process.env.SUPABASE_SECRET_KEY?.trim() || process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !key) throw new OpsGrantError('Set SUPABASE_URL and SUPABASE_SECRET_KEY (or SUPABASE_SERVICE_ROLE_KEY)');
  console.log(`Supabase: ${new URL(url).host}${args.dryRun ? ' (dry run: nothing is written)' : ''}`);
  const client = createStorageClient(url, key);
  const outcome = await opsGrant({ profiles: new SupabaseWebappRepository(client), claims: new SupabaseClaimsRepository(client) }, args);
  const said = { granted: 'now has', revoked: 'no longer has', unchanged: outcome.action === 'grant' ? 'already had' : 'did not have',
    would_grant: 'would get', would_revoke: 'would lose' }[outcome.result];
  console.log(`${outcome.email} (${outcome.userId}) ${said} the role ${outcome.role}.`);
}

main().catch(error => {
  console.error(error instanceof OpsGrantError ? error.message : `ops:role failed: ${error instanceof Error ? error.message : 'unknown error'}`);
  process.exitCode = 1;
});
