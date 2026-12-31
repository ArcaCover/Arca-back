-- Insurance claims (DN-15 §4–§8): what a firm reports against its policy and how ARCA handles it. The API only reads these tables;
-- every write is one of the functions below, which locks the claim, checks the revision, the move and the actor's role, and writes
-- the change with its log, its notices and its emails in one transaction, or nothing. apps/api/src/claims/in-memory.ts keeps the same
-- rules, and one suite runs over both (apps/api/tests/conformance/claims-repository.ts).
--
-- "Claim" alone names the ticket that saves a scan (claim_tickets), so these are insurance_claim*. User ids are plain uuids with no
-- foreign key, as in DN-10: an account closes without asking these tables.
--
-- Errors the store translates carry a fixed message with errcode P0001, as in 20261118000000_real_accounts_billing.sql:
--   webapp_conflict:claim_changed           somebody changed the claim since it was read
--   webapp_conflict:claim_document_limit    that report or request takes no more documents
--   webapp_refused:claim_move               the state, the actor's role or a rule does not allow it; the detail says which
--   webapp_missing:<claim|document>, webapp_duplicate:claim, webapp_invalid:<claim|claim_patch>
--
-- Production: this migration is NOT applied by any deploy. Run `npm run db:push` against Supabase "Arca-base" by hand.
begin;

-- Tables ------------------------------------------------------------------------------------------------------------------

-- The pair adds no rule to policies: it is what lets a claim name a policy of its own organization only.
create unique index policies_id_org_idx on public.policies(id, org_id);

create table public.insurance_claims (
  id uuid primary key,
  org_id uuid not null references public.organizations(id) on delete restrict,
  state text not null check (state in ('draft','submitted','acknowledged','circumstance_noted','triage','info_requested','coverage_review',
    'investigation','decision_pending','accepted','partial','denied','response_active','settlement_agreed','payment_pending','resolved',
    'closed','reopened','withdrawn')),
  config_version text not null check (length(config_version) > 0),
  revision integer not null check (revision > 0),
  firm_revision integer not null check (firm_revision > 0),
  created_by uuid not null,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  report jsonb not null check (jsonb_typeof(report) = 'object'),
  case_seq bigint unique check (case_seq > 0),
  case_number text unique check (case_number ~ '^ARCA-CLM-[0-9]{4}-[0-9]{6,}$'),
  reported_at timestamptz,
  policy_id uuid,
  policy_number text,
  policy_effective_from date,
  policy_effective_to date,
  policy_limit_cents bigint check (policy_limit_cents > 0),
  insured_name text,
  days_since_awareness integer check (days_since_awareness >= 0),
  late_notice boolean not null,
  out_of_period boolean not null,
  reporting_ends_on date,
  converted_at timestamptz,
  urgent boolean not null,
  on_hold_since timestamptz,
  assigned_to uuid,
  confirmed_category text,
  narrative jsonb not null check (jsonb_typeof(narrative) = 'object'),
  coverage jsonb not null check (jsonb_typeof(coverage) = 'object'),
  reserve_cents bigint check (reserve_cents >= 0),
  investigation jsonb not null check (jsonb_typeof(investigation) = 'object'),
  response jsonb not null check (jsonb_typeof(response) = 'object'),
  settlement jsonb check (jsonb_typeof(settlement) = 'object'),
  payable jsonb check (jsonb_typeof(payable) = 'object'),
  outcome text,
  loss_lessons text,
  resolved_at timestamptz,
  closed_at timestamptz,
  closes_on date,
  review_reason text,
  review_requested_at timestamptz,
  human_contact_due_at timestamptz,
  coverage_due_at timestamptz,
  coverage_paused_at timestamptz,
  last_update_at timestamptz not null,
  -- There is no payment behind these, and until a carrier exists nothing may say there was one.
  disbursement_enabled boolean not null default false check (not disbursement_enabled),
  payment_executed boolean not null default false check (not payment_executed),
  constraint insurance_claims_policy_fk foreign key (policy_id, org_id) references public.policies(id, org_id) on delete restrict,
  -- The number, the moment and the policy of a report are set together when it is sent; one withdrawn before that never has them.
  constraint insurance_claims_sealed_together check (num_nulls(case_seq, case_number, reported_at, policy_id, policy_number,
    policy_effective_from, policy_effective_to, policy_limit_cents, insured_name, days_since_awareness, reporting_ends_on) in (0, 11)),
  constraint insurance_claims_numbered_once_sent check ((case_seq is null) = (state = 'draft') or state = 'withdrawn')
);
create index insurance_claims_org_idx on public.insurance_claims(org_id, created_at desc, id desc);

-- The last case number given. A row and not a sequence: a submission that is refused after taking its number gives it back.
create table public.insurance_claim_counter (
  only_row boolean primary key default true check (only_row),
  last bigint not null check (last >= 0)
);
insert into public.insurance_claim_counter (last) values (0);

-- The moves a claim can make: the rows of CLAIM_MOVES (apps/api/src/claims/machine.ts), which a test compares with these. `handler` is
-- the handler assigned to the claim, or any lead.
create table public.insurance_claim_transitions (
  from_state text not null,
  to_state text not null,
  actor_type text not null check (actor_type in ('insured','operations','system')),
  role text check (role in ('handler','lead')),
  note_required boolean not null,
  primary key (from_state, to_state, actor_type),
  constraint claim_move_role check ((actor_type = 'operations') = (role is not null))
);
insert into public.insurance_claim_transitions (from_state, to_state, actor_type, role, note_required) values
  ('draft', 'submitted', 'insured', null, false),
  ('draft', 'circumstance_noted', 'insured', null, false),
  ('submitted', 'acknowledged', 'system', null, false),
  ('acknowledged', 'triage', 'system', null, false),
  ('circumstance_noted', 'submitted', 'insured', null, false),
  ('circumstance_noted', 'submitted', 'operations', 'handler', false),
  ('circumstance_noted', 'triage', 'operations', 'handler', true),
  ('triage', 'circumstance_noted', 'operations', 'handler', false),
  ('triage', 'info_requested', 'operations', 'handler', false),
  ('coverage_review', 'info_requested', 'operations', 'handler', false),
  ('investigation', 'info_requested', 'operations', 'handler', false),
  ('info_requested', 'triage', 'insured', null, false),
  ('info_requested', 'triage', 'operations', 'handler', true),
  ('triage', 'coverage_review', 'operations', 'handler', false),
  ('coverage_review', 'investigation', 'operations', 'handler', false),
  ('coverage_review', 'decision_pending', 'operations', 'handler', false),
  ('investigation', 'decision_pending', 'operations', 'handler', false),
  ('decision_pending', 'accepted', 'operations', 'lead', false),
  ('decision_pending', 'partial', 'operations', 'lead', false),
  ('decision_pending', 'denied', 'operations', 'lead', false),
  ('decision_pending', 'coverage_review', 'operations', 'lead', true),
  ('accepted', 'response_active', 'operations', 'handler', false),
  ('partial', 'response_active', 'operations', 'handler', false),
  ('response_active', 'settlement_agreed', 'operations', 'handler', false),
  ('settlement_agreed', 'payment_pending', 'operations', 'handler', false),
  ('payment_pending', 'resolved', 'operations', 'handler', false),
  ('settlement_agreed', 'response_active', 'operations', 'lead', true),
  ('payment_pending', 'response_active', 'operations', 'lead', true),
  ('denied', 'closed', 'system', null, false),
  ('resolved', 'closed', 'system', null, false),
  ('denied', 'triage', 'insured', null, false),
  ('closed', 'reopened', 'operations', 'lead', true),
  ('resolved', 'reopened', 'operations', 'lead', true),
  ('denied', 'reopened', 'operations', 'lead', true),
  ('reopened', 'triage', 'system', null, false),
  ('draft', 'withdrawn', 'insured', null, false),
  ('circumstance_noted', 'withdrawn', 'insured', null, false),
  ('submitted', 'withdrawn', 'insured', null, false),
  ('acknowledged', 'withdrawn', 'insured', null, false),
  ('triage', 'withdrawn', 'insured', null, false),
  ('info_requested', 'withdrawn', 'insured', null, false),
  ('coverage_review', 'withdrawn', 'insured', null, false),
  ('investigation', 'withdrawn', 'insured', null, false);

-- Every move, with who made it. Only ever added to. On a decision, the database says whether one person proposed and approved it.
create table public.claim_transition_log (
  seq bigint generated always as identity primary key,
  claim_id uuid not null references public.insurance_claims(id) on delete restrict,
  from_state text,
  to_state text not null,
  actor_type text not null check (actor_type in ('insured','operations','system')),
  actor_id uuid,
  at timestamptz not null,
  note text,
  proposed_by uuid,
  approved_by uuid,
  self_approved boolean generated always as (proposed_by = approved_by) stored,
  constraint claim_transition_actor check ((actor_type = 'system') = (actor_id is null)),
  constraint claim_transition_decision check ((proposed_by is null) = (approved_by is null))
);
create index claim_transition_log_claim_idx on public.claim_transition_log(claim_id, seq);

create table public.insurance_claim_proposals (
  id uuid primary key,
  seq bigint generated always as identity unique,
  claim_id uuid not null references public.insurance_claims(id) on delete restrict,
  result text not null check (result in ('accepted','partial','denied')),
  reason text not null check (length(reason) > 0),
  message text not null check (length(message) > 0),
  proposed_by uuid not null,
  proposed_at timestamptz not null,
  status text not null default 'open' check (status in ('open','approved','returned')),
  reviewed_by uuid,
  reviewed_at timestamptz,
  review_note text,
  self_approved boolean not null generated always as (status = 'approved' and reviewed_by = proposed_by) stored,
  constraint claim_proposal_reviewed check ((status = 'open') = (reviewed_by is null) and (status = 'open') = (reviewed_at is null))
);
create index insurance_claim_proposals_claim_idx on public.insurance_claim_proposals(claim_id, seq);
create unique index insurance_claim_proposals_open_idx on public.insurance_claim_proposals(claim_id) where status = 'open';

create table public.insurance_claim_info_requests (
  id uuid primary key,
  seq bigint generated always as identity unique,
  claim_id uuid not null references public.insurance_claims(id) on delete restrict,
  requested_by uuid not null,
  requested_at timestamptz not null,
  due_date date not null,
  status text not null default 'open' check (status in ('open','answered','closed')),
  closed_at timestamptz,
  closed_by uuid,
  constraint claim_info_request_closed check ((status = 'open') = (closed_at is null))
);
create index insurance_claim_info_requests_claim_idx on public.insurance_claim_info_requests(claim_id, seq);
create unique index insurance_claim_info_requests_open_idx on public.insurance_claim_info_requests(claim_id) where status = 'open';

create table public.insurance_claim_info_items (
  id uuid primary key,
  request_id uuid not null references public.insurance_claim_info_requests(id) on delete restrict,
  position integer not null check (position >= 0),
  kind text not null check (kind in ('answer','document')),
  prompt text not null check (length(prompt) > 0),
  answer text,
  unique (request_id, position)
);

create table public.insurance_claim_documents (
  id uuid primary key,
  seq bigint generated always as identity unique,
  claim_id uuid not null references public.insurance_claims(id) on delete restrict,
  purpose text not null check (purpose in ('demand','info')),
  item_id uuid references public.insurance_claim_info_items(id) on delete restrict,
  name text not null check (length(name) between 1 and 255),
  content_type text not null check (length(content_type) > 0),
  size_bytes bigint not null check (size_bytes > 0),
  object_path text not null unique check (length(object_path) > 0),
  uploaded_at timestamptz not null,
  uploaded_by uuid not null,
  uploaded_by_type text not null check (uploaded_by_type in ('insured','operations')),
  purged_at timestamptz,
  constraint claim_document_item check ((purpose = 'info') = (item_id is not null))
);
create index insurance_claim_documents_claim_idx on public.insurance_claim_documents(claim_id, seq);
create index insurance_claim_documents_item_idx on public.insurance_claim_documents(item_id) where item_id is not null;

-- Every link given to a document. No foreign key to it: one taken out of a draft leaves, and who opened it stays.
create table public.insurance_claim_document_access (
  id uuid primary key,
  claim_id uuid not null references public.insurance_claims(id) on delete restrict,
  document_id uuid not null,
  user_id uuid not null,
  actor_type text not null check (actor_type in ('insured','operations')),
  at timestamptz not null
);
create index insurance_claim_document_access_claim_idx on public.insurance_claim_document_access(claim_id, at);

-- Work on a claim that is not a move. Internal: never written to audit_log, which the firm reads as its activity.
create table public.insurance_claim_events (
  id uuid primary key,
  seq bigint generated always as identity unique,
  claim_id uuid not null references public.insurance_claims(id) on delete restrict,
  at timestamptz not null,
  kind text not null check (length(kind) > 0),
  actor_id uuid,
  text text,
  data jsonb not null check (jsonb_typeof(data) = 'object')
);
create index insurance_claim_events_claim_idx on public.insurance_claim_events(claim_id, seq);

-- ARCA's roles over claims, several per person. granted_by is null when a script grants it.
create table public.arca_ops_roles (
  user_id uuid not null,
  role text not null check (role in ('claims_handler','claims_lead','underwriter')),
  granted_by uuid,
  created_at timestamptz not null,
  primary key (user_id, role)
);

-- org_id is the firm's on a notice to the firm, and null on one to ARCA.
create table public.claim_notifications (
  id uuid primary key,
  user_id uuid not null,
  org_id uuid references public.organizations(id) on delete restrict,
  claim_id uuid not null references public.insurance_claims(id) on delete restrict,
  kind text not null check (length(kind) > 0),
  clock text,
  due_date date,
  created_at timestamptz not null,
  read_at timestamptz,
  dedupe_key text not null unique
);
create index claim_notifications_user_idx on public.claim_notifications(user_id, created_at desc, id desc);

create table public.claim_email_outbox (
  id uuid primary key,
  claim_id uuid not null references public.insurance_claims(id) on delete restrict,
  to_address text not null check (length(to_address) > 0),
  kind text not null check (length(kind) > 0),
  due_date date,
  dedupe_key text not null unique,
  created_at timestamptz not null,
  attempts integer not null default 0 check (attempts >= 0),
  next_attempt_at timestamptz not null,
  sent_at timestamptz,
  failed_at timestamptz
);
create index claim_email_outbox_due_idx on public.claim_email_outbox(next_attempt_at) where sent_at is null and failed_at is null;

create table public.insurance_claim_settings (
  org_id uuid primary key references public.organizations(id) on delete restrict,
  notify_admins boolean not null,
  updated_at timestamptz not null
);

-- Guards: they hold for the owner of the tables too ------------------------------------------------------------------------

create function public.guard_insurance_claim() returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  if tg_op = 'DELETE' then raise exception 'Insurance claims are never deleted'; end if;
  if tg_op = 'INSERT' then
    if new.state <> 'draft' then raise exception 'webapp_invalid:claim' using errcode = 'P0001'; end if;
    return new;
  end if;
  if new.state <> old.state and not exists (select 1 from public.insurance_claim_transitions
    where from_state = old.state and to_state = new.state) then
    raise exception 'A claim does not move from % to %', old.state, new.state;
  end if;
  if (new.id, new.org_id, new.config_version, new.created_by, new.created_at)
      is distinct from (old.id, old.org_id, old.config_version, old.created_by, old.created_at)
    or (old.case_seq is not null
      and (new.case_seq, new.case_number, new.reported_at) is distinct from (old.case_seq, old.case_number, old.reported_at)) then
    raise exception 'A claim keeps its identity, its number and the moment it was reported';
  end if;
  return new;
end;
$$;
create trigger insurance_claims_guard before insert or update or delete on public.insurance_claims
  for each row execute function public.guard_insurance_claim();

create function public.guard_claim_history() returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  raise exception '% keeps its history', tg_table_name;
end;
$$;
create trigger claim_transition_log_append_only before update or delete on public.claim_transition_log
  for each row execute function public.guard_claim_history();
create trigger insurance_claim_events_append_only before update or delete on public.insurance_claim_events
  for each row execute function public.guard_claim_history();
create trigger insurance_claim_document_access_append_only before update or delete on public.insurance_claim_document_access
  for each row execute function public.guard_claim_history();
create trigger insurance_claim_proposals_kept before delete on public.insurance_claim_proposals
  for each row execute function public.guard_claim_history();
create trigger insurance_claim_info_requests_kept before delete on public.insurance_claim_info_requests
  for each row execute function public.guard_claim_history();
create trigger insurance_claim_info_items_kept before delete on public.insurance_claim_info_items
  for each row execute function public.guard_claim_history();

-- A document leaves only with its draft unsent; after that its row only ever learns that the file was purged.
create function public.guard_claim_document() returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  if tg_op = 'DELETE' then
    if exists (select 1 from public.insurance_claims where id = old.claim_id and state = 'draft') then return old; end if;
  elsif old.purged_at is null and (to_jsonb(new) - 'purged_at') = (to_jsonb(old) - 'purged_at') then return new;
  end if;
  raise exception '% keeps its history', tg_table_name;
end;
$$;
create trigger insurance_claim_documents_guard before update or delete on public.insurance_claim_documents
  for each row execute function public.guard_claim_document();

-- Helpers, for the functions below only --------------------------------------------------------------------------------------

-- Anything but true refuses, so a rule that compares with a null fails closed.
create function public.require_claim_rule(p_holds boolean, p_rule text) returns void
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  if p_holds is not true then raise exception 'webapp_refused:claim_move' using errcode = 'P0001', detail = p_rule; end if;
end;
$$;

-- The row is locked, so a role being taken away waits for the change it allowed, and the next one sees it gone.
create function public.holds_ops_role(p_user_id uuid, p_role text) returns boolean
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  perform 1 from public.arca_ops_roles where user_id = p_user_id and role = p_role for share;
  return found;
end;
$$;

create function public.lock_insurance_claim(p_claim_id uuid) returns public.insurance_claims
language plpgsql
set search_path = pg_catalog, public
as $$
declare
  v_claim public.insurance_claims%rowtype;
begin
  select * into v_claim from public.insurance_claims where id = p_claim_id for update;
  if not found then raise exception 'webapp_missing:claim' using errcode = 'P0001'; end if;
  return v_claim;
end;
$$;

-- One whose file was purged from an old draft is no longer there to send.
create function public.claim_has_demand_document(p_claim_id uuid) returns boolean
language sql stable
set search_path = pg_catalog, public
as $$
  select exists (select 1 from public.insurance_claim_documents where claim_id = p_claim_id and purpose = 'demand' and purged_at is null);
$$;

create function public.claim_info_request_json(p_request public.insurance_claim_info_requests) returns jsonb
language sql stable
set search_path = pg_catalog, public
as $$
  select to_jsonb(p_request) || jsonb_build_object('items', coalesce((select jsonb_agg(to_jsonb(i) order by i.position)
    from public.insurance_claim_info_items i where i.request_id = p_request.id), '[]'::jsonb));
$$;

-- A message already stored under its key is skipped, so a repeated run tells nobody twice.
create function public.store_claim_messages(p_claim_id uuid, p_messages jsonb, p_at timestamptz) returns void
language sql
set search_path = pg_catalog, public
as $$
  insert into public.claim_notifications (id, user_id, org_id, claim_id, kind, clock, due_date, created_at, dedupe_key)
  select n.id, n.user_id, n.org_id, p_claim_id, n.kind, n.clock, n.due_date, p_at, n.dedupe_key
  from jsonb_populate_recordset(null::public.claim_notifications, p_messages->'notices') n
  on conflict (dedupe_key) do nothing;
  insert into public.claim_email_outbox (id, claim_id, to_address, kind, due_date, dedupe_key, created_at, next_attempt_at)
  select e.id, p_claim_id, e.to_address, e.kind, e.due_date, e.dedupe_key, p_at, p_at
  from jsonb_populate_recordset(null::public.claim_email_outbox, p_messages->'emails') e
  on conflict (dedupe_key) do nothing;
$$;

-- Writes --------------------------------------------------------------------------------------------------------------------

create function public.create_insurance_claim(p_claim jsonb) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_claim public.insurance_claims%rowtype;
begin
  insert into public.insurance_claims
  select * from jsonb_populate_record(null::public.insurance_claims, p_claim || '{"disbursement_enabled": false, "payment_executed": false}')
  on conflict (id) do nothing returning * into v_claim;
  if not found then raise exception 'webapp_duplicate:claim' using errcode = 'P0001'; end if;
  insert into public.claim_transition_log (claim_id, to_state, actor_type, actor_id, at)
  values (v_claim.id, 'draft', 'insured', v_claim.created_by, v_claim.created_at);
  return to_jsonb(v_claim);
end;
$$;

-- A ClaimChange (apps/api/src/claims/types.ts), whole or not at all. The order of the checks is that of InMemoryClaimsRepository.apply.
create function public.apply_insurance_claim_change(p_change jsonb) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_at timestamptz := (p_change->>'at')::timestamptz;
  v_actor text := p_change->'actor'->>'type';
  v_user uuid := (p_change->'actor'->>'userId')::uuid;
  v_patch jsonb := coalesce(nullif(p_change->'patch', 'null'::jsonb), '{}'::jsonb);
  v_moves jsonb := coalesce(nullif(p_change->'moves', 'null'::jsonb), '[]'::jsonb);
  v_ending jsonb := nullif(p_change->'endRequest', 'null'::jsonb);
  v_asking jsonb := nullif(p_change->'openRequest', 'null'::jsonb);
  v_proposing jsonb := nullif(p_change->'propose', 'null'::jsonb);
  v_review jsonb := nullif(p_change->'review', 'null'::jsonb);
  v_claim public.insurance_claims%rowtype;
  v_open public.insurance_claim_info_requests%rowtype;
  v_proposal public.insurance_claim_proposals%rowtype;
  v_rule public.insurance_claim_transitions%rowtype;
  v_lead boolean;
  v_move jsonb;
  v_mover text;
  v_to text;
  v_state text;
  v_path text[] := '{}';
  v_decides boolean;
  v_open_after boolean;
begin
  v_claim := public.lock_insurance_claim((p_change->>'claimId')::uuid);
  if (p_change->>'revision')::integer is distinct from (case v_actor when 'insured' then v_claim.firm_revision else v_claim.revision end) then
    raise exception 'webapp_conflict:claim_changed' using errcode = 'P0001';
  end if;
  -- A patch that names what only this function sets, or a field that does not exist, would be lost without a word.
  if exists (select 1 from jsonb_object_keys(v_patch) field where not to_jsonb(v_claim) ? field or field in ('id', 'org_id', 'state', 'revision',
    'firm_revision', 'config_version', 'created_by', 'created_at', 'updated_at', 'case_seq', 'case_number', 'reported_at', 'disbursement_enabled',
    'payment_executed')) then
    raise exception 'webapp_invalid:claim_patch' using errcode = 'P0001';
  end if;

  -- Whoever acts for ARCA is a lead, or the handler of the claim, or a handler taking one that nobody has.
  perform public.require_claim_rule(v_actor in ('insured', 'operations', 'system') and (v_actor = 'system') = (v_user is null), 'Unknown actor');
  v_lead := v_actor = 'operations' and public.holds_ops_role(v_user, 'claims_lead');
  if v_actor = 'operations' and not v_lead then
    perform public.require_claim_rule(public.holds_ops_role(v_user, 'claims_handler') and (
      (v_claim.assigned_to = v_user and (not v_patch ? 'assigned_to' or (v_patch->>'assigned_to')::uuid = v_user))
      or (v_claim.assigned_to is null and (v_patch->>'assigned_to')::uuid = v_user)), 'This claim is not theirs');
  end if;

  select * into v_open from public.insurance_claim_info_requests where claim_id = v_claim.id and status = 'open';
  if v_ending is not null then
    perform public.require_claim_rule(v_open.id = (v_ending->>'id')::uuid, 'That request is not open');
    perform public.require_claim_rule((v_ending->>'status' = 'answered') = (v_actor = 'insured'), 'The firm answers and ARCA closes');
    update public.insurance_claim_info_items i set answer = (select a->>'answer' from jsonb_array_elements(v_ending->'answers') a
      where (a->>'itemId')::uuid = i.id limit 1) where i.request_id = v_open.id;
    if v_ending->>'status' = 'answered' then
      perform public.require_claim_rule(not exists (select 1 from public.insurance_claim_info_items i where i.request_id = v_open.id
        and case i.kind when 'answer' then i.answer is null
          else not exists (select 1 from public.insurance_claim_documents d where d.item_id = i.id) end), 'Something asked for is missing');
    end if;
    update public.insurance_claim_info_requests set status = v_ending->>'status', closed_at = v_at, closed_by = v_user where id = v_open.id;
  end if;
  if v_asking is not null then
    perform public.require_claim_rule(v_open.id is null or v_ending is not null, 'A request is already open');
    perform public.require_claim_rule(v_actor = 'operations', 'Only ARCA asks');
    insert into public.insurance_claim_info_requests (id, claim_id, requested_by, requested_at, due_date)
    values ((v_asking->>'id')::uuid, v_claim.id, v_user, v_at, (v_asking->>'due_date')::date);
    insert into public.insurance_claim_info_items (id, request_id, position, kind, prompt)
    select (item->>'id')::uuid, (v_asking->>'id')::uuid, place - 1, item->>'kind', item->>'prompt'
    from jsonb_array_elements(v_asking->'items') with ordinality as asked(item, place);
  end if;

  if v_proposing is not null then
    perform public.require_claim_rule(v_actor = 'operations' and v_claim.state = 'decision_pending', 'Nothing to propose now');
    perform public.require_claim_rule(not exists (select 1 from public.insurance_claim_proposals where claim_id = v_claim.id and status = 'open'),
      'A proposal is already open');
    insert into public.insurance_claim_proposals (id, claim_id, result, reason, message, proposed_by, proposed_at)
    values ((v_proposing->>'id')::uuid, v_claim.id, v_proposing->>'result', v_proposing->>'reason', v_proposing->>'message', v_user, v_at);
  end if;
  if v_review is not null then
    perform public.require_claim_rule(v_lead, 'Only a lead decides');
    update public.insurance_claim_proposals set status = v_review->>'status', reviewed_by = v_user, reviewed_at = v_at, review_note = v_review->>'note'
    where id = (v_review->>'proposalId')::uuid and claim_id = v_claim.id and status = 'open' returning * into v_proposal;
    perform public.require_claim_rule(found, 'That proposal is not open');
  end if;

  v_state := v_claim.state;
  for v_move in select step from jsonb_array_elements(v_moves) with ordinality as moves(step, place) order by place loop
    v_to := v_move->>'to';
    v_mover := case v_move->>'by' when 'system' then 'system' else v_actor end;
    select * into v_rule from public.insurance_claim_transitions where from_state = v_state and to_state = v_to and actor_type = v_mover;
    perform public.require_claim_rule(found, v_state || ' > ' || v_to);
    perform public.require_claim_rule(v_rule.role is distinct from 'lead' or v_lead, 'Only a lead makes this move');
    perform public.require_claim_rule(not v_rule.note_required or v_move->>'note' ~ '\S', 'This move needs a note');
    v_decides := v_to in ('accepted', 'partial', 'denied');
    perform public.require_claim_rule(not v_decides or (v_proposal.status = 'approved' and v_proposal.result = v_to),
      'A decision needs its approved proposal');
    if v_state = 'draft' and v_to in ('submitted', 'circumstance_noted') then
      -- The number and the moment of the report, once and for ever. The counter's row is held until this transaction ends.
      perform public.require_claim_rule(v_patch->>'policy_id' <> '' and v_patch->>'policy_number' <> '' and v_patch->>'insured_name' <> ''
        and jsonb_typeof(v_patch->'report') = 'object', 'A report is sealed with its policy');
      perform public.require_claim_rule((v_patch->'report'->'demand'->>'exists')::boolean is not true or public.claim_has_demand_document(v_claim.id),
        'The demand has no document');
      -- Held until this transaction ends, so approving the deletion of the organization waits for the claim and then sees it.
      perform 1 from public.organizations where id = v_claim.org_id and deleted_at is null for share;
      perform public.require_claim_rule(found, 'The organization was deleted');
      -- Supabase refuses, from its Data API, an UPDATE with no WHERE, even one of a single row.
      update public.insurance_claim_counter set last = last + 1 where only_row returning last into v_claim.case_seq;
      v_claim.case_number := format('ARCA-CLM-%s-%s', to_char(v_at at time zone 'America/New_York', 'YYYY'),
        lpad(v_claim.case_seq::text, greatest(6, length(v_claim.case_seq::text)), '0'));
      v_claim.reported_at := v_at;
    elsif v_state = 'circumstance_noted' and v_to = 'submitted' then
      perform public.require_claim_rule(public.claim_has_demand_document(v_claim.id), 'The demand has no document');
    elsif v_to = 'reopened' then
      -- As when it was sent: a deleted organization can answer nothing, so none of its claims opens again.
      perform 1 from public.organizations where id = v_claim.org_id and deleted_at is null for share;
      perform public.require_claim_rule(found, 'The organization was deleted');
    end if;
    insert into public.claim_transition_log (claim_id, from_state, to_state, actor_type, actor_id, at, note, proposed_by, approved_by)
    values (v_claim.id, v_state, v_to, v_mover, case when v_mover <> 'system' then v_user end, v_at, v_move->>'note',
      case when v_decides then v_proposal.proposed_by end, case when v_decides then v_proposal.reviewed_by end);
    v_path := v_path || v_to;
    v_state := v_to;
  end loop;
  perform public.require_claim_rule(v_proposal.status is distinct from 'approved' or v_state = v_proposal.result, 'An approval moves to its own result');
  v_open_after := v_asking is not null or (v_open.id is not null and v_ending is null);
  perform public.require_claim_rule((v_state = 'info_requested') = v_open_after or (v_open_after and v_state = 'response_active')
    or v_state = 'withdrawn', 'The state and the open request do not match');
  -- A withdrawn claim asks for nothing any more.
  if v_state = 'withdrawn' then
    update public.insurance_claim_info_requests set status = 'closed', closed_at = v_at, closed_by = v_user where claim_id = v_claim.id and status = 'open';
  end if;

  v_claim := jsonb_populate_record(v_claim, v_patch);
  if (p_change->>'keepRevision')::boolean is not true then
    v_claim.revision := v_claim.revision + 1;
    if v_path <> '{}' or v_patch ? 'report' or v_asking is not null or v_ending is not null then v_claim.firm_revision := v_claim.firm_revision + 1; end if;
  end if;
  -- With the first move, everything else; then the other moves one by one, so the guard of the table sees each of them.
  update public.insurance_claims c set state = coalesce(v_path[1], c.state), revision = v_claim.revision, firm_revision = v_claim.firm_revision,
    updated_at = v_at, case_seq = v_claim.case_seq, case_number = v_claim.case_number, reported_at = v_claim.reported_at, report = v_claim.report,
    policy_id = v_claim.policy_id, policy_number = v_claim.policy_number, policy_effective_from = v_claim.policy_effective_from,
    policy_effective_to = v_claim.policy_effective_to, policy_limit_cents = v_claim.policy_limit_cents, insured_name = v_claim.insured_name,
    days_since_awareness = v_claim.days_since_awareness, late_notice = v_claim.late_notice, out_of_period = v_claim.out_of_period,
    reporting_ends_on = v_claim.reporting_ends_on, converted_at = v_claim.converted_at, urgent = v_claim.urgent, on_hold_since = v_claim.on_hold_since,
    assigned_to = v_claim.assigned_to, confirmed_category = v_claim.confirmed_category, narrative = v_claim.narrative, coverage = v_claim.coverage,
    reserve_cents = v_claim.reserve_cents, investigation = v_claim.investigation, response = v_claim.response, settlement = v_claim.settlement,
    payable = v_claim.payable, outcome = v_claim.outcome, loss_lessons = v_claim.loss_lessons, resolved_at = v_claim.resolved_at,
    closed_at = v_claim.closed_at, closes_on = v_claim.closes_on, review_reason = v_claim.review_reason,
    review_requested_at = v_claim.review_requested_at, human_contact_due_at = v_claim.human_contact_due_at, coverage_due_at = v_claim.coverage_due_at,
    coverage_paused_at = v_claim.coverage_paused_at, last_update_at = v_claim.last_update_at
  where c.id = v_claim.id;
  foreach v_to in array v_path[2:] loop
    update public.insurance_claims set state = v_to where id = v_claim.id;
  end loop;

  insert into public.insurance_claim_events (id, claim_id, at, kind, actor_id, text, data)
  select (event->>'id')::uuid, v_claim.id, v_at, event->>'kind', v_user, event->>'text', event->'data'
  from jsonb_array_elements(coalesce(nullif(p_change->'events', 'null'::jsonb), '[]'::jsonb)) with ordinality as done(event, place) order by place;
  if nullif(p_change->'messages', 'null'::jsonb) is not null then
    perform public.store_claim_messages(v_claim.id, p_change->'messages', v_at);
  end if;
  return (select to_jsonb(c) from public.insurance_claims c where c.id = v_claim.id);
end;
$$;

-- The claim is locked while its documents are counted, so two uploads at once cannot both be the last one. Of a demand, the firm's files of
-- its report, the firm's since it was sent and ARCA's count apart; p_limit is that of the set this document joins. In a request, one more
-- file of an item leaves a place for each document still missing: nothing sent can be taken back to make room.
create function public.add_insurance_claim_document(p_document jsonb, p_limit integer) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_document public.insurance_claim_documents%rowtype := jsonb_populate_record(null::public.insurance_claim_documents, p_document);
  v_claim public.insurance_claims%rowtype := public.lock_insurance_claim((p_document->>'claim_id')::uuid);
  v_request uuid;
  v_count integer;
begin
  if v_document.purpose = 'demand' then
    perform public.require_claim_rule(v_document.item_id is null and v_claim.state not in ('withdrawn', 'closed'), 'This claim takes no demand document now');
    select count(*) into v_count from public.insurance_claim_documents where claim_id = v_claim.id and purpose = 'demand'
      and uploaded_by_type = v_document.uploaded_by_type
      and (uploaded_by_type = 'operations' or v_claim.reported_at is null or uploaded_at > v_claim.reported_at);
  else
    select r.id into v_request from public.insurance_claim_info_requests r join public.insurance_claim_info_items i on i.request_id = r.id
    where r.claim_id = v_claim.id and r.status = 'open' and i.id = v_document.item_id and i.kind = 'document';
    perform public.require_claim_rule(found, 'Nothing asks for this document');
    select count(*) into v_count from public.insurance_claim_documents d join public.insurance_claim_info_items i on i.id = d.item_id
    where i.request_id = v_request;
    if exists (select 1 from public.insurance_claim_documents where item_id = v_document.item_id) then
      select v_count + count(*) into v_count from public.insurance_claim_info_items i where i.request_id = v_request and i.kind = 'document'
        and not exists (select 1 from public.insurance_claim_documents d where d.item_id = i.id);
    end if;
  end if;
  if v_count >= p_limit then raise exception 'webapp_conflict:claim_document_limit' using errcode = 'P0001'; end if;
  insert into public.insurance_claim_documents (id, claim_id, purpose, item_id, name, content_type, size_bytes, object_path, uploaded_at,
    uploaded_by, uploaded_by_type, purged_at)
  values (v_document.id, v_document.claim_id, v_document.purpose, v_document.item_id, v_document.name, v_document.content_type,
    v_document.size_bytes, v_document.object_path, v_document.uploaded_at, v_document.uploaded_by, v_document.uploaded_by_type, v_document.purged_at)
  returning * into v_document;
  return to_jsonb(v_document);
end;
$$;

-- The row it removed, or null when there was none.
create function public.remove_draft_claim_document(p_claim_id uuid, p_document_id uuid) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_state text;
  v_document public.insurance_claim_documents%rowtype;
begin
  select state into v_state from public.insurance_claims where id = p_claim_id for update;
  select * into v_document from public.insurance_claim_documents where id = p_document_id and claim_id = p_claim_id;
  if not found then return null; end if;
  perform public.require_claim_rule(v_state = 'draft', 'A document leaves only while the claim is a draft');
  delete from public.insurance_claim_documents where id = p_document_id;
  return to_jsonb(v_document);
end;
$$;

create function public.log_claim_document_access(p_access jsonb) returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  insert into public.insurance_claim_document_access (id, claim_id, document_id, user_id, actor_type, at)
  select a.id, a.claim_id, a.document_id, a.user_id, a.actor_type, a.at
  from jsonb_populate_record(null::public.insurance_claim_document_access, p_access) a
  join public.insurance_claim_documents d on d.id = a.document_id and d.claim_id = a.claim_id;
  if not found then raise exception 'webapp_missing:document' using errcode = 'P0001'; end if;
end;
$$;

create function public.mark_claim_document_purged(p_document_id uuid, p_at timestamptz) returns void
language sql
security definer
set search_path = pg_catalog, public
as $$
  update public.insurance_claim_documents set purged_at = p_at where id = p_document_id and purged_at is null;
$$;

create function public.enqueue_claim_messages(p_claim_id uuid, p_messages jsonb, p_at timestamptz) returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if not exists (select 1 from public.insurance_claims where id = p_claim_id) then raise exception 'webapp_missing:claim' using errcode = 'P0001'; end if;
  perform public.store_claim_messages(p_claim_id, p_messages, p_at);
end;
$$;

-- Due emails for one caller until p_until. A row another caller is leasing is skipped, not waited for.
create function public.lease_claim_emails(p_now timestamptz, p_until timestamptz, p_limit integer) returns jsonb
language sql
security definer
set search_path = pg_catalog, public
as $$
  with due as (
    select id, next_attempt_at as due_at from public.claim_email_outbox where sent_at is null and failed_at is null and next_attempt_at <= p_now
    order by next_attempt_at, created_at, id limit p_limit for update skip locked
  ), leased as (
    update public.claim_email_outbox e set attempts = e.attempts + 1, next_attempt_at = p_until from due where e.id = due.id
    returning e.*, due.due_at
  )
  select coalesce(jsonb_agg(to_jsonb(l) || jsonb_build_object('case_number', c.case_number) order by l.due_at, l.created_at, l.id), '[]'::jsonb)
  from leased l join public.insurance_claims c on c.id = l.claim_id;
$$;

create function public.settle_claim_email(p_id uuid, p_sent_at timestamptz, p_retry_at timestamptz, p_failed_at timestamptz) returns void
language sql
security definer
set search_path = pg_catalog, public
as $$
  update public.claim_email_outbox set sent_at = p_sent_at, next_attempt_at = coalesce(p_retry_at, next_attempt_at),
    failed_at = coalesce(p_failed_at, failed_at) where id = p_id and sent_at is null;
$$;

-- With p_up_to, every one of the person's up to that moment; without it, those of p_ids that are theirs.
create function public.read_claim_notices(p_user_id uuid, p_ids jsonb, p_up_to timestamptz, p_at timestamptz) returns void
language sql
security definer
set search_path = pg_catalog, public
as $$
  update public.claim_notifications set read_at = p_at where user_id = p_user_id and read_at is null
    and (created_at <= p_up_to or p_ids ? id::text);
$$;

create function public.set_insurance_claim_settings(p_org_id uuid, p_notify_admins boolean, p_at timestamptz) returns void
language sql
security definer
set search_path = pg_catalog, public
as $$
  insert into public.insurance_claim_settings (org_id, notify_admins, updated_at) values (p_org_id, p_notify_admins, p_at)
  on conflict (org_id) do update set notify_admins = excluded.notify_admins, updated_at = excluded.updated_at;
$$;

-- As grant_platform_admin: audited in the same step, with no organization, and false when it changed nothing.
create function public.grant_ops_role(p_user_id uuid, p_role text, p_granted_by uuid, p_audit jsonb, p_at timestamptz) returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  insert into public.arca_ops_roles (user_id, role, granted_by, created_at) values (p_user_id, p_role, p_granted_by, p_at)
  on conflict (user_id, role) do nothing;
  if not found then return false; end if;
  perform public.append_audit(p_audit, null, 'ops_role.granted', p_user_id::text, jsonb_build_object('role', p_role), p_at);
  return true;
end;
$$;

create function public.revoke_ops_role(p_user_id uuid, p_role text, p_audit jsonb, p_at timestamptz) returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  delete from public.arca_ops_roles where user_id = p_user_id and role = p_role;
  if not found then return false; end if;
  perform public.append_audit(p_audit, null, 'ops_role.revoked', p_user_id::text, jsonb_build_object('role', p_role), p_at);
  return true;
end;
$$;

-- Reads the Data API cannot express. Each answers one jsonb value, seen at one moment and never cut at PostgREST's 1000 rows. --------

create function public.read_insurance_claim(p_claim_id uuid) returns jsonb
language sql stable
security definer
set search_path = pg_catalog, public
as $$
  select jsonb_build_object('claim', to_jsonb(c),
    'documents', coalesce((select jsonb_agg(to_jsonb(d) order by d.seq) from public.insurance_claim_documents d where d.claim_id = c.id), '[]'::jsonb),
    'requests', coalesce((select jsonb_agg(public.claim_info_request_json(r) order by r.seq) from public.insurance_claim_info_requests r
      where r.claim_id = c.id), '[]'::jsonb),
    'proposals', coalesce((select jsonb_agg(to_jsonb(p) order by p.seq) from public.insurance_claim_proposals p where p.claim_id = c.id), '[]'::jsonb),
    'events', coalesce((select jsonb_agg(to_jsonb(e) order by e.seq) from public.insurance_claim_events e where e.claim_id = c.id), '[]'::jsonb),
    'transitions', coalesce((select jsonb_agg(to_jsonb(t) order by t.seq) from public.claim_transition_log t where t.claim_id = c.id), '[]'::jsonb))
  from public.insurance_claims c where c.id = p_claim_id;
$$;

create function public.list_org_insurance_claims(p_org_id uuid) returns jsonb
language sql stable
security definer
set search_path = pg_catalog, public
as $$
  select coalesce(jsonb_agg(jsonb_build_object('claim', to_jsonb(c), 'openRequest', (select public.claim_info_request_json(r)
    from public.insurance_claim_info_requests r where r.claim_id = c.id and r.status = 'open')) order by c.created_at desc, c.id desc), '[]'::jsonb)
  from public.insurance_claims c where c.org_id = p_org_id;
$$;

create function public.open_claim_info_requests() returns jsonb
language sql stable
security definer
set search_path = pg_catalog, public
as $$
  select coalesce(jsonb_agg(public.claim_info_request_json(r) order by r.seq), '[]'::jsonb)
  from public.insurance_claim_info_requests r where r.status = 'open';
$$;

-- The period runs from the later of two ends, the claim's and its policy's; in a draft, from the last time somebody wrote it or added a file.
create function public.claim_documents_to_purge(p_before timestamptz, p_limit integer) returns jsonb
language sql stable
security definer
set search_path = pg_catalog, public
as $$
  select coalesce(jsonb_agg(jsonb_build_object('document', to_jsonb(d), 'claim', to_jsonb(c)) order by page.ended_at, d.uploaded_at, d.seq), '[]'::jsonb)
  from (select due.id, coalesce(ended.closed_at, ended.updated_at) as ended_at
    from public.insurance_claim_documents due join public.insurance_claims ended on ended.id = due.claim_id
    where due.purged_at is null and case when ended.state = 'draft'
      then ended.updated_at < p_before and not exists (select 1 from public.insurance_claim_documents late
        where late.claim_id = ended.id and late.uploaded_at >= p_before)
      else ended.state in ('closed', 'withdrawn') and ended.closed_at < p_before
        and (ended.policy_effective_to is null or ended.policy_effective_to < (p_before at time zone 'America/New_York')::date) end
    order by ended_at, due.uploaded_at, due.seq limit p_limit) page
  join public.insurance_claim_documents d on d.id = page.id join public.insurance_claims c on c.id = d.claim_id;
$$;

-- Only what the person may still see: a firm's while they belong to it and it is not deleted, ARCA's while they handle claims or lead them.
create function public.list_claim_notices(p_user_id uuid, p_limit integer) returns jsonb
language sql stable
security definer
set search_path = pg_catalog, public
as $$
  with seen as (
    select n.* from public.claim_notifications n where n.user_id = p_user_id and case when n.org_id is null
      then exists (select 1 from public.arca_ops_roles r where r.user_id = p_user_id and r.role in ('claims_handler', 'claims_lead'))
      else exists (select 1 from public.memberships m join public.organizations o on o.id = m.org_id
        where m.user_id = p_user_id and m.org_id = n.org_id and o.deleted_at is null) end
  )
  select jsonb_build_object(
    'unread', (select count(*) from seen where read_at is null),
    'notices', coalesce((select jsonb_agg(to_jsonb(page) order by page.created_at desc, page.id desc) from (
      select s.*, c.case_number from seen s join public.insurance_claims c on c.id = s.claim_id
      order by s.created_at desc, s.id desc limit p_limit) page), '[]'::jsonb));
$$;

-- Row Level Security and grants ----------------------------------------------------------------------------------------------

-- As in 20261118000000_real_accounts_billing.sql, and an organization with an insurance claim open is not deleted. The API asks before
-- it gets here; this closes the moment between that question and the deletion. A draft was sent to nobody, so it holds nothing.
create or replace function public.review_deletion_request(p_request_id uuid, p_status text, p_reviewed_by uuid, p_note text, p_audit jsonb,
  p_at timestamptz) returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_request public.deletion_requests%rowtype;
begin
  if p_status not in ('approved','rejected') then raise exception 'webapp_invalid:deletion_review' using errcode = 'P0001'; end if;
  select * into v_request from public.deletion_requests where id = p_request_id for update;
  if not found then raise exception 'webapp_missing:deletion_request' using errcode = 'P0001'; end if;
  if v_request.status <> 'pending' then raise exception 'webapp_conflict:already_reviewed' using errcode = 'P0001'; end if;
  if p_status = 'approved' then
    perform 1 from public.organizations where id = v_request.org_id for update;
    if exists (select 1 from public.insurance_claims where org_id = v_request.org_id and state not in ('draft', 'closed', 'withdrawn')) then
      raise exception 'webapp_conflict:open_claim' using errcode = 'P0001';
    end if;
  end if;
  update public.deletion_requests set status = p_status, reviewed_by = p_reviewed_by, reviewed_at = p_at, review_note = p_note
  where id = p_request_id;
  if p_status = 'approved' then
    update public.organizations set deleted_at = coalesce(deleted_at, p_at) where id = v_request.org_id;
  end if;
  perform public.append_audit(p_audit, v_request.org_id, 'org.deletion_' || p_status, p_request_id::text,
    jsonb_build_object('note', p_note), p_at);
end;
$$;

alter table public.insurance_claims enable row level security;
alter table public.insurance_claim_counter enable row level security;
alter table public.insurance_claim_transitions enable row level security;
alter table public.claim_transition_log enable row level security;
alter table public.insurance_claim_proposals enable row level security;
alter table public.insurance_claim_info_requests enable row level security;
alter table public.insurance_claim_info_items enable row level security;
alter table public.insurance_claim_documents enable row level security;
alter table public.insurance_claim_document_access enable row level security;
alter table public.insurance_claim_events enable row level security;
alter table public.arca_ops_roles enable row level security;
alter table public.claim_notifications enable row level security;
alter table public.claim_email_outbox enable row level security;
alter table public.insurance_claim_settings enable row level security;

revoke all on public.insurance_claims, public.insurance_claim_counter, public.insurance_claim_transitions, public.claim_transition_log,
  public.insurance_claim_proposals, public.insurance_claim_info_requests, public.insurance_claim_info_items, public.insurance_claim_documents,
  public.insurance_claim_document_access, public.insurance_claim_events, public.arca_ops_roles, public.claim_notifications,
  public.claim_email_outbox, public.insurance_claim_settings from public, anon, authenticated, service_role;
grant select on public.insurance_claims, public.insurance_claim_counter, public.insurance_claim_transitions, public.claim_transition_log,
  public.insurance_claim_proposals, public.insurance_claim_info_requests, public.insurance_claim_info_items, public.insurance_claim_documents,
  public.insurance_claim_document_access, public.insurance_claim_events, public.arca_ops_roles, public.claim_notifications,
  public.claim_email_outbox, public.insurance_claim_settings to service_role;
-- Supabase gives every new sequence of public to the client roles; an identity is drawn on insert without any right on it.
revoke all on sequence public.claim_transition_log_seq_seq, public.insurance_claim_proposals_seq_seq,
  public.insurance_claim_info_requests_seq_seq, public.insurance_claim_documents_seq_seq, public.insurance_claim_events_seq_seq
  from public, anon, authenticated, service_role;

revoke all on function public.guard_insurance_claim(), public.guard_claim_history(), public.guard_claim_document(),
  public.require_claim_rule(boolean, text), public.holds_ops_role(uuid, text), public.lock_insurance_claim(uuid),
  public.claim_has_demand_document(uuid), public.claim_info_request_json(public.insurance_claim_info_requests),
  public.store_claim_messages(uuid, jsonb, timestamptz) from public, anon, authenticated, service_role;
revoke all on function public.create_insurance_claim(jsonb), public.apply_insurance_claim_change(jsonb),
  public.add_insurance_claim_document(jsonb, integer), public.remove_draft_claim_document(uuid, uuid), public.log_claim_document_access(jsonb),
  public.mark_claim_document_purged(uuid, timestamptz), public.enqueue_claim_messages(uuid, jsonb, timestamptz),
  public.lease_claim_emails(timestamptz, timestamptz, integer), public.settle_claim_email(uuid, timestamptz, timestamptz, timestamptz),
  public.read_claim_notices(uuid, jsonb, timestamptz, timestamptz), public.set_insurance_claim_settings(uuid, boolean, timestamptz),
  public.grant_ops_role(uuid, text, uuid, jsonb, timestamptz), public.revoke_ops_role(uuid, text, jsonb, timestamptz),
  public.read_insurance_claim(uuid), public.list_org_insurance_claims(uuid), public.open_claim_info_requests(),
  public.claim_documents_to_purge(timestamptz, integer), public.list_claim_notices(uuid, integer) from public, anon, authenticated;
grant execute on function public.create_insurance_claim(jsonb), public.apply_insurance_claim_change(jsonb),
  public.add_insurance_claim_document(jsonb, integer), public.remove_draft_claim_document(uuid, uuid), public.log_claim_document_access(jsonb),
  public.mark_claim_document_purged(uuid, timestamptz), public.enqueue_claim_messages(uuid, jsonb, timestamptz),
  public.lease_claim_emails(timestamptz, timestamptz, integer), public.settle_claim_email(uuid, timestamptz, timestamptz, timestamptz),
  public.read_claim_notices(uuid, jsonb, timestamptz, timestamptz), public.set_insurance_claim_settings(uuid, boolean, timestamptz),
  public.grant_ops_role(uuid, text, uuid, jsonb, timestamptz), public.revoke_ops_role(uuid, text, jsonb, timestamptz),
  public.read_insurance_claim(uuid), public.list_org_insurance_claims(uuid), public.open_claim_info_requests(),
  public.claim_documents_to_purge(timestamptz, integer), public.list_claim_notices(uuid, integer) to service_role;

commit;
