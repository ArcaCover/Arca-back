import { randomUUID } from 'node:crypto';
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CLAIM_STATES } from '@arca/contracts';
import { CLAIM_MOVES, isOpen } from '../../src/claims/machine.js';
import { SupabaseClaimsRepository } from '../../src/claims/supabase.js';
import { ClaimMoveRefused, type ClaimRecord } from '../../src/claims/types.js';
import type { StorageClient } from '../../src/webapp/real-adapters.js';
import { SupabaseWebappRepository } from '../../src/webapp/supabase.js';
import { describeClaimsRepository, draftOf, sealOf, type ClaimsFirm } from '../conformance/claims-repository.js';
import { clientOf, insuredFirm, migratedDatabase } from '../fixtures/claims-database.js';
import { pglitePostgrest } from '../fixtures/pglite-postgrest.js';

// The insurance claims migration and its store: the suite every store passes, then what only the database can be asked.
const TABLES = ['insurance_claims', 'insurance_claim_counter', 'insurance_claim_transitions', 'claim_transition_log', 'insurance_claim_proposals',
  'insurance_claim_info_requests', 'insurance_claim_info_items', 'insurance_claim_documents', 'insurance_claim_document_access',
  'insurance_claim_events', 'arca_ops_roles', 'claim_notifications', 'claim_email_outbox', 'insurance_claim_settings'];
const HELPERS = ['guard_insurance_claim', 'guard_claim_history', 'guard_claim_document', 'require_claim_rule', 'holds_ops_role',
  'lock_insurance_claim', 'claim_has_demand_document', 'claim_info_request_json', 'store_claim_messages'];
const RPCS = ['create_insurance_claim', 'apply_insurance_claim_change', 'add_insurance_claim_document', 'remove_draft_claim_document',
  'log_claim_document_access', 'mark_claim_document_purged', 'enqueue_claim_messages', 'lease_claim_emails', 'settle_claim_email',
  'read_claim_notices', 'set_insurance_claim_settings', 'grant_ops_role', 'revoke_ops_role', 'read_insurance_claim',
  'list_org_insurance_claims', 'open_claim_info_requests', 'claim_documents_to_purge', 'list_claim_notices'];

/** The UPDATE and DELETE statements of a function body, and those with no WHERE of their own: one inside parentheses is of something else. */
function unbounded(body: string): { statements: number; missing: string[] } {
  const code = body.replace(/--.*$|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'/gm, '');
  // Not `for update` nor `on conflict do update`, which take none.
  const starts = [...code.matchAll(/(?<!\b(?:for|do)\s+)\b(?:update|delete\s+from)\s+(?!(?:of|skip|nowait)\b)/gi)];
  const missing: string[] = [];
  for (const { index } of starts) {
    let depth = 0, own = '';
    for (const char of code.slice(index)) {
      if (char === ')') depth -= 1;
      if (depth < 0 || (depth === 0 && char === ';')) break;
      if (depth === 0) own += char === ')' ? ' ' : char;
      if (char === '(') { depth += 1; own = own.slice(0, -1); }
    }
    if (!/\bwhere\b/i.test(own)) missing.push(own.trim());
  }
  return { statements: starts.length, missing };
}

describeClaimsRepository('Supabase over PGlite', async () => {
  const db = await migratedDatabase();
  const client = clientOf(pglitePostgrest(db));
  return { repository: new SupabaseClaimsRepository(client), webapp: new SupabaseWebappRepository(client), firm: () => insuredFirm(client), close: () => db.close() };
});

describe('the insurance claims migration', () => {
  let db: PGlite;
  let client: StorageClient;
  let repository: SupabaseClaimsRepository;
  let firm: ClaimsFirm;
  const insured = { type: 'insured' as const, userId: randomUUID() }, lead = { type: 'operations' as const, userId: randomUUID() };
  const at = '2027-01-15T15:00:00.000Z';
  beforeAll(async () => {
    db = await migratedDatabase();
    client = clientOf(pglitePostgrest(db));
    repository = new SupabaseClaimsRepository(client);
    firm = await insuredFirm(client);
    await repository.grantOpsRole(lead.userId, 'claims_lead', null, { actor: { actor_kind: 'system', actor_user_id: null }, at });
  }, 120_000);
  afterAll(async () => { await db?.close(); });

  const rows = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await db.query<T>(sql, values)).rows;
  const send = async (): Promise<ClaimRecord> => {
    const claim = await repository.create(draftOf(firm.orgId));
    return repository.apply({ claimId: claim.id, revision: 1, at, actor: insured, patch: sealOf(firm),
      moves: [{ to: 'submitted', by: 'actor', note: null }, { to: 'acknowledged', by: 'system', note: null }, { to: 'triage', by: 'system', note: null }] });
  };
  /** A claim with a row in every table that hangs from one. */
  async function full(): Promise<ClaimRecord> {
    const claim = await send();
    const asked = await repository.apply({ claimId: claim.id, revision: claim.revision, at, actor: lead, moves: [{ to: 'info_requested', by: 'actor', note: null }],
      openRequest: { id: randomUUID(), due_date: '2027-02-01', items: [{ id: randomUUID(), kind: 'answer', prompt: 'What happened?' }] },
      events: [{ id: randomUUID(), kind: 'note', text: 'A note', data: {} }],
      messages: { notices: [{ id: randomUUID(), user_id: lead.userId, org_id: null, kind: 'claim_queued', clock: null, due_date: null, dedupe_key: randomUUID() }],
        emails: [{ id: randomUUID(), to_address: 'dana@firm.example', kind: 'info_requested', due_date: null, dedupe_key: randomUUID() }] } });
    const id = randomUUID();
    await repository.addDocument({ id, claim_id: claim.id, purpose: 'demand', item_id: null, name: 'demand.pdf', content_type: 'application/pdf',
      size_bytes: 10, object_path: id, uploaded_at: at, uploaded_by: insured.userId, uploaded_by_type: 'insured', purged_at: null }, 10);
    await repository.logDocumentAccess({ id: randomUUID(), claim_id: claim.id, document_id: id, user_id: lead.userId, actor_type: 'operations', at });
    return asked;
  }

  it('holds the same moves as the API', async () => {
    const stored = await rows(`select from_state as "from", to_state as "to", actor_type as actor, role, note_required as note from public.insurance_claim_transitions`);
    const key = (move: Record<string, unknown>) => `${move.from}>${move.to}:${move.actor}`;
    const sorted = (moves: ReadonlyArray<Record<string, unknown>>) => [...moves].sort((a, b) => key(a).localeCompare(key(b)));
    expect(sorted(stored)).toEqual(sorted(CLAIM_MOVES));
  });
  // Supabase loads `safeupdate` for the Data API: an UPDATE or a DELETE with no WHERE is refused there, inside a function too. PGlite has no such
  // library, so the bodies are read instead.
  it('has no UPDATE or DELETE without a WHERE in any function of the schema', async () => {
    expect(unbounded('update public.t set a = (select b from x where c); delete from public.t; -- where\n update t set a = 1 where b;'))
      .toEqual({ statements: 3, missing: ['update public.t set a =', 'delete from public.t'] });
    const functions = await rows<{ name: string; body: string }>(`select proname as name, prosrc as body from pg_proc p join pg_language l on l.oid = p.prolang
      where pronamespace = 'public'::regnamespace and lanname in ('sql', 'plpgsql') order by 1`);
    const found = functions.map(({ name, body }) => ({ name, ...unbounded(body) }));
    expect(found.filter(row => row.missing.length)).toEqual([]);
    expect(found.find(row => row.name === 'apply_insurance_claim_change')!.statements).toBeGreaterThan(5);
    expect(found.find(row => row.name === 'lease_claim_emails')!.statements).toBe(1);
  });
  it('numbers from 000001, and a submission refused after taking its number gives it back', async () => {
    const claim = await repository.create(draftOf(firm.orgId));
    await expect(repository.apply({ claimId: claim.id, revision: 1, at, actor: insured, patch: sealOf(firm),
      moves: [{ to: 'submitted', by: 'actor', note: null }, { to: 'closed', by: 'system', note: null }] })).rejects.toBeInstanceOf(ClaimMoveRefused);
    expect(await rows('select last::int from public.insurance_claim_counter')).toEqual([{ last: 0 }]);
    expect((await send()).case_number).toBe('ARCA-CLM-2027-000001');
  });
  it('keeps every digit of a number past the six', async () => {
    const [counter] = await rows<{ last: string }>('select last::text from public.insurance_claim_counter');
    await db.exec('update public.insurance_claim_counter set last = 1234566');
    expect((await send()).case_number).toBe('ARCA-CLM-2027-1234567');
    await db.query('update public.insurance_claim_counter set last = $1', [counter!.last]);
  });

  it('lets the back read the tables and write none of them, and shows the client roles nothing', async () => {
    const grants = await rows<{ table_name: string; grantee: string; privilege_type: string }>(`select table_name, grantee, privilege_type
      from information_schema.role_table_grants where table_schema = 'public' and table_name = any($1) and grantee in ('PUBLIC','anon','authenticated','service_role')
      order by table_name`, [TABLES]);
    expect(grants.map(grant => [grant.table_name, grant.grantee, grant.privilege_type])).toEqual([...TABLES].sort().map(name => [name, 'service_role', 'SELECT']));
    expect(await rows(`select relname from pg_class where relnamespace = 'public'::regnamespace and relname = any($1) and not relrowsecurity`, [TABLES])).toEqual([]);
    expect(await rows('select policyname from pg_policies where tablename = any($1)', [TABLES])).toEqual([]);
    const sequences = await rows<{ sequencename: string; open: boolean }>(`select sequencename, bool_or(has_sequence_privilege(role, 'public.' || sequencename, 'usage,select,update')) as open
      from pg_sequences, unnest(array['anon','authenticated','service_role']) role where sequencename like '%claim%' group by 1`);
    expect(sequences).toHaveLength(5);
    expect(sequences.filter(sequence => sequence.open)).toEqual([]);
  });
  it('refuses a direct write of the back in every table', async () => {
    await full();
    await repository.setSettings(firm.orgId, { notify_admins: true }, at);
    for (const table of TABLES) {
      const [{ column }] = await rows<{ column: string }>(`select column_name as column from information_schema.columns
        where table_schema = 'public' and table_name = $1 and is_identity = 'NO' order by ordinal_position limit 1`, [table]) as [{ column: string }];
      for (const sql of [`update public.${table} set ${column} = ${column}`, `delete from public.${table}`, `insert into public.${table} default values`]) {
        await expect(db.transaction(async tx => { await tx.exec('set local role service_role'); await tx.exec(sql); }), sql).rejects.toThrow('permission denied');
      }
    }
  });
  it('lets only the back run its functions, and nobody the helpers', async () => {
    const functions = await rows<{ name: string; anon: boolean; authenticated: boolean; service: boolean; definer: boolean; path: string[] | null }>(`select proname as name,
      has_function_privilege('anon', oid, 'execute') as anon, has_function_privilege('authenticated', oid, 'execute') as authenticated,
      has_function_privilege('service_role', oid, 'execute') as service, prosecdef as definer, proconfig as path
      from pg_proc where pronamespace = 'public'::regnamespace and proname = any($1) order by proname`, [[...RPCS, ...HELPERS]]);
    const path = ['search_path=pg_catalog, public'];
    expect(functions).toEqual([...RPCS, ...HELPERS].sort().map(name => ({ name, anon: false, authenticated: false, service: RPCS.includes(name),
      definer: RPCS.includes(name), path })));
    // Nothing this migration added is missing from the two lists above.
    const all = await rows<{ name: string }>(`select proname as name from pg_proc where pronamespace = 'public'::regnamespace and proname ~ '(claim|ops_role)'
      and proname not in ('claim_analysis', 'redeem_claim_ticket') order by 1`);
    expect(all.map(row => row.name)).toEqual([...RPCS, ...HELPERS].sort());
  });

  it('holds its guards against the owner of the tables', async () => {
    const claim = await full();
    for (const to of CLAIM_STATES.filter(state => state !== 'info_requested' && !CLAIM_MOVES.some(move => move.from === 'info_requested' && move.to === state))) {
      await expect(db.query('update public.insurance_claims set state = $2 where id = $1', [claim.id, to]), to).rejects.toThrow('does not move from');
    }
    const other = await insuredFirm(client);
    for (const change of [`reported_at = '2027-01-14'`, 'reported_at = null', 'case_seq = case_seq + 1000', `case_number = 'ARCA-CLM-2027-999999'`,
      `created_by = '${randomUUID()}'`, `config_version = '2.0.0'`, `org_id = '${other.orgId}'`, `created_at = now()`]) {
      await expect(db.exec(`update public.insurance_claims set ${change} where id = '${claim.id}'`), change).rejects.toThrow('keeps its identity');
    }
    await expect(db.query('delete from public.insurance_claims where id = $1', [claim.id])).rejects.toThrow('never deleted');
    const draft = await repository.create(draftOf(firm.orgId));
    await expect(db.query('delete from public.insurance_claims where id = $1', [draft.id])).rejects.toThrow('never deleted');
    for (const table of ['claim_transition_log', 'insurance_claim_events', 'insurance_claim_document_access']) {
      await expect(db.query(`update public.${table} set at = now() where claim_id = $1`, [claim.id]), table).rejects.toThrow('keeps its history');
    }
    for (const table of ['claim_transition_log', 'insurance_claim_events', 'insurance_claim_document_access', 'insurance_claim_documents', 'insurance_claim_info_requests']) {
      await expect(db.query(`delete from public.${table} where claim_id = $1`, [claim.id]), table).rejects.toThrow('keeps its history');
    }
    await expect(db.query(`update public.insurance_claim_documents set name = 'other.pdf' where claim_id = $1`, [claim.id])).rejects.toThrow('keeps its history');
    expect(await repository.get(claim.id)).toEqual(claim);
  });
  it('never says that anything was paid, whatever asks for it', async () => {
    const claim = await send();
    for (const column of ['payment_executed', 'disbursement_enabled']) {
      await expect(db.query(`update public.insurance_claims set ${column} = true where id = $1`, [claim.id]), column).rejects.toThrow('check constraint');
      await expect(repository.apply({ claimId: claim.id, revision: claim.revision, at, actor: lead, patch: { [column]: true } }), column).rejects.toThrow('Unable to change the claim');
    }
    const draft = draftOf(firm.orgId);
    await repository.create({ ...draft, payment_executed: true } as ClaimRecord);
    expect(await rows('select payment_executed as paid from public.insurance_claims where id = $1', [draft.id])).toEqual([{ paid: false }]);
  });
  it('refuses a patch that names what only the store writes, or a field that is not there', async () => {
    const claim = await send();
    for (const patch of [{ state: 'closed' }, { reported_at: at }, { case_number: 'ARCA-CLM-2027-000009' }, { revision: 9 }, { org_id: randomUUID() }, { reserve: 1 }]) {
      await expect(repository.apply({ claimId: claim.id, revision: claim.revision, at, actor: lead, patch: patch as object }), JSON.stringify(patch))
        .rejects.toThrow('Unable to change the claim');
    }
    expect(await repository.get(claim.id)).toEqual(claim);
  });
  it('ties a claim to a policy of its own organization only, and seals the report whole', async () => {
    const claim = await repository.create(draftOf(firm.orgId));
    const submit = (patch: object) => repository.apply({ claimId: claim.id, revision: 1, at, actor: insured, patch, moves: [{ to: 'submitted', by: 'actor', note: null }] });
    await expect(submit({ ...sealOf(firm), policy_id: (await insuredFirm(client)).policyId })).rejects.toThrow('Unable to change the claim');
    await expect(submit({ ...sealOf(firm), reporting_ends_on: null })).rejects.toThrow('Unable to change the claim');
    expect(await repository.get(claim.id)).toEqual(claim);
  });

  it('keeps an organization and an account as easy to close as they were', async () => {
    const webapp = new SupabaseWebappRepository(client);
    const mine = await insuredFirm(client);
    const person = randomUUID();
    await webapp.upsertProfile({ user_id: person, email: `${person}@firm.example`, full_name: null, last_org_id: null, created_at: at });
    await webapp.grantPlatformAdmin(person, null);
    await repository.grantOpsRole(person, 'claims_handler', person, { actor: { actor_kind: 'platform', actor_user_id: person }, at });
    await repository.create(draftOf(mine.orgId, { created_by: person }));
    expect(await webapp.deleteAccount(person, at)).toEqual({ orgIds: [] });
    await webapp.markOrganizationDeleted(mine.orgId, at);
    expect((await webapp.getOrganization(mine.orgId))!.deleted_at).toBe(at);
    // No claims table points at a person's row, so none can hold it back.
    expect(await rows(`select conrelid::regclass::text as t from pg_constraint where contype = 'f' and conrelid::regclass::text = any($1)
      and confrelid::regclass::text not in ('organizations', 'policies', 'insurance_claims', 'insurance_claim_info_requests', 'insurance_claim_info_items')`, [TABLES])).toEqual([]);
  });
  it('neither deletes an organization with a claim open nor lets a deleted one send another', async () => {
    const webapp = new SupabaseWebappRepository(client);
    const mine = await insuredFirm(client);
    const platform = { actor_kind: 'platform' as const, actor_user_id: lead.userId };
    const ask = async () => {
      const id = randomUUID();
      await webapp.createDeletionRequest({ id, org_id: mine.orgId, requested_by: insured.userId, reason: 'Closing', status: 'pending', reviewed_by: null,
        reviewed_at: null, review_note: null, created_at: at });
      return id;
    };
    const draft = await repository.create(draftOf(mine.orgId)), late = await repository.create(draftOf(mine.orgId));
    const submit = (claimId: string) => repository.apply({ claimId, revision: 1, at, actor: insured, patch: sealOf(mine), moves: [{ to: 'submitted', by: 'actor', note: null }] });
    const sent = await submit(draft.id);
    const request = await ask();
    await expect(webapp.reviewDeletionRequest(request, 'approved', lead.userId, null, at, platform)).rejects.toMatchObject({ reason: 'open_claim' });
    expect(await webapp.getDeletionRequest(request)).toMatchObject({ status: 'pending' });
    expect((await webapp.getOrganization(mine.orgId))!.deleted_at).toBeNull();
    // Rejecting is always possible, and once the claim is withdrawn the draft that is left holds nothing.
    await webapp.reviewDeletionRequest(request, 'rejected', lead.userId, null, at, platform);
    await repository.apply({ claimId: sent.id, revision: sent.firm_revision, at, actor: insured, moves: [{ to: 'withdrawn', by: 'actor', note: null }] });
    await webapp.reviewDeletionRequest(await ask(), 'approved', lead.userId, null, at, platform);
    expect((await webapp.getOrganization(mine.orgId))!.deleted_at).toBe(at);
    await expect(submit(late.id)).rejects.toThrow('The organization was deleted');
    // The SQL names the states that are not open; they are the API's.
    expect(CLAIM_STATES.filter(state => !isOpen(state)).sort()).toEqual(['closed', 'draft', 'withdrawn']);
  });
  it('writes nothing of a claim to the activity its organization reads', async () => {
    const claim = await full();
    await repository.apply({ claimId: claim.id, revision: claim.firm_revision, at, actor: insured, moves: [{ to: 'withdrawn', by: 'actor', note: null }] });
    expect(await rows('select action from public.audit_log where org_id = $1', [firm.orgId])).toEqual([]);
  });

  it('reads every claim past the thousand rows PostgREST stops at', async () => {
    const real = pglitePostgrest(db);
    const capped = new SupabaseClaimsRepository(clientOf(async (input, init) => {
      const url = new URL(String(input));
      if (!url.pathname.includes('/rpc/')) url.searchParams.set('limit', String(Math.min(1000, Number(url.searchParams.get('limit') ?? 1000))));
      return real(url, init);
    }));
    const before = await capped.exposure();
    const model = await send();
    // Copies of a sent claim, put past the guard, which only lets a claim begin as a draft.
    await db.exec('alter table public.insurance_claims disable trigger insurance_claims_guard');
    await db.query(`insert into public.insurance_claims select (jsonb_populate_record(c, jsonb_build_object('id', gen_random_uuid(), 'case_seq', 5000 + n,
      'case_number', 'ARCA-CLM-2027-' || (995000 + n)))).* from public.insurance_claims c, generate_series(1, 1200) n where c.id = $1`, [model.id]);
    await db.exec('alter table public.insurance_claims enable trigger insurance_claims_guard');
    const exposure = await capped.exposure();
    expect(exposure).toHaveLength(before.length + 1201);
    expect(new Set(exposure.map(row => row.case_number)).size).toBe(exposure.length);
    const open = await capped.openClaims();
    expect(new Set(open.map(claim => claim.id)).size).toBe(open.length);
    expect(open.length).toBeGreaterThan(1200);
  });
});

describe('SupabaseClaimsRepository errors', () => {
  const failing = (body: object, status = 400) => new SupabaseClaimsRepository(clientOf(vi.fn(async () => Response.json(body, { status }))));
  it('reports a storage error as one, never as an absent claim, and keeps out of it the row Postgres quotes', async () => {
    const quoted = { code: '23514', message: 'new row violates check constraint', hint: null, details: 'Failing row contains (…, The partner lied to the court, 500000).' };
    const repository = failing(quoted);
    await expect(repository.get(randomUUID())).rejects.toThrow('Unable to read the claim');
    await expect(repository.hasOpenClaim(randomUUID())).rejects.toThrow('Unable to look for an open claim');
    await expect(repository.opsRoles(randomUUID())).rejects.toThrow('Unable to read claims roles');
    const error = await repository.create(draftOf(randomUUID())).catch((caught: unknown) => caught) as Error;
    expect(error.message).toBe('Unable to create the claim');
    expect(error.cause).toEqual({ code: '23514' });
  });
  it('takes only the fixed messages of its functions as rules', async () => {
    const change = { claimId: randomUUID(), revision: 1, at: '2027-01-15T15:00:00.000Z', actor: { type: 'system' as const, userId: null } };
    await expect(failing({ code: 'P0001', message: 'webapp_refused:something_new', details: null, hint: null }).apply(change)).rejects.toThrow('Unable to change the claim');
    await expect(failing({ code: 'P0001', message: 'webapp_refused:claim_move', details: 'draft > closed', hint: null }).apply(change)).rejects.toThrow(new ClaimMoveRefused('draft > closed'));
  });
});
