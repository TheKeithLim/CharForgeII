-- Character Forge online profiles: run this once in your Supabase project's SQL
-- editor. Running it again is safe; it updates the functions and keeps your data.
--
-- How it works
-- * Anyone who opens the site sees the list of profiles and can pick one, make
--   one, or delete one. There are no passwords, so picking a profile is not
--   proof of who you are: anyone can pick any profile.
-- * Each character belongs to one profile. It can only be changed or deleted
--   while using that profile (the database checks this); others can view it.
-- * The website only holds the public "publishable"/"anon" key, which anyone can
--   read. The tables are closed to it: it can only call the cf_* functions.
-- * Nothing is lost to an edit or a delete. Before a character is overwritten
--   the old copy is kept (at most one per 10 minutes of editing, always before
--   a delete or a restore). A deleted profile, with its characters, can be
--   restored by anyone for 30 days. Only cf_prune(), run nightly by the
--   database, removes anything for good.
-- * Caps (see cf_limits) stop anyone from filling the free tier.
-- * Parties: a character can be in one party. The profile that starts a party
--   finds heroes by name and invites them (cf_party_search, cf_party_invite),
--   and can take them out; a hero's own profile accepts or declines, and can
--   take it out of its party. Party members send each other healing,
--   temporary HP and items (cf_send). Only the receiving hero's own devices
--   change that hero: they claim each one here first, so it applies once. The party log is a shared, read-only record that only the party
--   functions write to; lines older than 30 days are removed by cf_prune().
--
-- Upgrading from the group-code version: this drops the old group tables and
-- everything in them.

do $$
begin
  if to_regclass('public.cf_groups') is not null then
    drop table if exists public.cf_versions, public.cf_heroes, public.cf_portraits,
      public.cf_profiles, public.cf_rate, public.cf_groups cascade;
    drop function if exists public.cf_gid(text), public.cf_group(text), public.cf_tick(text),
      public.cf_new_group(), public.cf_check_group(text), public.cf_add_profile(text, text),
      public.cf_pull(text, timestamptz), public.cf_save(text, text, integer, jsonb, boolean, uuid, boolean),
      public.cf_history(text, text), public.cf_version(text, bigint), public.cf_put_portrait(text, text, text),
      public.cf_get_portraits(text, text[]), public.cf_create_group(text),
      public.cf_keep(text, text, jsonb, boolean, timestamptz, uuid, text);
  end if;
end $$;

-- Tables -------------------------------------------------------------------

create table if not exists public.cf_profiles (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 1 and 40),
  created_at timestamptz not null default now(),
  deleted_at timestamptz
);
-- Names are unique among profiles that aren't deleted.
create unique index if not exists cf_profiles_name on public.cf_profiles (lower(btrim(name))) where deleted_at is null;

create table if not exists public.cf_heroes (
  id text primary key check (char_length(id) between 1 and 64),
  profile_id uuid not null references public.cf_profiles (id) on delete cascade,
  rev integer not null default 1,
  data jsonb not null check (octet_length(data::text) <= 65536),
  deleted boolean not null default false,
  updated_at timestamptz not null default now()
);
create index if not exists cf_heroes_profile on public.cf_heroes (profile_id, updated_at);

create table if not exists public.cf_versions (
  id bigserial primary key,
  hero_id text not null,
  profile_id uuid not null references public.cf_profiles (id) on delete cascade,
  data jsonb not null,
  deleted boolean not null default false,
  saved_at timestamptz not null,                    -- when this copy was the current one
  kind text not null default 'auto',                -- auto | before-delete | before-restore | conflict
  created_at timestamptz not null default now()
);
create index if not exists cf_versions_hero on public.cf_versions (hero_id, created_at desc);
create index if not exists cf_versions_day on public.cf_versions (created_at);
create index if not exists cf_versions_profile_day on public.cf_versions (profile_id, created_at);

create table if not exists public.cf_portraits (
  hash text primary key check (hash ~ '^[0-9a-f]{64}$'),
  data text not null check (char_length(data) <= 400000),
  created_at timestamptz not null default now()
);

-- Calls counted per minute, by key (a profile's writes or searches, the site's
-- writes). An older version had one row a minute for everyone; it held nothing
-- worth keeping.
do $$
begin
  if to_regclass('public.cf_rate') is not null and not exists (
    select 1 from information_schema.columns
     where table_schema = 'public' and table_name = 'cf_rate' and column_name = 'key') then
    drop table public.cf_rate;
  end if;
end $$;
create table if not exists public.cf_rate (
  key text not null,
  minute timestamptz not null,
  n integer not null default 0,
  primary key (key, minute)
);

-- Parties. A character is in at most one (hero_id is the key of cf_party_members).
create table if not exists public.cf_parties (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 1 and 40),
  created_by_profile uuid not null references public.cf_profiles (id) on delete cascade,
  created_by_hero text not null,                      -- the hero it was started with
  created_at timestamptz not null default now(),
  deleted_at timestamptz                              -- set when the last member leaves
);

create table if not exists public.cf_party_members (
  hero_id text primary key references public.cf_heroes (id) on delete cascade,
  party_id uuid not null references public.cf_parties (id) on delete cascade,
  profile_id uuid not null references public.cf_profiles (id) on delete cascade,
  joined_at timestamptz not null default now()
);
create index if not exists cf_party_members_party on public.cf_party_members (party_id, joined_at);

-- The party log: membership lines (created, added, removed, left, lead) are
-- written 'applied'. heal, temp_hp and give start 'pending' and end applied,
-- declined, expired (after 24 hours) or undone.
create table if not exists public.cf_events (
  id bigserial primary key,
  party_id uuid not null references public.cf_parties (id) on delete cascade,
  from_hero text,
  to_hero text,
  kind text not null check (kind ~ '^[a-z][a-z_-]{0,23}$'),
  payload jsonb not null default '{}'::jsonb check (octet_length(payload::text) <= 8192),
  status text not null default 'applied'
    check (status in ('pending', 'applied', 'declined', 'expired', 'undone')),
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);
-- For heal / temp_hp / give (cf_send): the sender's key for the send, so a
-- retry can't send it twice; when the target applied it; and when the last
-- step after it was resolved was done (a reversed heal, an item back with its
-- sender), so that happens once too.
alter table public.cf_events add column if not exists client_key text;
alter table public.cf_events add column if not exists applied_at timestamptz;
alter table public.cf_events add column if not exists settled_at timestamptz;
-- When a save of the target hero first included an applied heal / temp_hp
-- (cf_save). Applied but never saved means the change was lost (see "hp" in
-- cf_inbox). Filled in for older rows once, when the column is added: running
-- this script again must not mark a lost one as saved.
do $$
begin
  if not exists (select 1 from information_schema.columns where table_schema = 'public'
                  and table_name = 'cf_events' and column_name = 'saved_at') then
    alter table public.cf_events add column saved_at timestamptz;
    update public.cf_events e set saved_at = now()
     where e.kind in ('heal', 'temp_hp') and e.applied_at is not null
       and (e.applied_at < now() - interval '10 minutes'
            or exists (select 1 from public.cf_heroes h
                        where h.id = e.to_hero and h.data->'play'->'cfApplied' ? e.id::text));
  end if;
end $$;
-- Phase 1 allowed no "_" in a kind; temp_hp needs one.
alter table public.cf_events drop constraint if exists cf_events_kind_check;
alter table public.cf_events add constraint cf_events_kind_check check (kind ~ '^[a-z][a-z_-]{0,23}$');
create index if not exists cf_events_party on public.cf_events (party_id, id);
create index if not exists cf_events_day on public.cf_events (created_at);
create unique index if not exists cf_events_key on public.cf_events (from_hero, client_key) where client_key is not null;
create index if not exists cf_events_to on public.cf_events (to_hero, status);
create index if not exists cf_events_unsaved on public.cf_events (to_hero, id)
  where status = 'applied' and saved_at is null and kind in ('heal', 'temp_hp');
create index if not exists cf_events_open on public.cf_events (status, created_at) where status = 'pending';

-- Refuse party invites; and the name of the Realtime channel this profile's
-- devices listen on. Only cf_inbox gives the name out, to the profile itself.
alter table public.cf_profiles add column if not exists invites_off boolean not null default false;
alter table public.cf_profiles add column if not exists topic uuid not null default gen_random_uuid();

-- Invites to a party: pending until the hero's player answers, the creator
-- takes it back, the hero or party goes, or 12 hours pass.
create table if not exists public.cf_invites (
  id bigserial primary key,
  party_id uuid not null references public.cf_parties (id) on delete cascade,
  hero_id text not null references public.cf_heroes (id) on delete cascade,
  status text not null default 'pending'
    check (status in ('pending', 'accepted', 'declined', 'cancelled', 'expired')),
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);
create unique index if not exists cf_invites_open on public.cf_invites (hero_id, party_id) where status = 'pending';
create index if not exists cf_invites_party on public.cf_invites (party_id) where status = 'pending';

-- Close the tables to the website's key. Only the functions below can reach them.
alter table public.cf_profiles enable row level security;
alter table public.cf_heroes enable row level security;
alter table public.cf_versions enable row level security;
alter table public.cf_portraits enable row level security;
alter table public.cf_rate enable row level security;
alter table public.cf_parties enable row level security;
alter table public.cf_party_members enable row level security;
alter table public.cf_events enable row level security;
alter table public.cf_invites enable row level security;
revoke all on public.cf_profiles, public.cf_heroes, public.cf_versions, public.cf_portraits,
  public.cf_rate, public.cf_parties, public.cf_party_members, public.cf_events, public.cf_invites
  from anon, authenticated, public;
revoke all on sequence public.cf_versions_id_seq, public.cf_events_id_seq, public.cf_invites_id_seq from anon, authenticated, public;

-- Internal helpers ---------------------------------------------------------

create or replace function public.cf_limits() returns json
language sql immutable as $$
  select json_build_object('profiles', 1000, 'heroes_per_profile', 30, 'portraits', 300,
                           'versions_per_day', 500, 'versions_per_profile_day', 40,
                           'writes_per_minute', 1500, 'writes_per_profile_minute', 60,
                           'searches_per_profile_minute', 30,
                           'parties', 200, 'parties_per_profile', 3, 'party_members', 8,
                           'events_per_day', 10000, 'events_per_party_day', 600,
                           'invites_per_hero', 5);
$$;

-- Count a call against this minute's limits: the profile's (when there is one)
-- and, for writes, the site's. The site's count is spread over 16 rows, so saves
-- by different people don't wait for each other.
drop function if exists public.cf_tick();
create or replace function public.cf_tick(p_profile uuid default null, p_kind text default 'write') returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare c integer; m timestamptz := date_trunc('minute', now()); lim json := public.cf_limits();
begin
  if p_profile is not null then
    insert into public.cf_rate as r (key, minute, n) values (p_kind || ':' || p_profile, m, 1)
    on conflict (key, minute) do update set n = r.n + 1
    returning n into c;
    if c > (lim->>case p_kind when 'search' then 'searches_per_profile_minute' else 'writes_per_profile_minute' end)::int then
      raise exception 'cf:rate' using errcode = 'P0001';
    end if;
  end if;
  if p_kind = 'write' then
    insert into public.cf_rate as r (key, minute, n) values ('site:' || floor(random() * 16)::int, m, 1)
    on conflict (key, minute) do update set n = r.n + 1;
    select sum(n) into c from public.cf_rate where minute = m and key in (select 'site:' || i from generate_series(0, 15) i);
    if c > (lim->>'writes_per_minute')::int then
      raise exception 'cf:rate' using errcode = 'P0001';
    end if;
  end if;
end $$;

-- Tell the devices listening on a Realtime channel to sync now. It carries no
-- data. If Realtime isn't there or fails, they still sync every 30 seconds.
create or replace function public.cf_nudge(p_topic text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if to_regprocedure('realtime.send(jsonb,text,text,boolean)') is null then return; end if;
  execute 'select realtime.send($1, $2, $3, $4)' using '{}'::jsonb, 'nudge', p_topic, false;
exception when others then
  null;
end $$;
create or replace function public.cf_nudge_profile(p_profile uuid) returns void
language sql security definer set search_path = public, pg_temp as $$
  select public.cf_nudge('cf-user-' || topic) from public.cf_profiles where id = p_profile;
$$;

-- The profile, if it exists and isn't deleted. Every function that acts for a
-- player checks the profile here (directly or through cf_own_hero or
-- cf_my_party), so there's one place to change how that's done.
create or replace function public.cf_live(p_profile uuid) returns uuid
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if not exists (select 1 from public.cf_profiles where id = p_profile and deleted_at is null) then
    raise exception 'cf:no-profile' using errcode = 'P0001';
  end if;
  return p_profile;
end $$;

-- Add a copy to a character's history, unless today's allowance is used up: site-wide,
-- or for this profile (so one profile saving over and over can't use up everyone's).
create or replace function public.cf_keep(p_id text, p_profile uuid, p_data jsonb, p_deleted boolean,
                                          p_at timestamptz, p_kind text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if (select count(*) from public.cf_versions where created_at > now() - interval '1 day')
     >= (public.cf_limits()->>'versions_per_day')::int then
    return;
  end if;
  if (select count(*) from public.cf_versions
       where profile_id = p_profile and created_at > now() - interval '1 day')
     >= (public.cf_limits()->>'versions_per_profile_day')::int then
    return;
  end if;
  insert into public.cf_versions (hero_id, profile_id, data, deleted, saved_at, kind)
  values (p_id, p_profile, p_data, p_deleted, p_at, p_kind);
end $$;

-- API: called by the website ----------------------------------------------

-- Every profile that isn't deleted, with how many characters it has.
create or replace function public.cf_profiles() returns json
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(json_agg(json_build_object('id', p.id, 'name', p.name, 'heroes',
           (select count(*) from public.cf_heroes h where h.profile_id = p.id and not h.deleted))
           order by lower(p.name)), '[]'::json)
    from public.cf_profiles p where p.deleted_at is null;
$$;

-- Profiles deleted in the last 30 days, which anyone can restore.
create or replace function public.cf_deleted_profiles() returns json
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(json_agg(json_build_object('id', p.id, 'name', p.name, 'deleted_at', p.deleted_at,
           'heroes', (select count(*) from public.cf_heroes h where h.profile_id = p.id and not h.deleted))
           order by p.deleted_at desc), '[]'::json)
    from public.cf_profiles p where p.deleted_at > now() - interval '30 days';
$$;

-- Make a profile. Fails if a profile already has this name.
create or replace function public.cf_add_profile(p_name text) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare p public.cf_profiles;
begin
  perform public.cf_tick();
  if exists (select 1 from public.cf_profiles where deleted_at is null and lower(btrim(name)) = lower(btrim(p_name))) then
    raise exception 'cf:name-taken' using errcode = 'P0001';
  end if;
  -- Deleted profiles count until they're gone for good, so making and deleting
  -- profiles over and over can't get past the cap.
  if (select count(*) from public.cf_profiles)
     >= (public.cf_limits()->>'profiles')::int then
    raise exception 'cf:full' using errcode = 'P0001';
  end if;
  insert into public.cf_profiles (name) values (btrim(p_name)) returning * into p;
  return json_build_object('id', p.id, 'name', p.name, 'heroes', 0);
end $$;

-- Delete a profile, with its characters. Restorable for 30 days.
create or replace function public.cf_delete_profile(p_profile uuid) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.cf_tick(p_profile);
  update public.cf_profiles set deleted_at = now() where id = public.cf_live(p_profile);
  return true;
end $$;

create or replace function public.cf_restore_profile(p_profile uuid) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare p public.cf_profiles;
begin
  perform public.cf_tick(p_profile);
  select * into p from public.cf_profiles where id = p_profile and deleted_at is not null;
  if not found then raise exception 'cf:no-profile' using errcode = 'P0001'; end if;
  if exists (select 1 from public.cf_profiles where deleted_at is null and lower(btrim(name)) = lower(btrim(p.name))) then
    raise exception 'cf:name-taken' using errcode = 'P0001';
  end if;
  update public.cf_profiles set deleted_at = null where id = p_profile returning * into p;
  return json_build_object('id', p.id, 'name', p.name);
end $$;

-- Your profile's characters that changed after p_since (all when null), plus
-- whether the profile still exists. "now" is the cursor to pass next time.
create or replace function public.cf_pull(p_profile uuid, p_since timestamptz default null) returns json
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare p public.cf_profiles;
begin
  select * into p from public.cf_profiles where id = p_profile;
  return json_build_object(
    'now', now(),
    'profile', case when p.id is null then null
                    else json_build_object('id', p.id, 'name', p.name, 'deleted', p.deleted_at is not null) end,
    'heroes', coalesce((select json_agg(json_build_object('id', id, 'rev', rev, 'data', data,
                          'deleted', deleted, 'updated_at', updated_at))
                        from public.cf_heroes
                        where profile_id = p_profile and p.deleted_at is null
                          and (p_since is null or updated_at > p_since - interval '30 seconds')),
                       '[]'::json));
end $$;

-- Another profile's characters, to view.
create or replace function public.cf_profile_heroes(p_profile uuid) returns json
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform public.cf_live(p_profile);
  return coalesce((select json_agg(json_build_object('id', id, 'data', data, 'updated_at', updated_at)
                                   order by updated_at desc)
                     from public.cf_heroes where profile_id = p_profile and not deleted), '[]'::json);
end $$;

-- Save one of your characters. p_base_rev is the revision the edit started
-- from (0 for a new one). If it was saved from another device in between,
-- nothing is overwritten: this copy goes into the history as a conflict, and
-- the current copy comes back. A character that belongs to another profile
-- can't be saved.
create or replace function public.cf_save(
  p_profile uuid, p_id text, p_base_rev integer, p_data jsonb default null,
  p_deleted boolean default false, p_snapshot boolean default false
) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare cur public.cf_heroes; r integer;
begin
  perform public.cf_live(p_profile);
  perform public.cf_tick(p_profile);
  select * into cur from public.cf_heroes where id = p_id for update;
  if not found then
    if p_data is null then raise exception 'cf:no-data' using errcode = 'P0001'; end if;
    if (select count(*) from public.cf_heroes where profile_id = p_profile and not deleted)
       >= (public.cf_limits()->>'heroes_per_profile')::int then
      raise exception 'cf:full' using errcode = 'P0001';
    end if;
    insert into public.cf_heroes (id, profile_id, data, deleted)
    values (p_id, p_profile, p_data, coalesce(p_deleted, false));
    return json_build_object('ok', true, 'rev', 1);
  end if;
  if cur.profile_id <> p_profile then
    raise exception 'cf:not-yours' using errcode = 'P0001';
  end if;
  p_data := coalesce(p_data, cur.data);
  if cur.rev <> coalesce(p_base_rev, -1) then
    perform public.cf_keep(p_id, p_profile, p_data, coalesce(p_deleted, false), now(), 'conflict');
    return json_build_object('ok', false, 'conflict', true, 'rev', cur.rev, 'data', cur.data,
                             'deleted', cur.deleted, 'updated_at', cur.updated_at);
  end if;
  if cur.data is distinct from p_data or cur.deleted is distinct from coalesce(p_deleted, false) then
    if p_snapshot
       or (coalesce(p_deleted, false) and not cur.deleted)
       or not exists (select 1 from public.cf_versions
                      where hero_id = p_id and kind <> 'conflict'
                        and created_at > now() - interval '10 minutes') then
      perform public.cf_keep(p_id, p_profile, cur.data, cur.deleted, cur.updated_at,
              case when p_snapshot then 'before-restore'
                   when coalesce(p_deleted, false) and not cur.deleted then 'before-delete'
                   else 'auto' end);
    end if;
  end if;
  update public.cf_heroes
     set data = p_data, deleted = coalesce(p_deleted, false), rev = rev + 1, updated_at = now()
   where id = p_id
  returning rev into r;
  -- The healing and temporary HP this copy includes can't be lost any more.
  update public.cf_events set saved_at = now()
   where to_hero = p_id and status = 'applied' and saved_at is null and kind in ('heal', 'temp_hp')
     and p_data->'play'->'cfApplied' ? id::text;
  return json_build_object('ok', true, 'rev', r);
end $$;

-- A character's saved copies, newest first (without the data). Only for
-- characters in your profile.
create or replace function public.cf_history(p_profile uuid, p_id text) returns json
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform public.cf_live(p_profile);
  return coalesce((
    select json_agg(x order by x.saved_at desc) from (
      select v.id, v.saved_at, v.kind, v.deleted, v.data->>'name' as name, v.data->>'level' as level
        from public.cf_versions v
       where v.hero_id = p_id and v.profile_id = p_profile
       order by v.saved_at desc limit 200) x), '[]'::json);
end $$;

-- Characters deleted from your profile, newest first.
create or replace function public.cf_deleted_heroes(p_profile uuid) returns json
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform public.cf_live(p_profile);
  return coalesce((select json_agg(json_build_object('id', id, 'name', data->>'name', 'at', updated_at)
                                   order by updated_at desc)
                     from public.cf_heroes where profile_id = p_profile and deleted), '[]'::json);
end $$;

-- One saved copy's data.
create or replace function public.cf_version(p_profile uuid, p_vid bigint) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare d jsonb;
begin
  perform public.cf_live(p_profile);
  select data into d from public.cf_versions where id = p_vid and profile_id = p_profile;
  if not found then raise exception 'cf:no-version' using errcode = 'P0001'; end if;
  return d;
end $$;

-- Store a portrait once; characters refer to it as "cfimg:<hash>".
create or replace function public.cf_put_portrait(p_hash text, p_data text) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if encode(sha256(convert_to(p_data, 'UTF8')), 'hex') <> p_hash then
    raise exception 'cf:bad-hash' using errcode = 'P0001';
  end if;
  if not exists (select 1 from public.cf_portraits where hash = p_hash) then
    perform public.cf_tick();
    if (select count(*) from public.cf_portraits) >= (public.cf_limits()->>'portraits')::int then
      raise exception 'cf:full' using errcode = 'P0001';
    end if;
    insert into public.cf_portraits (hash, data) values (p_hash, p_data) on conflict do nothing;
  end if;
  return true;
end $$;

create or replace function public.cf_get_portraits(p_hashes text[]) returns json
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(json_object_agg(hash, data), '{}'::json)
    from public.cf_portraits where hash = any (p_hashes[1:50]);
$$;

-- Parties ------------------------------------------------------------------

-- The character, if it's in this (live) profile and not deleted.
create or replace function public.cf_own_hero(p_profile uuid, p_hero text) returns text
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform public.cf_live(p_profile);
  if not exists (select 1 from public.cf_heroes
                  where id = p_hero and profile_id = p_profile and not deleted) then
    raise exception 'cf:no-hero' using errcode = 'P0001';
  end if;
  return p_hero;
end $$;

-- Whether today's allowance of log lines has room: site-wide and for this party.
create or replace function public.cf_event_room(p_party uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select (select count(*) from public.cf_events where created_at > now() - interval '1 day')
           < (public.cf_limits()->>'events_per_day')::int
     and (select count(*) from public.cf_events
           where party_id = p_party and created_at > now() - interval '1 day')
           < (public.cf_limits()->>'events_per_party_day')::int;
$$;

-- Write a party log line, unless today's allowance is used up (site-wide, or for
-- this party). With p_strict the caller is told (cf:full); otherwise the line is
-- skipped and the action it records still happens.
create or replace function public.cf_event(p_party uuid, p_from text, p_to text, p_kind text,
                                           p_payload jsonb, p_status text, p_strict boolean)
returns bigint
language plpgsql security definer set search_path = public, pg_temp as $$
declare i bigint;
begin
  if not public.cf_event_room(p_party) then
    if p_strict then raise exception 'cf:full' using errcode = 'P0001'; end if;
    return null;
  end if;
  insert into public.cf_events (party_id, from_hero, to_hero, kind, payload, status, resolved_at)
  values (p_party, p_from, p_to, p_kind, coalesce(p_payload, '{}'::jsonb), p_status,
          case when p_status = 'pending' then null else now() end)
  returning id into i;
  return i;
end $$;

-- The party a character is in, with its members (null when it's in none).
create or replace function public.cf_party_json(p_party uuid) returns json
language sql stable security definer set search_path = public, pg_temp as $$
  select json_build_object(
    'id', p.id, 'name', p.name, 'created_at', p.created_at,
    'creator_profile', p.created_by_profile, 'creator_hero', p.created_by_hero,
    'members', coalesce((
      select json_agg(json_build_object(
               'hero', m.hero_id, 'name', coalesce(nullif(btrim(h.data->>'name'), ''), 'An unnamed hero'),
               'level', h.data->'level', 'class', h.data->>'classId',
               'profile', pr.name, 'profile_id', m.profile_id, 'joined_at', m.joined_at,
               -- HP as last saved (cfSum is written by the app with each save).
               'hp', h.data->'play'->'hp', 'temp', h.data->'play'->'temp',
               'max', h.data->'cfSum'->'max', 'ac', h.data->'cfSum'->'ac',
               -- What's on them: buffs and debuffs, conditions, concentration.
               'fx', h.data->'play'->'effects', 'cond', h.data->'play'->'conditions',
               'exh', h.data->'play'->'exhaustion', 'conc', h.data->'play'->'concentration')
             order by m.joined_at)
        from public.cf_party_members m
        join public.cf_heroes h on h.id = m.hero_id and not h.deleted
        join public.cf_profiles pr on pr.id = m.profile_id and pr.deleted_at is null
       where m.party_id = p.id), '[]'::json),
    'invites', coalesce((
      select json_agg(json_build_object('hero', i.hero_id,
               'name', coalesce(nullif(btrim(h.data->>'name'), ''), 'An unnamed hero'), 'profile', pr.name) order by i.id)
        from public.cf_invites i
        join public.cf_heroes h on h.id = i.hero_id
        join public.cf_profiles pr on pr.id = h.profile_id
       where i.party_id = p.id and i.status = 'pending' and i.created_at > now() - interval '12 hours'), '[]'::json))
  from public.cf_parties p where p.id = p_party and p.deleted_at is null;
$$;

-- Start a party with one of your characters in it.
create or replace function public.cf_party_create(p_profile uuid, p_hero text, p_name text) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare pid uuid;
begin
  perform public.cf_own_hero(p_profile, p_hero);
  perform public.cf_tick(p_profile);
  if char_length(btrim(coalesce(p_name, ''))) not between 1 and 40 then
    raise exception 'cf:bad-name' using errcode = 'P0001';
  end if;
  perform 1 from public.cf_heroes where id = p_hero for update;   -- not while it's joining another
  if exists (select 1 from public.cf_party_members where hero_id = p_hero) then
    raise exception 'cf:in-party' using errcode = 'P0001';
  end if;
  -- Open ones, and ones made in the last day even if they've closed.
  if (select count(*) from public.cf_parties where created_by_profile = p_profile
         and (deleted_at is null or created_at > now() - interval '1 day'))
     >= (public.cf_limits()->>'parties_per_profile')::int then
    raise exception 'cf:parties-full' using errcode = 'P0001';
  end if;
  -- Parties left empty count until cf_prune() removes them, so making and
  -- leaving parties over and over can't get past the cap.
  if (select count(*) from public.cf_parties) >= (public.cf_limits()->>'parties')::int then
    raise exception 'cf:full' using errcode = 'P0001';
  end if;
  insert into public.cf_parties (name, created_by_profile, created_by_hero)
  values (btrim(p_name), p_profile, p_hero)
  returning id into pid;
  insert into public.cf_party_members (hero_id, party_id, profile_id) values (p_hero, pid, p_profile);
  perform public.cf_event(pid, p_hero, null, 'created', json_build_object('party', btrim(p_name))::jsonb, 'applied', false);
  return public.cf_party_json(pid);
end $$;

-- The party, locked, if it's open and p_profile started it.
create or replace function public.cf_my_party(p_profile uuid, p_party uuid) returns public.cf_parties
language plpgsql security definer set search_path = public, pg_temp as $$
declare p public.cf_parties;
begin
  perform public.cf_live(p_profile);
  select * into p from public.cf_parties where id = p_party and deleted_at is null for update;
  if not found then raise exception 'cf:no-party' using errcode = 'P0001'; end if;
  if p.created_by_profile <> p_profile then raise exception 'cf:not-creator' using errcode = 'P0001'; end if;
  return p;
end $$;

-- Every hero, whose it is and the party it's in, if any. Only versions of the
-- app from before invites use it.
create or replace function public.cf_party_heroes() returns json
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(json_agg(json_build_object(
           'hero', h.id, 'name', coalesce(nullif(btrim(h.data->>'name'), ''), 'An unnamed hero'),
           'level', h.data->'level', 'class', h.data->>'classId', 'profile', pr.name,
           'party', m.party_id, 'party_name', pa.name)
           order by lower(pr.name), lower(h.data->>'name')), '[]'::json)
    from public.cf_heroes h
    join public.cf_profiles pr on pr.id = h.profile_id and pr.deleted_at is null
    left join public.cf_party_members m on m.hero_id = h.id
    left join public.cf_parties pa on pa.id = m.party_id
   where not h.deleted;
$$;

-- Versions of the app from before invites call this to add a hero. They show the
-- message to the player.
create or replace function public.cf_party_add(p_profile uuid, p_party uuid, p_hero text) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  raise exception 'heroes now join by invite. Reload the page to get the new version, then invite this hero.' using errcode = 'P0001';
end $$;

-- Finding heroes and parties by name ----------------------------------------
-- p_kind 'hero': heroes whose own or player's name contains the text (id, name,
-- class, level, player). 'party': open parties by name (id, name, size). Needs
-- 3 letters or digits after trimming, else nothing; at most 20, names starting
-- with the text first. The text is matched as typed: % and _ mean nothing here.
-- Callers check who is asking and count the search (cf_tick) themselves.
create or replace function public.cf_search(p_query text, p_kind text) returns json
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare q text := lower(btrim(left(coalesce(p_query, ''), 80)));
begin
  if char_length(regexp_replace(q, '[[:space:][:punct:]]', '', 'g')) < 3 then return '[]'::json; end if;
  if p_kind = 'party' then
    return coalesce((select json_agg(json_build_object('id', x.id, 'name', x.name, 'size', x.size)) from (
      select p.id, p.name, (select count(*) from public.cf_party_members m where m.party_id = p.id) as size
        from public.cf_parties p
       where p.deleted_at is null and strpos(lower(p.name), q) > 0
       order by strpos(lower(p.name), q) > 1, lower(p.name), p.id limit 20) x), '[]'::json);
  end if;
  return coalesce((select json_agg(json_build_object('id', x.id, 'name', x.name, 'class', x.class, 'level', x.level, 'player', x.player)) from (
    select h.id, h.name, h.data->>'classId' as class, h.data->'level' as level, h.player
      from (select h.id, h.data, pr.name as player, coalesce(nullif(btrim(h.data->>'name'), ''), 'An unnamed hero') as name
              from public.cf_heroes h
              join public.cf_profiles pr on pr.id = h.profile_id and pr.deleted_at is null
             where not h.deleted) h
     where strpos(lower(h.name), q) > 0 or strpos(lower(h.player), q) > 0
     order by strpos(lower(h.name), q) <> 1, lower(h.name), lower(h.player), h.id limit 20) x), '[]'::json);
end $$;

-- For players: heroes to invite.
create or replace function public.cf_party_search(p_profile uuid, p_query text) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.cf_live(p_profile);
  perform public.cf_tick(p_profile, 'search');
  return public.cf_search(p_query, 'hero');
end $$;

-- Invites to a party --------------------------------------------------------

-- The party's creator invites a hero. Inviting one that's already in this party,
-- or already invited to it, changes nothing.
create or replace function public.cf_party_invite(p_profile uuid, p_party uuid, p_hero text) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare p public.cf_parties; owner uuid; off boolean;
begin
  p := public.cf_my_party(p_profile, p_party);
  perform public.cf_tick(p_profile);
  perform public.cf_expire();
  select h.profile_id, pr.invites_off into owner, off from public.cf_heroes h
    join public.cf_profiles pr on pr.id = h.profile_id and pr.deleted_at is null
   where h.id = p_hero and not h.deleted;
  if not found then raise exception 'cf:no-hero' using errcode = 'P0001'; end if;
  if exists (select 1 from public.cf_party_members where hero_id = p_hero and party_id = p.id) then
    return public.cf_party_json(p.id);
  end if;
  -- One invite to a hero at a time, so two parties can't both take its last place.
  perform pg_advisory_xact_lock(hashtextextended('cf-invite:' || p_hero, 0));
  if exists (select 1 from public.cf_invites where hero_id = p_hero and party_id = p.id and status = 'pending') then
    return public.cf_party_json(p.id);
  end if;
  if off then raise exception 'cf:invites-off' using errcode = 'P0001'; end if;
  if (select count(*) from public.cf_party_members where party_id = p.id)
     >= (public.cf_limits()->>'party_members')::int then
    raise exception 'cf:party-full' using errcode = 'P0001';
  end if;
  if (select count(*) from public.cf_invites where hero_id = p_hero and status = 'pending')
     >= (public.cf_limits()->>'invites_per_hero')::int then
    raise exception 'cf:invites-full' using errcode = 'P0001';
  end if;
  insert into public.cf_invites (party_id, hero_id) values (p.id, p_hero);
  perform public.cf_nudge_profile(owner);
  return public.cf_party_json(p.id);
end $$;

-- The creator takes an invite back.
create or replace function public.cf_party_uninvite(p_profile uuid, p_party uuid, p_hero text) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare p public.cf_parties;
begin
  p := public.cf_my_party(p_profile, p_party);
  perform public.cf_tick(p_profile);
  update public.cf_invites set status = 'cancelled', resolved_at = now()
   where party_id = p.id and hero_id = p_hero and status = 'pending';
  if found then
    perform public.cf_nudge_profile((select profile_id from public.cf_heroes where id = p_hero));
  end if;
  return public.cf_party_json(p.id);
end $$;

-- The hero's player answers. If the hero is in another party, accepting returns
-- {"ok": false, "switch": that party's name} and changes nothing, unless p_switch
-- says to leave it. Locks: the hero, then the parties in order of id.
create or replace function public.cf_party_answer(p_profile uuid, p_invite bigint, p_accept boolean,
                                                  p_switch boolean default false) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare i public.cf_invites; p public.cf_parties; cur uuid;
begin
  perform public.cf_live(p_profile);
  perform public.cf_tick(p_profile);
  select x.* into i from public.cf_invites x
    join public.cf_heroes h on h.id = x.hero_id and h.profile_id = p_profile and not h.deleted
   where x.id = p_invite;
  if not found then raise exception 'cf:no-invite' using errcode = 'P0001'; end if;
  perform 1 from public.cf_heroes where id = i.hero_id for update;
  select party_id into cur from public.cf_party_members where hero_id = i.hero_id;
  perform 1 from public.cf_parties where id in (i.party_id, cur) order by id for update;
  select * into p from public.cf_parties where id = i.party_id;
  -- Looked at again now that nothing else can change it.
  perform 1 from public.cf_invites where id = i.id and status = 'pending' and created_at > now() - interval '12 hours' for update;
  if not found then raise exception 'cf:no-invite' using errcode = 'P0001'; end if;
  if not coalesce(p_accept, false) then
    update public.cf_invites set status = 'declined', resolved_at = now() where id = i.id;
    perform public.cf_nudge_profile(p.created_by_profile);
    return json_build_object('ok', true);
  end if;
  if p.deleted_at is not null then raise exception 'cf:no-party' using errcode = 'P0001'; end if;
  if cur is distinct from p.id then
    if (select count(*) from public.cf_party_members where party_id = p.id)
       >= (public.cf_limits()->>'party_members')::int then
      raise exception 'cf:party-full' using errcode = 'P0001';
    end if;
    if cur is not null then
      if not coalesce(p_switch, false) then
        return json_build_object('ok', false, 'switch', (select name from public.cf_parties where id = cur));
      end if;
      perform public.cf_party_drop(i.hero_id, 'left', i.hero_id, '{}'::jsonb);
      perform public.cf_nudge('cf-party-' || cur);
    end if;
    insert into public.cf_party_members (hero_id, party_id, profile_id) values (i.hero_id, p.id, p_profile);
    perform public.cf_event(p.id, i.hero_id, null, 'joined', '{}'::jsonb, 'applied', false);
  end if;
  update public.cf_invites set status = 'accepted', resolved_at = now() where id = i.id;
  perform public.cf_nudge_profile(p.created_by_profile);
  perform public.cf_nudge('cf-party-' || p.id);
  return json_build_object('ok', true, 'party', p.id);
end $$;

-- Refuse new invites to any of this profile's heroes, or allow them again.
create or replace function public.cf_set_invites(p_profile uuid, p_off boolean) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.cf_tick(public.cf_live(p_profile));
  update public.cf_profiles set invites_off = coalesce(p_off, false) where id = p_profile;
  return coalesce(p_off, false);
end $$;

-- Take a hero out of its party, with a log line. If it started the party, the
-- longest-standing member takes over; the last one out closes the party.
create or replace function public.cf_party_drop(p_hero text, p_kind text, p_from text, p_payload jsonb)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare pid uuid; p public.cf_parties; nxt public.cf_party_members;
begin
  select party_id into pid from public.cf_party_members where hero_id = p_hero;
  if pid is null then return null; end if;
  select * into p from public.cf_parties where id = pid for update;
  delete from public.cf_party_members where hero_id = p_hero;
  perform public.cf_event(pid, p_from, case when p_kind = 'removed' then p_hero end, p_kind,
                          coalesce(p_payload, '{}'::jsonb), 'applied', false);
  if p.created_by_hero = p_hero then
    select * into nxt from public.cf_party_members where party_id = pid order by joined_at, hero_id limit 1;
    if found then
      update public.cf_parties set created_by_profile = nxt.profile_id, created_by_hero = nxt.hero_id where id = pid;
      perform public.cf_event(pid, nxt.hero_id, null, 'lead', '{}'::jsonb, 'applied', false);
    end if;
  end if;
  update public.cf_parties set deleted_at = now()
   where id = pid and deleted_at is null
     and not exists (select 1 from public.cf_party_members where party_id = pid);
  if found then
    update public.cf_invites set status = 'cancelled', resolved_at = now() where party_id = pid and status = 'pending';
  end if;
  return pid;
end $$;

-- The party's creator takes a hero out (to undo a wrong add, say).
create or replace function public.cf_party_remove(p_profile uuid, p_party uuid, p_hero text) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare p public.cf_parties;
begin
  p := public.cf_my_party(p_profile, p_party);
  perform public.cf_tick(p_profile);
  if not exists (select 1 from public.cf_party_members where hero_id = p_hero and party_id = p.id) then
    raise exception 'cf:not-member' using errcode = 'P0001';
  end if;
  perform public.cf_party_drop(p_hero, 'removed', p.created_by_hero,
          json_build_object('by', (select name from public.cf_profiles where id = p_profile))::jsonb);
  return public.cf_party_json(p.id);
end $$;

-- Take your own hero out of its party.
create or replace function public.cf_party_leave(p_profile uuid, p_hero text) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.cf_own_hero(p_profile, p_hero);
  perform public.cf_tick(p_profile);
  return public.cf_party_drop(p_hero, 'left', p_hero, '{}'::jsonb) is not null;
end $$;

-- A deleted hero leaves its party and its invites are cancelled; the same for a
-- deleted profile's heroes.
create or replace function public.cf_party_on_hero() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.deleted and not old.deleted then
    perform public.cf_party_drop(new.id, 'left', new.id, '{"why":"deleted"}'::jsonb);
    update public.cf_invites set status = 'cancelled', resolved_at = now() where hero_id = new.id and status = 'pending';
  end if;
  return new;
end $$;
create or replace function public.cf_party_on_profile() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare h text;
begin
  if new.deleted_at is not null and old.deleted_at is null then
    update public.cf_invites set status = 'cancelled', resolved_at = now()
     where status = 'pending' and hero_id in (select id from public.cf_heroes where profile_id = new.id);
    for h in select hero_id from public.cf_party_members where profile_id = new.id order by party_id loop
      perform public.cf_party_drop(h, 'left', h, '{"why":"deleted"}'::jsonb);
    end loop;
  end if;
  return new;
end $$;
drop trigger if exists cf_party_on_hero on public.cf_heroes;
create trigger cf_party_on_hero after update of deleted on public.cf_heroes
  for each row execute function public.cf_party_on_hero();
drop trigger if exists cf_party_on_profile on public.cf_profiles;
create trigger cf_party_on_profile after update of deleted_at on public.cf_profiles
  for each row execute function public.cf_party_on_profile();

-- Your character's party and its members, or null.
create or replace function public.cf_party_members(p_profile uuid, p_hero text) returns json
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare pid uuid;
begin
  perform public.cf_own_hero(p_profile, p_hero);
  select party_id into pid from public.cf_party_members where hero_id = p_hero;
  return case when pid is null then null else public.cf_party_json(pid) end;
end $$;

-- The party log as your character sees it: lines after p_after (an event id),
-- and older lines whose status changed after p_changed (so a heal that was
-- undone shows as undone), oldest first, at most 200. Steals are for later
-- phases; they're written so that only the thief sees one, and the target only
-- a caught attempt.
drop function if exists public.cf_party_log(uuid, text, bigint);
create or replace function public.cf_party_log(p_profile uuid, p_hero text, p_after bigint default 0,
                                               p_changed timestamptz default null)
returns json
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare pid uuid;
begin
  perform public.cf_own_hero(p_profile, p_hero);
  select party_id into pid from public.cf_party_members where hero_id = p_hero;
  if pid is null then return '[]'::json; end if;
  return coalesce((
    select json_agg(x order by x.id) from (
      select e.id, e.kind, e.status, e.created_at, e.resolved_at, e.from_hero, e.to_hero,
             coalesce(nullif(btrim(hf.data->>'name'), ''), case when e.from_hero is null then null else 'An unnamed hero' end) as from_name,
             coalesce(nullif(btrim(ht.data->>'name'), ''), case when e.to_hero is null then null else 'An unnamed hero' end) as to_name,
             e.payload
        from public.cf_events e
        left join public.cf_heroes hf on hf.id = e.from_hero
        left join public.cf_heroes ht on ht.id = e.to_hero
       where e.party_id = pid
         and (e.id > coalesce(p_after, 0) or (p_changed is not null and e.resolved_at > p_changed))
         and (e.kind <> 'steal'
              or e.from_hero = p_hero
              or (e.to_hero = p_hero and coalesce((e.payload->>'caught')::boolean, false)))
       order by e.id
       limit 200) x), '[]'::json);
end $$;

-- Sending between party members: heal, temp_hp, give ------------------------
-- A send starts 'pending'. Only the target hero's own devices act on it: they
-- claim it here (pending -> applied) before changing the hero, so it applies
-- once however many devices see it. Items: the sender's device takes the item
-- out first and holds it "on its way"; it goes back if the target declines, the
-- sender cancels, or 24 hours pass, and the sender's device claims that return
-- here (settled_at) so it happens once.

-- Pending sends older than 24 hours expire, and invites older than 12. Called by every send function, so
-- it doesn't wait for the nightly clean-up.
create or replace function public.cf_expire() returns void
language sql security definer set search_path = public, pg_temp as $$
  update public.cf_events set status = 'expired', resolved_at = now(),
         settled_at = case when kind = 'give' then null else now() end
   where status = 'pending' and kind <> 'buff_end' and created_at < now() - interval '24 hours';
  update public.cf_invites set status = 'expired', resolved_at = now()
   where status = 'pending' and created_at < now() - interval '12 hours';
$$;

-- Send healing, temporary HP or an item to another hero in your party.
-- p_key is the sending device's own id for this send: sending again with the
-- same key returns the first send instead of making another.
-- heal / temp_hp payload: {"amount": 1-999, "spell"?: text, "roll"?: text}
-- give payload: {"item": {"name": ..., ...}, "qty": 1-999}
--           or coins: {"coins": copper 1-10,000,000, "n": the amount typed, "unit": pp|gp|ep|sp|cp}
-- buff payload: {"name": 1-40, "type": buff|debuff, "note"?: <=160, "dur"?: <=24, "conc"?: bool,
--                "spell"?: <=60, "hp"?: 0-50 (Aid), "ac"?: 0-5, "group"?: key (one cast, at most 3 targets)}
-- buff_end payload: {"ref": the buff's key, "name"?: <=40, "why"?: <=60}. It ends the
--   buff (caster to target) or tells the caster it ended (target to caster). It never
--   expires, so it still reaches a device that was offline.
create or replace function public.cf_send(p_profile uuid, p_from text, p_to text, p_kind text,
                                          p_payload jsonb, p_key text) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare pid uuid; e public.cf_events; amt int; q int; rate int; t text;
begin
  perform public.cf_own_hero(p_profile, p_from);
  if p_key is null or p_key !~ '^[A-Za-z0-9_-]{8,64}$' then raise exception 'cf:bad-key' using errcode = 'P0001'; end if;
  select * into e from public.cf_events where from_hero = p_from and client_key = p_key;
  if found then
    return json_build_object('id', e.id, 'status', e.status, 'created_at', e.created_at, 'again', true);
  end if;
  perform public.cf_tick(p_profile);
  perform public.cf_expire();
  if p_kind not in ('heal', 'temp_hp', 'give', 'buff', 'buff_end') then raise exception 'cf:bad-kind' using errcode = 'P0001'; end if;
  select party_id into pid from public.cf_party_members where hero_id = p_from;
  if pid is null or p_to = p_from
     or not exists (select 1 from public.cf_party_members m join public.cf_heroes h on h.id = m.hero_id and not h.deleted
                     where m.hero_id = p_to and m.party_id = pid) then
    raise exception 'cf:not-member' using errcode = 'P0001';
  end if;
  if jsonb_typeof(p_payload) is distinct from 'object' then raise exception 'cf:bad-payload' using errcode = 'P0001'; end if;
  if p_kind in ('heal', 'temp_hp') then
    amt := case when jsonb_typeof(p_payload->'amount') = 'number' then (p_payload->>'amount')::numeric::int end;
    if amt is null or amt not between 0 and 999 then raise exception 'cf:bad-payload' using errcode = 'P0001'; end if;
  elsif p_kind = 'buff' then
    if char_length(coalesce(p_payload->>'name', '')) not between 1 and 40
       or coalesce(p_payload->>'type', '') not in ('buff', 'debuff') then
      raise exception 'cf:bad-payload' using errcode = 'P0001';
    end if;
    foreach t in array array['note', 'dur', 'spell', 'group'] loop
      if p_payload ? t and (jsonb_typeof(p_payload->t) is distinct from 'string'
         or char_length(p_payload->>t) > case t when 'note' then 160 when 'dur' then 24 when 'spell' then 60 else 64 end) then
        raise exception 'cf:bad-payload' using errcode = 'P0001';
      end if;
    end loop;
    if (p_payload ? 'conc' and jsonb_typeof(p_payload->'conc') is distinct from 'boolean')
       or (p_payload ? 'hp' and (jsonb_typeof(p_payload->'hp') is distinct from 'number' or (p_payload->>'hp') !~ '^[0-9]{1,2}$'
                                 or (p_payload->>'hp')::int > 50))
       or (p_payload ? 'ac' and (jsonb_typeof(p_payload->'ac') is distinct from 'number' or (p_payload->>'ac') !~ '^[0-5]$')) then
      raise exception 'cf:bad-payload' using errcode = 'P0001';
    end if;
    -- One cast reaches at most 3 heroes.
    if p_payload ? 'group' and (select count(*) from public.cf_events where from_hero = p_from and kind = 'buff'
                                   and payload->>'group' = p_payload->>'group') >= 3 then
      raise exception 'cf:too-many' using errcode = 'P0001';
    end if;
  elsif p_kind = 'buff_end' then
    if coalesce(p_payload->>'ref', '') !~ '^[A-Za-z0-9_-]{8,64}$'
       or (p_payload ? 'name' and char_length(p_payload->>'name') > 40)
       or (p_payload ? 'why' and char_length(p_payload->>'why') > 60) then
      raise exception 'cf:bad-payload' using errcode = 'P0001';
    end if;
  elsif p_payload ? 'coins' then
    -- Coins: whole copper, 1 cp to 100,000 gp, and the amount as the sender
    -- typed it (n of unit) for the log, which must come to the same copper.
    rate := case p_payload->>'unit' when 'pp' then 1000 when 'gp' then 100 when 'ep' then 50
                                     when 'sp' then 10 when 'cp' then 1 end;
    -- First the shape (whole numbers of at most 8 digits), then the values.
    if rate is null or p_payload ? 'item'
       or jsonb_typeof(p_payload->'coins') is distinct from 'number' or (p_payload->>'coins') !~ '^[0-9]{1,8}$'
       or jsonb_typeof(p_payload->'n') is distinct from 'number' or (p_payload->>'n') !~ '^[0-9]{1,8}$' then
      raise exception 'cf:bad-payload' using errcode = 'P0001';
    end if;
    if (p_payload->>'coins')::bigint not between 1 and 10000000
       or (p_payload->>'n')::bigint * rate <> (p_payload->>'coins')::bigint then
      raise exception 'cf:bad-payload' using errcode = 'P0001';
    end if;
  else
    q := case when jsonb_typeof(p_payload->'qty') = 'number' then (p_payload->>'qty')::numeric::int end;
    if q is null or q not between 1 and 999 or jsonb_typeof(p_payload->'item') is distinct from 'object'
       or char_length(coalesce(p_payload->'item'->>'name', '')) not between 1 and 80 then
      raise exception 'cf:bad-payload' using errcode = 'P0001';
    end if;
  end if;
  if not public.cf_event_room(pid) then raise exception 'cf:full' using errcode = 'P0001'; end if;
  insert into public.cf_events (party_id, from_hero, to_hero, kind, payload, status, client_key)
  values (pid, p_from, p_to, p_kind, p_payload, 'pending', p_key)
  returning * into e;
  return json_build_object('id', e.id, 'status', e.status, 'created_at', e.created_at, 'party', pid);
end $$;

-- What your profile's devices have to act on: sends to your heroes that are
-- pending, or undone after they were applied (to reverse), and items your
-- heroes sent that are resolved but not yet settled (to take back or let go).
-- Also the parties your heroes are in and your own channel's name (topic), so
-- the app can listen for nudges, and invites waiting for your answer.
create or replace function public.cf_inbox(p_profile uuid) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.cf_live(p_profile);
  perform public.cf_expire();
  return json_build_object(
    'topic', (select topic from public.cf_profiles where id = p_profile),
    'invites_off', (select invites_off from public.cf_profiles where id = p_profile),
    'invites', coalesce((
    select json_agg(w order by w.id) from (
      select i.id, i.hero_id as hero, coalesce(nullif(btrim(h.data->>'name'), ''), 'An unnamed hero') as hero_name,
             i.party_id, p.name as party, i.created_at,
             coalesce(nullif(btrim(hb.data->>'name'), ''), 'An unnamed hero') as by, pr.name as player
        from public.cf_invites i
        join public.cf_heroes h on h.id = i.hero_id and h.profile_id = p_profile and not h.deleted
        join public.cf_parties p on p.id = i.party_id and p.deleted_at is null
        join public.cf_profiles pr on pr.id = p.created_by_profile
        left join public.cf_heroes hb on hb.id = p.created_by_hero
       where i.status = 'pending'
       order by i.id limit 50) w), '[]'::json),
    'parties', coalesce((select json_agg(distinct m.party_id) from public.cf_party_members m
                          join public.cf_heroes h on h.id = m.hero_id and not h.deleted
                         where m.profile_id = p_profile), '[]'::json),
    'events', coalesce((
    select json_agg(x order by x.id) from (
      select e.id, e.kind, e.status, e.created_at, e.applied_at, e.from_hero, e.to_hero, e.payload, e.party_id,
             e.client_key,
             -- For a buff_end: where the buff it ends stands (pending, applied, ...).
             case when e.kind = 'buff_end' then (
               select b.status from public.cf_events b
                where b.kind = 'buff' and b.client_key = e.payload->>'ref'
                  and ((b.from_hero = e.from_hero and b.to_hero = e.to_hero)
                    or (b.from_hero = e.to_hero and b.to_hero = e.from_hero))
                limit 1) end as ref_status,
             coalesce(nullif(btrim(hf.data->>'name'), ''), 'An unnamed hero') as from_name,
             coalesce(nullif(btrim(ht.data->>'name'), ''), 'An unnamed hero') as to_name,
             ht.profile_id = p_profile as to_me
        from public.cf_events e
        join public.cf_heroes hf on hf.id = e.from_hero
        join public.cf_heroes ht on ht.id = e.to_hero
       where e.kind in ('heal', 'temp_hp', 'give', 'buff', 'buff_end')
         and ((ht.profile_id = p_profile and not ht.deleted
               and (e.status = 'pending' or (e.status = 'undone' and e.applied_at is not null and e.settled_at is null)))
           or (hf.profile_id = p_profile and e.kind = 'give' and e.status <> 'pending' and e.settled_at is null))
       order by e.id
       limit 100) x), '[]'::json),
    -- Buffs in force to or from your heroes (sent or on, not ended or undone, last
    -- 30 days), so every device can put its copy of a hero right after two
    -- devices changed it at once.
    'fx', coalesce((
    select json_agg(y order by y.at) from (
      select b.client_key as ref, b.from_hero as "from", b.to_hero as "to", b.status, b.payload, b.created_at as at,
             coalesce(nullif(btrim(hf.data->>'name'), ''), 'An unnamed hero') as from_name,
             coalesce(nullif(btrim(ht.data->>'name'), ''), 'An unnamed hero') as to_name
        from public.cf_events b
        join public.cf_heroes hf on hf.id = b.from_hero
        join public.cf_heroes ht on ht.id = b.to_hero
       where b.kind = 'buff' and b.status in ('pending', 'applied') and b.created_at > now() - interval '30 days'
         and (hf.profile_id = p_profile or ht.profile_id = p_profile)
         and not exists (select 1 from public.cf_events x
                          where x.kind = 'buff_end' and x.status in ('pending', 'applied')
                            and x.payload->>'ref' = b.client_key
                            and ((x.from_hero = b.from_hero and x.to_hero = b.to_hero)
                              or (x.from_hero = b.to_hero and x.to_hero = b.from_hero)))
       order by b.id desc
       limit 200) y), '[]'::json),
    -- Healing and temporary HP applied to your heroes over 20 seconds ago that no
    -- save has included. A device whose copy of the hero has no record of one
    -- applies it (its change was lost: another device saved the hero at the same
    -- moment, or the device that claimed it closed before saving).
    'hp', coalesce((
    select json_agg(z order by z.id) from (
      select e.id, e.kind, e.to_hero, e.payload, e.applied_at
        from public.cf_events e
        join public.cf_heroes ht on ht.id = e.to_hero and ht.profile_id = p_profile and not ht.deleted
       where e.kind in ('heal', 'temp_hp') and e.status = 'applied' and e.saved_at is null
         and e.applied_at < now() - interval '20 seconds'
       order by e.id
       limit 100) z), '[]'::json));
end $$;

-- Act on a send. Each step changes the row only if it's still in the state the
-- step needs, so only one caller wins; "ok" says whether this one did.
--   apply   (target)  pending -> applied (a give: accepted)
--   decline (target)  a pending give -> declined
--   undo    (sender, within 10 seconds of sending) pending or applied -> undone;
--           (target, within an hour) applied heal or temp_hp -> undone
--   settle  (target)  an undone heal or temp_hp that was applied: about to reverse it
--           (sender)  a resolved give: about to take the item back, or let it go
create or replace function public.cf_resolve(p_profile uuid, p_event bigint, p_action text) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare e public.cf_events; tp uuid; fp uuid; n int := 0;
begin
  perform public.cf_live(p_profile);
  perform public.cf_tick(p_profile);
  perform public.cf_expire();
  select * into e from public.cf_events where id = p_event and kind in ('heal', 'temp_hp', 'give', 'buff', 'buff_end') for update;
  if not found then raise exception 'cf:no-event' using errcode = 'P0001'; end if;
  select profile_id into tp from public.cf_heroes where id = e.to_hero;
  select profile_id into fp from public.cf_heroes where id = e.from_hero;
  if p_action = 'apply' and tp = p_profile then
    update public.cf_events set status = 'applied', applied_at = now(), resolved_at = now(),
           settled_at = case when kind = 'give' then null else now() end
     where id = e.id and status = 'pending';
    get diagnostics n = row_count;
  elsif p_action = 'decline' and tp = p_profile and e.kind = 'give' then
    update public.cf_events set status = 'declined', resolved_at = now() where id = e.id and status = 'pending';
    get diagnostics n = row_count;
  elsif p_action = 'undo' and fp = p_profile then
    if e.created_at < now() - interval '15 seconds' then raise exception 'cf:too-late' using errcode = 'P0001'; end if;
    update public.cf_events set status = 'undone', resolved_at = now(),
           -- Nothing to reverse unless it was applied; an item still goes back.
           settled_at = case when kind = 'give' then null when applied_at is null then now() else null end
     where id = e.id and (status = 'pending' or (status = 'applied' and kind <> 'give'));
    get diagnostics n = row_count;
  elsif p_action = 'undo' and tp = p_profile and e.kind in ('heal', 'temp_hp') then
    if e.applied_at < now() - interval '1 hour' then raise exception 'cf:too-late' using errcode = 'P0001'; end if;
    update public.cf_events set status = 'undone', resolved_at = now(), settled_at = null
     where id = e.id and status = 'applied';
    get diagnostics n = row_count;
  elsif p_action = 'settle' and tp = p_profile and e.kind <> 'give' then
    update public.cf_events set settled_at = now()
     where id = e.id and status = 'undone' and applied_at is not null and settled_at is null;
    get diagnostics n = row_count;
  elsif p_action = 'settle' and fp = p_profile and e.kind = 'give' then
    update public.cf_events set settled_at = now()
     where id = e.id and status <> 'pending' and settled_at is null;
    get diagnostics n = row_count;
  elsif p_action in ('apply', 'decline', 'undo', 'settle') then
    raise exception 'cf:not-yours' using errcode = 'P0001';
  else
    raise exception 'cf:bad-action' using errcode = 'P0001';
  end if;
  select * into e from public.cf_events where id = e.id;
  return json_build_object('ok', n > 0, 'status', e.status, 'applied', e.applied_at is not null,
                           'settled', e.settled_at is not null);
end $$;

-- Maintenance: run by the database (scheduled below), never by the website --

-- Removes profiles deleted over 30 days ago (with their characters). Keeps
-- every copy from the last 30 days, then the newest per character per day up
-- to 180 days, then one per week. Clears old rate counters and portraits that
-- nothing refers to, party log lines older than 30 days, answered invites older
-- than 7 days, and parties closed over 30 days ago.
create or replace function public.cf_prune() returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  delete from public.cf_profiles where deleted_at < now() - interval '30 days';
  delete from public.cf_versions v using (
    select id, row_number() over (
             partition by hero_id,
               case when created_at > now() - interval '180 days'
                    then date_trunc('day', created_at) else date_trunc('week', created_at) end
             order by created_at desc) as n
      from public.cf_versions where created_at < now() - interval '30 days') old
   where v.id = old.id and old.n > 1;
  delete from public.cf_rate where minute < now() - interval '1 hour';
  perform public.cf_expire();
  delete from public.cf_invites where status <> 'pending' and created_at < now() - interval '7 days';
  -- Not an item that hasn't got back to its sender yet (it would be lost),
  -- unless no device of theirs has picked it up in 180 days.
  delete from public.cf_events where created_at < now() - interval '30 days'
     and not (kind = 'give' and settled_at is null and created_at > now() - interval '180 days');
  -- Parties closed (everyone left) over 30 days ago, once their log is gone.
  delete from public.cf_parties p
   where p.deleted_at < now() - interval '30 days'
     and not exists (select 1 from public.cf_party_members m where m.party_id = p.id);
  delete from public.cf_portraits p
   where p.created_at < now() - interval '1 day'
     and not exists (select 1 from public.cf_heroes h where h.data->'details'->>'portrait' = 'cfimg:' || p.hash)
     and not exists (select 1 from public.cf_versions v where v.data->'details'->>'portrait' = 'cfimg:' || p.hash);
end $$;

-- Who may call what.
revoke execute on function public.cf_tick(uuid, text), public.cf_nudge(text), public.cf_nudge_profile(uuid),
  public.cf_search(text, text), public.cf_live(uuid), public.cf_prune(), public.cf_limits(),
  public.cf_keep(text, uuid, jsonb, boolean, timestamptz, text),
  public.cf_own_hero(uuid, text), public.cf_event(uuid, text, text, text, jsonb, text, boolean),
  public.cf_party_json(uuid), public.cf_my_party(uuid, uuid), public.cf_event_room(uuid),
  public.cf_party_drop(text, text, text, jsonb), public.cf_party_on_hero(), public.cf_party_on_profile(),
  public.cf_expire()
  from public, anon, authenticated;
drop function if exists public.cf_party_close_empty(uuid);
grant execute on function
  public.cf_profiles(), public.cf_deleted_profiles(), public.cf_add_profile(text),
  public.cf_delete_profile(uuid), public.cf_restore_profile(uuid),
  public.cf_pull(uuid, timestamptz), public.cf_profile_heroes(uuid),
  public.cf_save(uuid, text, integer, jsonb, boolean, boolean),
  public.cf_history(uuid, text), public.cf_deleted_heroes(uuid), public.cf_version(uuid, bigint),
  public.cf_put_portrait(text, text), public.cf_get_portraits(text[]),
  public.cf_party_heroes(), public.cf_party_create(uuid, text, text),
  public.cf_party_add(uuid, uuid, text), public.cf_party_remove(uuid, uuid, text),
  public.cf_party_leave(uuid, text), public.cf_party_members(uuid, text),
  public.cf_party_log(uuid, text, bigint, timestamptz),
  public.cf_send(uuid, text, text, text, jsonb, text), public.cf_inbox(uuid),
  public.cf_resolve(uuid, bigint, text),
  public.cf_party_search(uuid, text), public.cf_party_invite(uuid, uuid, text),
  public.cf_party_uninvite(uuid, uuid, text), public.cf_party_answer(uuid, bigint, boolean, boolean),
  public.cf_set_invites(uuid, boolean)
  to anon, authenticated;

-- Run cf_prune() every night at 03:17 UTC, if pg_cron is available (it is on
-- Supabase; turn it on under Database > Extensions if this step says it is not).
do $$
begin
  create extension if not exists pg_cron;
  perform cron.unschedule(jobid) from cron.job where jobname = 'cf-prune';
  perform cron.schedule('cf-prune', '17 3 * * *', 'select public.cf_prune()');
exception when others then
  raise notice 'pg_cron is not available, so old copies will not be thinned out: %', sqlerrm;
end $$;
