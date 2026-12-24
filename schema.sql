-- =====================================================================================
-- eBay Operator Workbench: Supabase database setup
-- Run this whole file once: Supabase dashboard -> SQL Editor -> New query -> paste -> Run.
-- Safe to run again later; it only creates what is missing.
-- Security model: every table is locked by workspace_id with row-level security (RLS).
-- The browser can only touch its own workspace. Anything sensitive (creating users, hunts, billing,
-- webhooks) is done by the Vercel functions with the service-role key, which never reaches the browser.
-- =====================================================================================
create extension if not exists pgcrypto;

-- ---------- Workspaces: one per client. Billing-ready columns live here. ----------
create table if not exists workspaces (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  plan_tier text not null default 'free' check (plan_tier in ('free', 'pro', 'agency')),
  monthly_hunt_quota int not null default 5,
  hunts_used_this_month int not null default 0,
  quota_period_start date not null default (date_trunc('month', now())::date),
  billing_status text not null default 'trialing' check (billing_status in ('trialing', 'active', 'past_due', 'canceled')),
  stripe_customer_id text,
  created_at timestamptz not null default now()
);

-- ---------- Users: one profile per sign-in (the sign-in itself lives in Supabase Auth) ----------
create table if not exists users (
  id uuid primary key references auth.users (id) on delete cascade,
  workspace_id uuid not null references workspaces (id) on delete cascade,
  email text not null,
  role text not null check (role in ('owner', 'operator', 'client')),
  disabled boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists users_workspace_idx on users (workspace_id);

-- Helper: the workspace of whoever is signed in (empty if disabled). RLS policies below use it.
create or replace function current_workspace() returns uuid
language sql stable security definer set search_path = public as $$
  select workspace_id from users where id = auth.uid() and not disabled
$$;

-- ---------- Hunts ----------
create table if not exists hunt_runs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces (id) on delete cascade,
  started_by uuid references users (id),
  market text not null, niche text not null, batch_size int not null, seeds text[] not null default '{}',
  status text not null default 'running' check (status in ('running', 'completed', 'failed')),
  metrics jsonb not null default '{}', created_at timestamptz not null default now(), finished_at timestamptz
);
create index if not exists hunt_runs_ws_idx on hunt_runs (workspace_id, created_at desc);

-- Every search phrase already swept, so the next hunt tries new ones.
create table if not exists hunt_queries (
  id bigint generated always as identity primary key,
  workspace_id uuid not null references workspaces (id) on delete cascade,
  run_id uuid references hunt_runs (id) on delete set null,
  market text not null, query text not null, passed boolean not null default false, reasons text[] not null default '{}',
  created_at timestamptz not null default now()
);
create index if not exists hunt_queries_ws_idx on hunt_queries (workspace_id, market);

-- ---------- SKUs: the verified listings the team reviews ----------
create table if not exists skus (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces (id) on delete cascade,
  run_id uuid references hunt_runs (id) on delete set null,
  market text not null check (market in ('UK', 'US', 'AU')),
  niche text not null, query text not null,
  item_id text not null, exact_title text not null, seller_id text, brand text,
  sold30d int, listing_sold30d int, active_count int, str numeric(6, 1),
  avg_price numeric(10, 2), avg_delivery numeric(10, 2), watchers int,
  unique_sellers int, top_seller_share numeric(5, 1), listing_age_days int, item_specifics jsonb not null default '{}',
  revenue numeric(10, 2), ebay_fees numeric(10, 2), ad_fee numeric(10, 2), max_landed_cost numeric(10, 2), margin_at_max numeric(5, 1),
  checks jsonb not null default '[]',
  verdict text not null check (verdict in ('LIST IT', 'TEST SMALL', 'DO NOT LIST')),
  stage text not null default 'review' check (stage in ('review', 'approved', 'listed', 'closed', 'rejected')),
  ad_rate numeric(5, 2) not null default 5,
  total_cost numeric(10, 2), margin numeric(5, 1),                       -- filled in by the team once a supplier cost is known
  assigned_to uuid references users (id),
  listed_item_id text, buy_cost numeric(10, 2), listed_at timestamptz,   -- order tracker
  evidence jsonb not null default '[]',                                    -- screenshot paths in Supabase Storage
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  unique (workspace_id, market, item_id)
);
alter table skus add column if not exists risk_scan jsonb not null default '{}';   -- claim words found by the hunt, shown in the drawer
create index if not exists skus_ws_idx on skus (workspace_id, stage, created_at desc);

create table if not exists pipeline_notes (
  id bigint generated always as identity primary key,
  workspace_id uuid not null references workspaces (id) on delete cascade,
  sku_id uuid not null references skus (id) on delete cascade,
  author_id uuid not null references users (id), author_email text not null,
  body text not null check (char_length(body) between 1 and 2000), created_at timestamptz not null default now()
);
create index if not exists notes_sku_idx on pipeline_notes (sku_id, created_at);

-- Append-only activity record. Nobody can edit or delete a row (a trigger below blocks it, even for the server).
create table if not exists audit_logs (
  id bigint generated always as identity primary key,
  workspace_id uuid not null references workspaces (id) on delete cascade,
  actor_id uuid, actor_email text, sku_id uuid, action text not null, detail jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index if not exists audit_ws_idx on audit_logs (workspace_id, created_at desc);

-- Webhook targets for the Integration Hub. No browser access at all (owner manages them through /api/integrations).
create table if not exists integrations (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces (id) on delete cascade,
  url text not null, secret text not null, events text[] not null default '{}', active boolean not null default true,
  last_status text, last_sent_at timestamptz, created_at timestamptz not null default now()
);

-- ---------- Triggers: automatic audit trail ----------
create or replace function audit_block_changes() returns trigger language plpgsql as $$
begin raise exception 'audit_logs is append-only'; end $$;
drop trigger if exists audit_logs_immutable on audit_logs;
create trigger audit_logs_immutable before update or delete on audit_logs for each row execute function audit_block_changes();

create or replace function audit_sku_change() returns trigger language plpgsql security definer set search_path = public as $$
declare who text;
begin
  select email into who from users where id = auth.uid();
  if tg_op = 'UPDATE' then
    new.updated_at = now();
    if new.stage is distinct from old.stage then insert into audit_logs (workspace_id, actor_id, actor_email, sku_id, action, detail) values (new.workspace_id, auth.uid(), who, new.id, 'stage', jsonb_build_object('from', old.stage, 'to', new.stage)); end if;
    if new.verdict is distinct from old.verdict then insert into audit_logs (workspace_id, actor_id, actor_email, sku_id, action, detail) values (new.workspace_id, auth.uid(), who, new.id, 'verdict', jsonb_build_object('from', old.verdict, 'to', new.verdict)); end if;
    if new.total_cost is distinct from old.total_cost then insert into audit_logs (workspace_id, actor_id, actor_email, sku_id, action, detail) values (new.workspace_id, auth.uid(), who, new.id, 'cost', jsonb_build_object('total_cost', new.total_cost, 'margin', new.margin)); end if;
    if new.assigned_to is distinct from old.assigned_to then insert into audit_logs (workspace_id, actor_id, actor_email, sku_id, action, detail) values (new.workspace_id, auth.uid(), who, new.id, 'assigned', jsonb_build_object('to', new.assigned_to)); end if;
    if new.listed_item_id is distinct from old.listed_item_id then insert into audit_logs (workspace_id, actor_id, actor_email, sku_id, action, detail) values (new.workspace_id, auth.uid(), who, new.id, 'listed', jsonb_build_object('item_id', new.listed_item_id, 'buy_cost', new.buy_cost)); end if;
    if jsonb_array_length(new.evidence) is distinct from jsonb_array_length(old.evidence) then insert into audit_logs (workspace_id, actor_id, actor_email, sku_id, action, detail) values (new.workspace_id, auth.uid(), who, new.id, 'evidence', jsonb_build_object('files', jsonb_array_length(new.evidence))); end if;
    return new;
  end if;
  insert into audit_logs (workspace_id, actor_id, actor_email, sku_id, action, detail) values (new.workspace_id, auth.uid(), who, new.id, 'created', jsonb_build_object('verdict', new.verdict, 'item_id', new.item_id));
  return new;
end $$;
drop trigger if exists skus_audit_update on skus;
create trigger skus_audit_update before update on skus for each row execute function audit_sku_change();
drop trigger if exists skus_audit_insert on skus;
create trigger skus_audit_insert after insert on skus for each row execute function audit_sku_change();

create or replace function audit_note() returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into audit_logs (workspace_id, actor_id, actor_email, sku_id, action, detail) values (new.workspace_id, new.author_id, new.author_email, new.sku_id, 'note', jsonb_build_object('preview', left(new.body, 80)));
  return new;
end $$;
drop trigger if exists notes_audit on pipeline_notes;
create trigger notes_audit after insert on pipeline_notes for each row execute function audit_note();

-- ---------- Row-level security: a signed-in user only ever sees their own workspace ----------
alter table workspaces enable row level security;
alter table users enable row level security;
alter table skus enable row level security;
alter table hunt_runs enable row level security;
alter table hunt_queries enable row level security;
alter table pipeline_notes enable row level security;
alter table audit_logs enable row level security;
alter table integrations enable row level security;   -- no policies on purpose: only the server (service role) can touch it

drop policy if exists ws_read on workspaces;       create policy ws_read on workspaces for select using (id = current_workspace());
drop policy if exists users_read on users;         create policy users_read on users for select using (workspace_id = current_workspace());
drop policy if exists skus_read on skus;           create policy skus_read on skus for select using (workspace_id = current_workspace());
drop policy if exists skus_write on skus;          create policy skus_write on skus for update using (workspace_id = current_workspace()) with check (workspace_id = current_workspace());
drop policy if exists runs_read on hunt_runs;      create policy runs_read on hunt_runs for select using (workspace_id = current_workspace());
drop policy if exists queries_read on hunt_queries; create policy queries_read on hunt_queries for select using (workspace_id = current_workspace());
drop policy if exists notes_read on pipeline_notes; create policy notes_read on pipeline_notes for select using (workspace_id = current_workspace());
drop policy if exists notes_add on pipeline_notes;  create policy notes_add on pipeline_notes for insert with check (workspace_id = current_workspace() and author_id = auth.uid());
drop policy if exists audit_read on audit_logs;    create policy audit_read on audit_logs for select using (workspace_id = current_workspace());

-- Signed-in users get read access, plus very narrow write access. Everything else is server-only.
revoke all on workspaces, users, skus, hunt_runs, hunt_queries, pipeline_notes, audit_logs, integrations from anon, authenticated;
grant select on workspaces, users, skus, hunt_runs, hunt_queries, pipeline_notes, audit_logs to authenticated;
grant insert on pipeline_notes to authenticated;
grant update (stage, verdict, total_cost, margin, ad_rate, assigned_to, listed_item_id, buy_cost, listed_at, evidence) on skus to authenticated;
grant usage on sequence pipeline_notes_id_seq to authenticated;

-- ---------- Evidence screenshots: private bucket, one folder per workspace ----------
insert into storage.buckets (id, name, public) values ('evidence', 'evidence', false) on conflict (id) do nothing;
drop policy if exists evidence_read on storage.objects;
create policy evidence_read on storage.objects for select using (bucket_id = 'evidence' and (storage.foldername(name))[1] = current_workspace()::text);
drop policy if exists evidence_add on storage.objects;
create policy evidence_add on storage.objects for insert with check (bucket_id = 'evidence' and (storage.foldername(name))[1] = current_workspace()::text);
drop policy if exists evidence_remove on storage.objects;
create policy evidence_remove on storage.objects for delete using (bucket_id = 'evidence' and (storage.foldername(name))[1] = current_workspace()::text);
