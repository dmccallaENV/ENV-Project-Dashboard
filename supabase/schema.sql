-- =====================================================================
-- ENV Project Dashboard — Supabase setup
-- Run this whole file once in Supabase: SQL Editor → New query → paste → Run.
-- Before running, change the email on the last line to your own (the first admin).
-- Safe to re-run: it creates what is missing and replaces the functions/policies.
-- =====================================================================

-- ---------- who may use the dashboard ----------
-- Everyone who signs in must be listed here. role 'admin' sees billing, fees,
-- timesheets and plans; role 'staff' sees projects, checklists and proposal
-- documents, and fills in their own timesheet (same split as on claude.ai).
create table if not exists public.members (
  email      text primary key check (email = lower(email)),
  role       text not null default 'staff' check (role in ('admin','staff')),
  name       text,
  user_id    uuid unique,                -- filled in the first time they sign in
  initials   text check (initials ~ '^[A-Z]{1,4}$'),  -- optional; set by an admin under Team access
  created_at timestamptz not null default now()
);

-- ---------- the dashboard's data ----------
-- One row per document, keyed by its path, exactly as the claude.ai version stored it:
--   projects/V1281, billing/2026-11, people/team, sheets/<uid>/years/2026, ...
create table if not exists public.docs (
  path       text primary key,
  collection text generated always as (regexp_replace(path, '/[^/]+$', '')) stored,
  id         text generated always as (regexp_replace(path, '^.*/', '')) stored,
  data       jsonb not null default '{}'::jsonb,
  version    bigint not null default 1,
  updated_at timestamptz not null default now(),
  updated_by uuid default auth.uid(),
  constraint docs_path_ok check (path ~ '^[A-Za-z0-9_.~:@+-]+(/[A-Za-z0-9_.~:@+-]+)*$'
                                 and array_length(string_to_array(path, '/'), 1) % 2 = 0)
);
-- databases created before initials existed
alter table public.members add column if not exists initials text check (initials ~ '^[A-Z]{1,4}$');

create index if not exists docs_collection_idx on public.docs (collection);

-- realtime needs the whole old row on delete/update
alter table public.docs replica identity full;

-- ---------- role helpers (read the signed-in person's verified email) ----------
create or replace function public.my_email() returns text
language sql stable as $$ select lower(coalesce(auth.jwt() ->> 'email', '')) $$;

create or replace function public.my_role() returns text
language sql stable security definer set search_path = public as $$
  select role from public.members where email = public.my_email()
$$;

create or replace function public.is_member() returns boolean
language sql stable as $$ select public.my_role() is not null $$;

create or replace function public.is_admin() returns boolean
language sql stable as $$ select coalesce(public.my_role() = 'admin', false) $$;

-- Same access rules as the claude.ai version:
--   projects, billing, timesheet, ts_entries ........ admins only (read and write)
--   pubproj (staff copy of projects), ckltpl ......... everyone reads, admins write
--   everything else (people, sheets, pending, approvals, claims, codes, checklists)
--                                                     ... everyone signed in reads and writes
create or replace function public.can_read_path(p text) returns boolean
language sql stable as $$
  select case
    when not public.is_member() then false
    when split_part(p, '/', 1) in ('projects','billing','timesheet','ts_entries') then public.is_admin()
    else true end
$$;

create or replace function public.can_write_path(p text) returns boolean
language sql stable as $$
  select case
    when not public.is_member() then false
    when split_part(p, '/', 1) in ('projects','billing','timesheet','ts_entries','pubproj','ckltpl') then public.is_admin()
    else true end
$$;

-- ---------- row level security ----------
alter table public.docs enable row level security;
alter table public.members enable row level security;

drop policy if exists docs_read   on public.docs;
drop policy if exists docs_insert on public.docs;
drop policy if exists docs_update on public.docs;
drop policy if exists docs_delete on public.docs;
create policy docs_read   on public.docs for select to authenticated using (public.can_read_path(path));
create policy docs_insert on public.docs for insert to authenticated with check (public.can_write_path(path));
create policy docs_update on public.docs for update to authenticated using (public.can_write_path(path)) with check (public.can_write_path(path));
create policy docs_delete on public.docs for delete to authenticated using (public.can_write_path(path));

drop policy if exists members_read  on public.members;
drop policy if exists members_write on public.members;
create policy members_read  on public.members for select to authenticated using (public.is_member());
create policy members_write on public.members for all    to authenticated using (public.is_admin()) with check (public.is_admin());

revoke all on public.docs, public.members from anon;
grant select, insert, update, delete on public.docs, public.members to authenticated;

-- ---------- version + timestamp on every write ----------
create or replace function public.docs_touch() returns trigger
language plpgsql as $$
begin
  if tg_op = 'UPDATE' then new.version := old.version + 1; end if;
  new.updated_at := now();
  new.updated_by := auth.uid();
  return new;
end $$;
drop trigger if exists docs_touch on public.docs;
create trigger docs_touch before insert or update on public.docs
  for each row execute function public.docs_touch();

-- ---------- update(): deep merge, the way the claude.ai store did it ----------
-- Nested objects merge; anything else replaces; {"__delete__":true} removes a key.
create or replace function public.jsonb_deep_merge(a jsonb, b jsonb) returns jsonb
language plpgsql immutable as $$
declare k text; v jsonb; r jsonb := coalesce(a, '{}'::jsonb);
begin
  if jsonb_typeof(r) <> 'object' then r := '{}'::jsonb; end if;
  for k, v in select * from jsonb_each(b) loop
    if jsonb_typeof(v) = 'object' and v = '{"__delete__": true}'::jsonb then
      r := r - k;
    elsif jsonb_typeof(v) = 'object' and jsonb_typeof(r -> k) = 'object' then
      r := jsonb_set(r, array[k], public.jsonb_deep_merge(r -> k, v));
    elsif jsonb_typeof(v) = 'object' then
      r := jsonb_set(r, array[k], public.jsonb_deep_merge('{}'::jsonb, v));
    else
      r := jsonb_set(r, array[k], v);
    end if;
  end loop;
  return r;
end $$;

-- runs as the caller, so row level security still applies
create or replace function public.doc_update(p text, patch jsonb) returns public.docs
language plpgsql security invoker set search_path = public as $$
declare row public.docs;
begin
  update public.docs set data = public.jsonb_deep_merge(data, patch) where path = p returning * into row;
  if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
  return row;
end $$;
grant execute on function public.doc_update(text, jsonb) to authenticated;

-- who am I (role + email), used by the page after sign-in; also records the account id
create or replace function public.whoami() returns jsonb
language plpgsql security definer set search_path = public as $$
declare m public.members;
begin
  select * into m from public.members where email = public.my_email();
  if not found then return jsonb_build_object('email', public.my_email(), 'role', null); end if;
  if m.user_id is distinct from auth.uid() then
    update public.members set user_id = auth.uid() where email = m.email;
  end if;
  return jsonb_build_object('email', m.email, 'role', m.role, 'name', m.name);
end $$;
grant execute on function public.whoami() to authenticated;

-- ---------- live updates ----------
do $$ begin
  alter publication supabase_realtime add table public.docs;
exception when duplicate_object then null; when undefined_object then null; end $$;

-- ---------- proposal PDFs (private storage) ----------
insert into storage.buckets (id, name, public, file_size_limit)
values ('assets', 'assets', false, 52428800)
on conflict (id) do nothing;

drop policy if exists assets_read   on storage.objects;
drop policy if exists assets_insert on storage.objects;
drop policy if exists assets_update on storage.objects;
drop policy if exists assets_delete on storage.objects;
create policy assets_read   on storage.objects for select to authenticated using (bucket_id = 'assets' and public.is_member());
create policy assets_insert on storage.objects for insert to authenticated with check (bucket_id = 'assets' and public.is_admin());
create policy assets_update on storage.objects for update to authenticated using (bucket_id = 'assets' and public.is_admin());
create policy assets_delete on storage.objects for delete to authenticated using (bucket_id = 'assets' and public.is_admin());

-- ---------- first admin: CHANGE THIS EMAIL to yours before running ----------
insert into public.members (email, role, name)
values (lower('you@env-va.com'), 'admin', 'Admin')
on conflict (email) do update set role = 'admin';
