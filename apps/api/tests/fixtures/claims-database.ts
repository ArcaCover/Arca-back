import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { createClient } from '@supabase/supabase-js';
import type { StorageClient } from '../../src/webapp/real-adapters.js';

// The real migrations over PGlite, and what a claim needs in them before it can exist.
const directory = new URL('../../../../supabase/migrations/', import.meta.url);

/** The client roles get everything new by default, as Supabase gives it, so what a migration does not revoke shows. */
export async function migratedDatabase(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
    alter default privileges in schema public grant all on functions to anon, authenticated, service_role;`);
  for (const name of (await readdir(directory)).filter(file => file.endsWith('.sql')).sort()) {
    await db.exec(await readFile(new URL(name, directory), 'utf8'));
  }
  return db;
}
export const clientOf = (fetch: typeof globalThis.fetch): StorageClient => createClient('http://pglite.test', 'sb_secret_fixture',
  { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch } });

const done = <T>({ data, error }: { data: T; error: unknown }) => { if (error) throw new Error('Unable to prepare a firm', { cause: error }); return data; };
/** A policy issued the way the API does it, through the client only: this runs on a real Supabase as well. */
export async function issuePolicy(client: StorageClient, orgId: string): Promise<{ id: string; policy_number: string }> {
  const scan = `sc_${randomUUID().replaceAll('-', '')}`, assessment = `as_${scan}`, at = '2026-12-03T15:00:00.000Z';
  done(await client.from('scans').insert({ scan_id: scan, email: 'owner@firm.example', canonical_domain: 'firm.example', status: 'COMPLETED',
    domain_resolution: { status: 'RESOLVED', canonicalDomain: 'firm.example' }, result: {} }));
  done(await client.rpc('create_assessment', { p_record: { id: assessment, scan_id: scan, status: 'COMPLETED', bank_version: '4.0', bank_snapshot: {},
    layer1_snapshot: {}, evidence_snapshot: {}, planner: 'rules', plan: {}, result: {}, attested_at: at, created_at: at, completed_at: at,
    expires_at: '2027-01-03T15:00:00.000Z' } }));
  const { policy } = done(await client.rpc('open_pending_policy', { p_policy: { assessment_id: assessment, scan_id: scan, org_id: orgId,
    limit_amount: 1_000_000, annual_premium: 12_000, payment_option: 'annual', total_amount: 12_000, installment_count: 1, installment_amount: 12_000,
    first_installment_amount: 12_000, config_version: '1.3.0', bank_version: '4.0', number_state: 'FL', policy_term_days: 365, at } })) as { policy: { id: string } };
  const issued = done(await client.rpc('issue_paid_policy', { p_id: policy.id, p_issued_at: at, p_paid_session_id: `cs_${scan}`, p_subscription_id: null })) as {
    policy: { id: string; policy_number: string } };
  return issued.policy;
}
/** An organization with an issued policy. */
export async function insuredFirm(client: StorageClient): Promise<{ orgId: string; policyId: string; policyNumber: string }> {
  const orgId = randomUUID();
  done(await client.from('organizations').insert({ id: orgId, name: 'Smith & Co', created_by: randomUUID() }));
  const policy = await issuePolicy(client, orgId);
  return { orgId, policyId: policy.id, policyNumber: policy.policy_number };
}
