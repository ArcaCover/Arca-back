import { addDays, newYorkDay, type InMemoryAssessmentRepository } from '../assessment/repository.js';
import type { SimulatedClaims } from '../claims/debug.js';
import type { MockAppAuth } from '../webapp/auth.js';
import type { InMemoryWebappRepository } from '../webapp/in-memory.js';
import { seedClaimsStaff } from './seed.js';

// Fixed, so building it again after a reset replaces it instead of adding another.
const ORG_ID = 'c1a10000-0000-4000-8000-000000000001';
const POLICY_ID = 'c1a10000-0000-4000-8000-000000000002';
const ASSESSMENT_ID = 'c1a10000-0000-4000-8000-000000000003';
const MEMBERS = [['owner@demo.arca.example', 'owner'], ['admin@demo.arca.example', 'admin'], ['member@demo.arca.example', 'member'],
  ['viewer@demo.arca.example', 'viewer']] as const;

/**
 * The firm insurance claims are tried with in live-debug and pilot (DN-15 §10): an organization, a person per role, an issued policy
 * and ARCA's people, all in memory. Nothing is scanned and nothing reaches the database. The policy has no analysis behind it, so the
 * Coverage page, which shows the policies of the organization's analyses, does not list it; claims do.
 */
export async function seedClaimsFirm(deps: { auth: MockAppAuth; repository: InMemoryWebappRepository; claims: SimulatedClaims;
  policies: InMemoryAssessmentRepository }): Promise<void> {
  const at = new Date(deps.claims.clock()).toISOString();
  const [owner, ...others] = await Promise.all(MEMBERS.map(async ([email, role]) => {
    const { user } = await deps.auth.issue(email);
    await deps.repository.upsertProfile({ user_id: user.userId, email: user.email, full_name: null, last_org_id: null, created_at: at });
    return { userId: user.userId, role };
  }));
  await deps.repository.createOrganization({ id: ORG_ID, name: 'Harbor Law (demo)', domain: 'harbor.arca.example', billing_status: 'active',
    deleted_at: null, created_by: owner!.userId, created_at: at },
  { org_id: ORG_ID, user_id: owner!.userId, role: 'owner', invited_by: null, created_at: at }, null);
  for (const { userId, role } of others) {
    await deps.repository.addMember({ org_id: ORG_ID, user_id: userId, role, invited_by: owner!.userId, created_at: at });
  }
  const effective_from = newYorkDay(Date.parse(at));
  deps.policies.putPolicy({ id: POLICY_ID, policy_number: 'ARCA-FL-2026-900001', assessment_id: ASSESSMENT_ID, scan_id: 'sc_claims_demo', org_id: ORG_ID,
    limit_amount: 250_000, annual_premium: 2_400, payment_option: 'annual', total_amount: 2_400, installment_count: 1, installment_amount: 2_400,
    first_installment_amount: 2_400, status: 'issued', config_version: '1.3.0', bank_version: '4.0', number_state: 'FL', policy_term_days: 365,
    checkout_session_id: null, checkout_url: null, checkout_expires_at: null, paid_session_id: null, subscription_id: null, issued_at: at,
    effective_from, effective_to: addDays(effective_from, 365), created_at: at, updated_at: at });
  await seedClaimsStaff(deps.auth, deps.repository, deps.claims);
}
