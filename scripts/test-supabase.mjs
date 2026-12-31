// Runs the insurance claims tests that need a whole Supabase, on the local one, with Docker open and an empty database: `supabase start`,
// then `supabase db reset` before each run, as the cases they write cannot be deleted. Usage: npm run test:supabase.
import { execFileSync, spawn } from 'node:child_process';

let status;
try {
  status = JSON.parse(execFileSync('supabase', ['status', '-o', 'json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
} catch {
  console.error('No local Supabase: open Docker and run `supabase start`');
  process.exit(1);
}
const env = { ...process.env, ARCA_LOCAL_SUPABASE_URL: status.API_URL, ARCA_LOCAL_SUPABASE_KEY: status.SERVICE_ROLE_KEY,
  ARCA_LOCAL_SUPABASE_ANON_KEY: status.ANON_KEY };
spawn('npx vitest run apps/api/tests/integration/claims-supabase.test.ts', { env, shell: true, stdio: 'inherit' })
  .on('exit', code => process.exit(code ?? 1));
