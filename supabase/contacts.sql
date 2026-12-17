-- Creative Group Scrapbook: lets the host's Contacts page list everyone who has joined,
-- with the email they signed in with. Only the host can call it.
-- Paste this whole file into Supabase > SQL Editor > New query, and press Run. Safe to run more than once.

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
