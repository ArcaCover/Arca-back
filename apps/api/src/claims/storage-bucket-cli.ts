import { isEntryPoint, runCommand, supabaseTarget } from './command-cli.js';
import { ClaimsBucketError, claimsBucket, parseBucketArgs } from './document-store.js';

// npm run storage:bucket [-- --apply]   (DN-15 §7, §11)
//
// Creates the private bucket for the files of insurance claims, with its size limit and its four types, in the Supabase project named by
// SUPABASE_URL and SUPABASE_SECRET_KEY (or the legacy SUPABASE_SERVICE_ROLE_KEY), read from the environment or from .env.local, as
// admin:grant does. On the production host it is `node apps/api/dist/claims/storage-bucket-cli.js` inside the API's container
// (docs/deployment/AWS_DEMO_RUNBOOK.md §10). CLAIMS_BUCKET names the bucket when it is not claim-documents. A dry run unless --apply. A
// bucket that exists is never changed: it says how it differs and exits with 1, as it does on a public one. Needed once, before
// CLAIMS_ENABLED=true. The target host is printed, never the key.
export const storageBucketCommand = (argv: readonly string[] = process.argv.slice(2)) => runCommand('storage:bucket', ClaimsBucketError, async () => {
  const { apply } = parseBucketArgs(argv);
  const target = supabaseTarget();
  if (!target) throw new ClaimsBucketError('Set SUPABASE_URL and SUPABASE_SECRET_KEY (or SUPABASE_SERVICE_ROLE_KEY)');
  console.log(`Supabase: ${new URL(target.url).host}${apply ? '' : ' (dry run: nothing is written)'}`);
  const outcome = await claimsBucket({ ...target, bucket: process.env.CLAIMS_BUCKET?.trim() || 'claim-documents' },
    { apply, log: line => console.log(line) });
  if (outcome === 'differs') process.exitCode = 1;
});

if (isEntryPoint(import.meta.url)) await storageBucketCommand();
