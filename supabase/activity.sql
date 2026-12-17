-- Creative Group Scrapbook: the "Latest changes" pane on the Board.
-- Paste this whole file into Supabase > SQL Editor > New query, and press Run.
-- It is safe to run more than once.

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
