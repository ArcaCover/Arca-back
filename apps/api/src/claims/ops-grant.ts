import { OPS_ROLES, type OpsRole } from '@arca/contracts';
import type { AuditActor, ProfilesRepository } from '../webapp/types.js';
import type { ClaimsRepository } from './types.js';

// `npm run ops:role -- <email> <role> [--revoke] [--dry-run]` (DN-15 §5): who works claims at ARCA. The script is the only way to give
// one of these roles outside the debug modes; it is audited as ARCA with no user, since no one is signed in. A person can hold several.
const USAGE = `Usage: npm run ops:role -- <email> <${OPS_ROLES.join('|')}> [--revoke] [--dry-run]`;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SCRIPT: AuditActor = { actor_kind: 'platform', actor_user_id: null };

export class OpsGrantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OpsGrantError';
  }
}

export type OpsGrantStores = { profiles: Pick<ProfilesRepository, 'findProfileByEmail'>;
  claims: Pick<ClaimsRepository, 'opsRoles' | 'grantOpsRole' | 'revokeOpsRole'> };
export type OpsGrantRequest = { email: string; role: OpsRole; revoke?: boolean; dryRun?: boolean; now?: () => number };
export type OpsGrantOutcome = { action: 'grant' | 'revoke'; email: string; role: OpsRole; userId: string;
  result: 'granted' | 'revoked' | 'unchanged' | 'would_grant' | 'would_revoke' };

export function parseOpsRoleArgs(argv: readonly string[]): { email: string; role: OpsRole; revoke: boolean; dryRun: boolean } {
  const flags = argv.filter(arg => arg.startsWith('--'));
  const [email, name, ...rest] = argv.filter(arg => !arg.startsWith('--'));
  const role = OPS_ROLES.find(known => known === name);
  if (!email || !role || rest.length || flags.some(flag => flag !== '--revoke' && flag !== '--dry-run')) throw new OpsGrantError(USAGE);
  return { email, role, revoke: flags.includes('--revoke'), dryRun: flags.includes('--dry-run') };
}

/**
 * Grants (or with `revoke`, takes away) one claims role of the person with this email. They need a live profile, which the back writes
 * the first time they sign in: a role is never given to an email nobody has used, nor to a closed account, which has no email. With
 * `dryRun` nothing is written.
 */
export async function opsGrant({ profiles, claims }: OpsGrantStores, request: OpsGrantRequest): Promise<OpsGrantOutcome> {
  const { role } = request;
  const email = request.email.trim().toLowerCase();
  if (!EMAIL.test(email)) throw new OpsGrantError(`Not a valid email: ${request.email}`);
  const profile = await profiles.findProfileByEmail(email);
  if (!profile) throw new OpsGrantError(`No profile for ${email}: the person has to sign in to the webapp once first`);
  const action = request.revoke ? 'revoke' : 'grant';
  const holds = (await claims.opsRoles(profile.user_id)).includes(role);
  const outcome = (result: OpsGrantOutcome['result']): OpsGrantOutcome => ({ action, email, role, userId: profile.user_id, result });
  if (holds === (action === 'grant')) return outcome('unchanged');
  if (request.dryRun) return outcome(action === 'grant' ? 'would_grant' : 'would_revoke');
  const audit = { actor: SCRIPT, at: new Date((request.now ?? Date.now)()).toISOString() };
  // The store says whether it changed: a grant or revoke that raced this one changes and audits nothing.
  const changed = action === 'grant' ? await claims.grantOpsRole(profile.user_id, role, null, audit)
    : await claims.revokeOpsRole(profile.user_id, role, audit);
  return outcome(changed ? (action === 'grant' ? 'granted' : 'revoked') : 'unchanged');
}
