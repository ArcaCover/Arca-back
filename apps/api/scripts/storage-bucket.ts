import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';
import { ClaimsBucketError, claimsBucket, parseBucketArgs } from '../src/claims/document-store.js';

// npm run storage:bucket [-- --apply]   (DN-15 §7, §11)
//
// Creates the private bucket for the files of insurance claims, with its size limit and its four types, in the Supabase project named by
// SUPABASE_URL and SUPABASE_SECRET_KEY (or the legacy SUPABASE_SERVICE_ROLE_KEY), read from the environment or from .env.local, as
// admin:grant does. CLAIMS_BUCKET names it when it is not claim-documents. A dry run unless --apply. A bucket that exists is never
// changed: it says how it differs and exits with 1, as it does on a public one. Needed once, before CLAIMS_ENABLED=true. The target
// host is printed, never the key.
const envPath = fileURLToPath(new URL('../../../.env.local', import.meta.url));
if (existsSync(envPath)) loadEnvFile(envPath);

async function main() {
  const { apply } = parseBucketArgs(process.argv.slice(2));
  const url = process.env.SUPABASE_URL?.trim();
  const key = process.env.SUPABASE_SECRET_KEY?.trim() || process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !key) throw new ClaimsBucketError('Set SUPABASE_URL and SUPABASE_SECRET_KEY (or SUPABASE_SERVICE_ROLE_KEY)');
  console.log(`Supabase: ${new URL(url).host}${apply ? '' : ' (dry run: nothing is written)'}`);
  const outcome = await claimsBucket({ url, key, bucket: process.env.CLAIMS_BUCKET?.trim() || 'claim-documents' },
    { apply, log: line => console.log(line) });
  if (outcome === 'differs') process.exitCode = 1;
}

main().catch(error => {
  console.error(error instanceof ClaimsBucketError ? error.message
    : `storage:bucket failed: ${error instanceof Error ? error.message : 'unknown error'}`);
  process.exitCode = 1;
});
