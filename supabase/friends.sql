-- calcount friends: run in Supabase → SQL Editor (safe to run again).
-- Public-to-friends stats live in calcount_profiles; friendships in calcount_friends.

create table if not exists public.calcount_profiles (
  user_id uuid primary key references auth.users on delete cascade default auth.uid(),
  name text not null check (char_length(name) between 1 and 30),
  friend_code text unique not null,
  streak int not null default 0,
  best_streak int not null default 0,
  week_hours numeric not null default 0,
  today_done boolean not null default false,
  fasting_since timestamptz,
  updated_at timestamptz not null default now()
);

create table if not exists public.calcount_friends (
  requester uuid not null references auth.users on delete cascade default auth.uid(),
  addressee uuid not null references auth.users on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'accepted')),
  created_at timestamptz not null default now(),
  primary key (requester, addressee),
  check (requester <> addressee)
);

alter table public.calcount_profiles enable row level security;
alter table public.calcount_friends enable row level security;

-- Your own profile: full access
drop policy if exists "own profile" on public.calcount_profiles;
create policy "own profile" on public.calcount_profiles for all
  using (auth.uid() = user_id) with check (auth.uid() = user_id);
-- Profiles of people you're connected to (friends, or a pending request either way)
drop policy if exists "connected profiles" on public.calcount_profiles;
create policy "connected profiles" on public.calcount_profiles for select
  using (exists (select 1 from public.calcount_friends f
    where (f.requester = auth.uid() and f.addressee = calcount_profiles.user_id)
       or (f.addressee = auth.uid() and f.requester = calcount_profiles.user_id)));

-- Friendships you're part of
drop policy if exists "see own friendships" on public.calcount_friends;
create policy "see own friendships" on public.calcount_friends for select
  using (auth.uid() in (requester, addressee));
drop policy if exists "accept requests to you" on public.calcount_friends;
create policy "accept requests to you" on public.calcount_friends for update
  using (auth.uid() = addressee) with check (auth.uid() = addressee and status = 'accepted');
drop policy if exists "remove own friendships" on public.calcount_friends;
create policy "remove own friendships" on public.calcount_friends for delete
  using (auth.uid() in (requester, addressee));

-- Add a friend by code (friend codes aren't readable directly, so this runs with elevated rights).
-- If they already asked you, this accepts their request instead.
create or replace function public.calcount_add_friend(code text)
returns table (name text, status text)
language plpgsql security definer set search_path = public as $$
declare them uuid; them_name text;
begin
  select p.user_id, p.name into them, them_name from calcount_profiles p where p.friend_code = upper(trim(code));
  if them is null then raise exception 'No one has that friend code'; end if;
  if them = auth.uid() then raise exception 'That''s your own code'; end if;
  if exists (select 1 from calcount_friends where requester = them and addressee = auth.uid()) then
    update calcount_friends set status = 'accepted' where requester = them and addressee = auth.uid();
    return query select them_name, 'accepted'::text;
  else
    insert into calcount_friends (requester, addressee) values (auth.uid(), them) on conflict do nothing;
    return query select them_name, coalesce((select f.status from calcount_friends f where f.requester = auth.uid() and f.addressee = them), 'pending');
  end if;
end $$;

grant select, insert, update, delete on public.calcount_profiles to authenticated;
grant select, update, delete on public.calcount_friends to authenticated;
revoke all on function public.calcount_add_friend(text) from public, anon;
grant execute on function public.calcount_add_friend(text) to authenticated;
