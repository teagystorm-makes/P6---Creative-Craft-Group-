-- Creative Group Scrapbook: database setup for Supabase.
-- Paste this whole file into Supabase > SQL Editor > New query, and press Run.
-- Before running, change the invite code on the line marked CHANGE ME.

-- ---------- People ----------
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  name text not null default '',
  role text not null default 'member' check (role in ('host','member')),
  joined_at timestamptz not null default now()
);

create table if not exists public.app_settings (
  id int primary key default 1 check (id = 1),
  invite_code text not null
);
insert into public.app_settings (id, invite_code)
values (1, 'change-me-123')   -- CHANGE ME: the code you give the group
on conflict (id) do nothing;

create or replace function public.is_member() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles where id = auth.uid());
$$;

create or replace function public.is_host() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles where id = auth.uid() and role = 'host');
$$;

-- Join with the invite code. The very first person to join becomes the host.
create or replace function public.join_group(p_code text, p_name text)
returns text language plpgsql security definer set search_path = public as $$
declare v_role text;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  if exists (select 1 from public.profiles where id = auth.uid()) then
    select role into v_role from public.profiles where id = auth.uid();
    return v_role;
  end if;
  if not exists (select 1 from public.app_settings where id = 1 and lower(trim(invite_code)) = lower(trim(p_code))) then
    raise exception 'wrong_code';
  end if;
  lock table public.profiles in exclusive mode;
  v_role := case when exists (select 1 from public.profiles where role = 'host') then 'member' else 'host' end;
  insert into public.profiles (id, name, role) values (auth.uid(), left(coalesce(trim(p_name), ''), 80), v_role);
  return v_role;
end $$;

-- The host can change the invite code.
create or replace function public.set_invite_code(p_code text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_host() then raise exception 'host only'; end if;
  if length(trim(coalesce(p_code, ''))) < 4 then raise exception 'too short'; end if;
  update public.app_settings set invite_code = trim(p_code) where id = 1;
end $$;

create or replace function public.get_invite_code()
returns text language sql stable security definer set search_path = public as $$
  select invite_code from public.app_settings where id = 1 and public.is_host();
$$;

alter table public.profiles enable row level security;
alter table public.app_settings enable row level security;
drop policy if exists "members read profiles" on public.profiles;
create policy "members read profiles" on public.profiles for select using (public.is_member());
drop policy if exists "edit own name" on public.profiles;
create policy "edit own name" on public.profiles for update using (id = auth.uid()) with check (id = auth.uid());
drop policy if exists "host manages profiles" on public.profiles;
create policy "host manages profiles" on public.profiles for delete using (public.is_host() and id <> auth.uid());
-- Nobody can change their own role.
create or replace function public.keep_role() returns trigger language plpgsql as $$
begin
  if new.role is distinct from old.role and not public.is_host() then new.role := old.role; end if;
  new.id := old.id;
  return new;
end $$;
drop trigger if exists keep_role on public.profiles;
create trigger keep_role before update on public.profiles for each row execute function public.keep_role();

-- ---------- Shared data ----------
-- Every saved thing (posts, board items, books, recipes...) is one row.
-- path looks like 'posts/abc123'; coll is the part before the last slash.
create table if not exists public.docs (
  path text primary key,
  coll text not null,
  owner uuid not null default auth.uid() references auth.users(id) on delete cascade,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  constraint path_in_coll check (left(path, length(coll) + 1) = coll || '/' and position('/' in substr(path, length(coll) + 2)) = 0)
);
create index if not exists docs_coll on public.docs (coll);

create or replace function public.doc_can_read(p_coll text, p_path text) returns boolean
language sql stable security definer set search_path = public as $$
  select case
    when not public.is_member() then false
    when p_coll like 'data/users/%' then p_coll = 'data/users/' || auth.uid()::text
    when p_coll = 'contacts' then public.is_host() or p_path = 'contacts/' || auth.uid()::text
    else true
  end;
$$;

create or replace function public.doc_can_write(p_coll text, p_path text) returns boolean
language sql stable security definer set search_path = public as $$
  select case
    when not public.is_member() then false
    when p_coll like 'data/users/%' then p_coll = 'data/users/' || auth.uid()::text
    when p_coll in ('contacts', 'members', 'checkins') then public.is_host() or p_path = p_coll || '/' || auth.uid()::text
    when p_coll = 'site' then public.is_host()
    when p_coll like '%/%' then false
    else true
  end;
$$;

alter table public.docs enable row level security;
drop policy if exists "read docs" on public.docs;
create policy "read docs" on public.docs for select using (public.doc_can_read(coll, path));
drop policy if exists "add docs" on public.docs;
create policy "add docs" on public.docs for insert with check (public.doc_can_write(coll, path) and owner = auth.uid());
drop policy if exists "change docs" on public.docs;
create policy "change docs" on public.docs for update using (public.doc_can_write(coll, path)) with check (public.doc_can_write(coll, path));
drop policy if exists "remove docs" on public.docs;
create policy "remove docs" on public.docs for delete using (public.doc_can_write(coll, path));

create or replace function public.docs_touch() returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  if tg_op = 'UPDATE' then new.owner := old.owner; new.path := old.path; new.coll := old.coll; end if;
  return new;
end $$;
drop trigger if exists docs_touch on public.docs;
create trigger docs_touch before insert or update on public.docs for each row execute function public.docs_touch();

-- Merge a change into a saved item. A value of {"__delete__": true} removes that key.
create or replace function public.jsonb_merge_deep(a jsonb, b jsonb) returns jsonb
language sql immutable as $$
  select coalesce(jsonb_object_agg(k, v) filter (where v is not null), '{}'::jsonb)
  from (
    select k,
      case
        when b ? k then
          case
            when b -> k = '{"__delete__": true}'::jsonb then null
            when jsonb_typeof(a -> k) = 'object' and jsonb_typeof(b -> k) = 'object' then public.jsonb_merge_deep(a -> k, b -> k)
            else b -> k
          end
        else a -> k
      end as v
    from (select jsonb_object_keys(coalesce(a, '{}'::jsonb)) as k union select jsonb_object_keys(b)) keys
  ) t;
$$;

create or replace function public.doc_update(p_path text, p_patch jsonb) returns jsonb
language plpgsql security invoker set search_path = public as $$
declare v jsonb;
begin
  update public.docs set data = public.jsonb_merge_deep(data, p_patch) where path = p_path returning data into v;
  if not found then raise exception 'not_found'; end if;
  return v;
end $$;

-- Live updates
do $$ begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'docs') then
    alter publication supabase_realtime add table public.docs;
  end if;
end $$;

-- ---------- Photos and files ----------
insert into storage.buckets (id, name, public, file_size_limit)
values ('uploads', 'uploads', true, 52428800)
on conflict (id) do nothing;

drop policy if exists "members upload" on storage.objects;
create policy "members upload" on storage.objects for insert to authenticated
  with check (bucket_id = 'uploads' and public.is_member());
drop policy if exists "host removes uploads" on storage.objects;
create policy "host removes uploads" on storage.objects for delete to authenticated
  using (bucket_id = 'uploads' and public.is_host());


-- ---------- Latest changes pane (same as supabase/activity.sql) ----------

create table if not exists public.activity (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  actor uuid references auth.users(id) on delete set null,
  coll text not null,
  path text not null,
  action text not null,   -- add, edit, remove, reply, cheer
  kind text,              -- board item type, or who a note was left for
  label text              -- a short title or snippet
);
create index if not exists activity_at on public.activity (at desc);

alter table public.activity enable row level security;
drop policy if exists "members read activity" on public.activity;
create policy "members read activity" on public.activity for select using (public.is_member());

create or replace function public.log_activity() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_row public.docs;
  v_action text;
  v_kind text;
  v_label text;
  v_recent bigint;
begin
  if auth.uid() is null then return null; end if;
  v_row := case when tg_op = 'DELETE' then old else new end;
  -- Private things never show up in the feed.
  if v_row.coll like 'data/%' or v_row.coll = 'contacts' then return null; end if;

  v_action := case tg_op when 'INSERT' then 'add' when 'DELETE' then 'remove' else 'edit' end;
  if tg_op = 'UPDATE' and v_row.coll = 'posts' then
    if coalesce(jsonb_array_length(case when jsonb_typeof(new.data->'replies') = 'array' then new.data->'replies' end), 0)
       > coalesce(jsonb_array_length(case when jsonb_typeof(old.data->'replies') = 'array' then old.data->'replies' end), 0) then
      v_action := 'reply';
    elsif (new.data->'likes') is distinct from (old.data->'likes') then
      v_action := 'cheer';
    end if;
  end if;

  v_kind := case v_row.coll when 'board' then v_row.data->>'t' when 'notes' then v_row.data->>'to' else null end;
  v_label := left(coalesce(nullif(v_row.data->>'title', ''), nullif(v_row.data->>'text', ''), nullif(v_row.data->>'name', ''), ''), 80);

  -- Moving one thing around many times counts as one change.
  if v_action = 'edit' then
    select id into v_recent from public.activity
      where actor = auth.uid() and path = v_row.path and action in ('add', 'edit') and at > now() - interval '5 minutes'
      order by at desc limit 1;
    if v_recent is not null then
      update public.activity set at = now(), label = v_label, kind = coalesce(v_kind, kind) where id = v_recent;
      return null;
    end if;
  end if;

  insert into public.activity (actor, coll, path, action, kind, label)
  values (auth.uid(), v_row.coll, v_row.path, v_action, v_kind, v_label);
  delete from public.activity where at < now() - interval '90 days';
  return null;
end $$;

drop trigger if exists log_activity on public.docs;
create trigger log_activity after insert or update or delete on public.docs
  for each row execute function public.log_activity();

do $$ begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'activity') then
    alter publication supabase_realtime add table public.activity;
  end if;
end $$;


-- ---------- Contacts page: everyone who joined (same as supabase/contacts.sql) ----------

create or replace function public.host_member_list()
returns table (id uuid, name text, email text, role text, joined_at timestamptz)
language plpgsql stable security definer set search_path = public, auth as $$
begin
  if not public.is_host() then raise exception 'host only'; end if;
  return query
    select p.id, p.name, u.email::text, p.role, p.joined_at
    from public.profiles p join auth.users u on u.id = p.id
    order by p.joined_at;
end $$;

revoke all on function public.host_member_list() from public, anon;
grant execute on function public.host_member_list() to authenticated;
