import { existsSync, realpathSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';

// What ops-role-cli.ts and storage-bucket-cli.ts share. They live in src so that the production image carries them, compiled, where
// neither tsx nor the scripts are. Importing one runs nothing: it runs as the file given to node, or when its script calls it.

/** Whether this module is the file node was given, and not one that another imports. */
export function isEntryPoint(moduleUrl: string, entry = process.argv[1]): boolean {
  return entry !== undefined && existsSync(entry) && realpathSync(entry) === realpathSync(fileURLToPath(moduleUrl));
}

/** The Supabase project the environment names, or .env.local at the root of the repository, which no image has. Null without one. */
export function supabaseTarget(): { url: string; key: string } | null {
  const envPath = fileURLToPath(new URL('../../../../.env.local', import.meta.url));
  if (existsSync(envPath)) loadEnvFile(envPath);
  const url = process.env.SUPABASE_URL?.trim();
  const key = process.env.SUPABASE_SECRET_KEY?.trim() || process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  return url && key ? { url, key } : null;
}

/** Runs a command to its end. A refusal is said in its own words; anything else, after the command's name. Both exit with 1. */
export async function runCommand(name: string, refusal: abstract new (...args: never[]) => Error, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    console.error(error instanceof refusal ? error.message : `${name} failed: ${error instanceof Error ? error.message : 'unknown error'}`);
    process.exitCode = 1;
  }
}
