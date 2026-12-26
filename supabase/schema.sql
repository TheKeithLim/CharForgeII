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
-- * DM tables: a DM's map, on another site, makes a table and gets a key to it
--   (cf_table_create). With the key it can invite heroes and parties. Once a
--   hero's player joins, and until they leave, it can read that hero's name,
--   portrait, HP, AC, speed and darkvision, and send it damage and healing.
--   Those are claimed by the hero's own devices, like party sends.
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
-- When a save of the target hero first included an applied heal / temp_hp / damage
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
drop index if exists public.cf_events_unsaved;
create index if not exists cf_events_unsaved_hp on public.cf_events (to_hero, id)
  where status = 'applied' and saved_at is null and kind in ('heal', 'temp_hp', 'damage');
create index if not exists cf_events_unsaved_cond on public.cf_events (to_hero, id)
  where kind = 'condition' and status in ('pending', 'applied') and saved_at is null;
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

-- DM tables. Only a hash of a table's key is kept. read_at is when the DM's map
-- last read it. party_made: the party was started from this table, so heroes
-- that join the table are added to it; otherwise its creator approves each one.
create table if not exists public.cf_tables (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 1 and 60),
  key_hash text not null unique,
  room text,
  channel text,
  party_id uuid references public.cf_parties (id) on delete set null,
  party_made boolean not null default false,
  created_at timestamptz not null default now(),
  read_at timestamptz not null default now()
);

-- Heroes whose players joined. A hero is at one table at most.
create table if not exists public.cf_table_members (
  hero_id text primary key references public.cf_heroes (id) on delete cascade,
  table_id uuid not null references public.cf_tables (id) on delete cascade,
  joined_at timestamptz not null default now()
);
create index if not exists cf_table_members_table on public.cf_table_members (table_id, joined_at);
-- The hero's initiative at its table: what the DM's map last said (init_state)
-- for which roll (init_roll), and that roll's total. It goes with this row when
-- the hero leaves, and counts for 12 hours after its last change.
alter table public.cf_table_members add column if not exists init_roll text;
alter table public.cf_table_members add column if not exists init_state text;
alter table public.cf_table_members add column if not exists init_total integer;
alter table public.cf_table_members add column if not exists init_die integer;
alter table public.cf_table_members add column if not exists init_mode text;
alter table public.cf_table_members add column if not exists init_by text;
alter table public.cf_table_members add column if not exists init_at timestamptz;

-- When a sheet opens the map, the map gets a random ticket in its address and
-- the database a hash of it, so the map can tell which hero's player opened it.
create table if not exists public.cf_table_tickets (
  hero_id text not null references public.cf_table_members (hero_id) on delete cascade,
  hash text not null,
  created_at timestamptz not null default clock_timestamp(),
  primary key (hero_id, hash)
);

-- Invites to a table: one row per hero (party_id when it was asked through its
-- party), and one row per party asked (no hero_id), whose status comes from its
-- heroes' rows. A new invite replaces the old one.
create table if not exists public.cf_table_invites (
  id bigserial primary key,
  table_id uuid not null references public.cf_tables (id) on delete cascade,
  hero_id text references public.cf_heroes (id) on delete cascade,
  party_id uuid references public.cf_parties (id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'joined', 'declined', 'expired')),
  created_at timestamptz not null default now(),
  check (hero_id is not null or party_id is not null)
);
create unique index if not exists cf_table_invites_hero on public.cf_table_invites (table_id, hero_id) where hero_id is not null;
create unique index if not exists cf_table_invites_party on public.cf_table_invites (table_id, party_id) where hero_id is null;
create index if not exists cf_table_invites_open on public.cf_table_invites (hero_id) where status = 'pending';

-- Tables a profile takes no invites from.
create table if not exists public.cf_table_blocks (
  profile_id uuid not null references public.cf_profiles (id) on delete cascade,
  table_id uuid not null references public.cf_tables (id) on delete cascade,
  primary key (profile_id, table_id)
);

-- Heroes at a table whose party isn't theirs, waiting for its creator to say yes.
-- switch: the hero's player agreed to leave the party it's in.
create table if not exists public.cf_party_asks (
  id bigserial primary key,
  party_id uuid not null references public.cf_parties (id) on delete cascade,
  hero_id text not null references public.cf_heroes (id) on delete cascade,
  table_id uuid not null references public.cf_tables (id) on delete cascade,
  switch boolean not null default false,
  created_at timestamptz not null default now(),
  unique (party_id, hero_id)
);
-- Heroes a party's creator took out: a table doesn't add them back.
create table if not exists public.cf_party_out (
  party_id uuid not null references public.cf_parties (id) on delete cascade,
  hero_id text not null,
  primary key (party_id, hero_id)
);

-- Damage and healing from a table are events too: table_id is set, from_hero
-- isn't, and party_id is the party the hero was in, if any (for its log).
-- So are conditions (kind 'condition'), which have no party_id and no log line.
alter table public.cf_events add column if not exists table_id uuid references public.cf_tables (id) on delete cascade;
alter table public.cf_events alter column party_id drop not null;
alter table public.cf_events drop constraint if exists cf_events_home_check;
alter table public.cf_events add constraint cf_events_home_check check (party_id is not null or table_id is not null);
-- For a table's damage or healing that the DM took back after it was applied
-- (undone, cf_table_undo), saved_at is when a save first no longer had it.
create index if not exists cf_events_table_undone on public.cf_events (to_hero, id)
  where status = 'undone' and applied_at is not null and table_id is not null;
create unique index if not exists cf_events_table_key on public.cf_events (table_id, client_key) where table_id is not null;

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
alter table public.cf_tables enable row level security;
alter table public.cf_table_members enable row level security;
alter table public.cf_table_invites enable row level security;
alter table public.cf_table_blocks enable row level security;
alter table public.cf_table_tickets enable row level security;
alter table public.cf_party_asks enable row level security;
alter table public.cf_party_out enable row level security;
revoke all on public.cf_profiles, public.cf_heroes, public.cf_versions, public.cf_portraits,
  public.cf_rate, public.cf_parties, public.cf_party_members, public.cf_events, public.cf_invites,
  public.cf_tables, public.cf_table_members, public.cf_table_invites, public.cf_table_blocks, public.cf_table_tickets, public.cf_party_asks, public.cf_party_out
  from anon, authenticated, public;
revoke all on sequence public.cf_versions_id_seq, public.cf_events_id_seq, public.cf_invites_id_seq,
  public.cf_table_invites_id_seq, public.cf_party_asks_id_seq from anon, authenticated, public;

-- Internal helpers ---------------------------------------------------------

create or replace function public.cf_limits() returns json
language sql immutable as $$
  select json_build_object('profiles', 1000, 'heroes_per_profile', 30, 'portraits', 300,
                           'versions_per_day', 500, 'versions_per_profile_day', 40,
                           'writes_per_minute', 1500, 'writes_per_profile_minute', 60,
                           'searches_per_profile_minute', 30,
                           'parties', 200, 'parties_per_profile', 3, 'party_members', 8,
                           'events_per_day', 10000, 'events_per_party_day', 600,
                           'invites_per_hero', 5,
                           'tables', 500, 'table_heroes', 20,
                           'hp_per_table_minute', 60, 'events_per_table_day', 600);
$$;

-- Count a call against this minute's limits: the profile's (when there is one;
-- a DM table's id counts the same way) and, for changes, the site's. The site's count is spread over 16 rows, so saves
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
    if c > (lim->>case p_kind when 'search' then 'searches_per_profile_minute' when 'hp' then 'hp_per_table_minute'
                       else 'writes_per_profile_minute' end)::int then
      raise exception 'cf:rate' using errcode = 'P0001';
    end if;
  end if;
  if p_kind in ('write', 'hp') then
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
  select * into cur from public.cf_heroes where id = p_id for no key update;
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
  -- The damage, healing and temporary HP this copy includes can't be lost any more.
  update public.cf_events set saved_at = now()
   where to_hero = p_id and status = 'applied' and saved_at is null and kind in ('heal', 'temp_hp', 'damage')
     and p_data->'play'->'cfApplied' ? id::text;
  -- Conditions too, and an earlier change to the same condition that was lost:
  -- the last one counts.
  update public.cf_events e set saved_at = now()
   where to_hero = p_id and status = 'applied' and saved_at is null and kind = 'condition'
     and (p_data->'play'->'cfApplied' ? id::text
          or (e.payload->>'condition' <> 'concentrating' and exists (
                select 1 from public.cf_events n
                 where n.to_hero = p_id and n.kind = 'condition' and n.status = 'applied' and n.id > e.id
                   and n.payload->>'condition' = e.payload->>'condition'
                   and p_data->'play'->'cfApplied' ? n.id::text)));
  -- A hit or heal the DM took back: done once a copy without it is saved (never
  -- there, or marked as reversed), and to do again if an old copy with it comes back.
  update public.cf_events e set saved_at = case when x.has then null else now() end,
         settled_at = case when x.has then null else e.settled_at end
    from (select n.id, coalesce(p_data->'play'->'cfApplied' ? n.id::text
                                and not coalesce(p_data->'play'->'cfApplied'->(n.id::text) ? 'u', false), false) as has
            from public.cf_events n
           where n.to_hero = p_id and n.status = 'undone' and n.applied_at is not null and n.table_id is not null) x
   where e.id = x.id and e.status = 'undone' and e.kind in ('damage', 'heal') and x.has = (e.saved_at is not null);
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
           where party_id = p_party and table_id is null and created_at > now() - interval '1 day')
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
  perform 1 from public.cf_heroes where id = p_hero for no key update;   -- not while it's joining another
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
  select * into p from public.cf_parties where id = p_party and deleted_at is null for no key update;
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

-- Invites waiting for a hero's player, to parties and to tables.
create or replace function public.cf_invites_waiting(p_hero text) returns bigint
language sql stable security definer set search_path = public, pg_temp as $$
  select (select count(*) from public.cf_invites where hero_id = p_hero and status = 'pending')
       + (select count(*) from public.cf_table_invites where hero_id = p_hero and status = 'pending');
$$;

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
  if public.cf_invites_waiting(p_hero) >= (public.cf_limits()->>'invites_per_hero')::int then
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
  perform 1 from public.cf_heroes where id = i.hero_id for no key update;
  select party_id into cur from public.cf_party_members where hero_id = i.hero_id;
  perform 1 from public.cf_parties where id in (i.party_id, cur) order by id for no key update;
  select * into p from public.cf_parties where id = i.party_id;
  -- Looked at again now that nothing else can change it.
  perform 1 from public.cf_invites where id = i.id and status = 'pending' and created_at > now() - interval '12 hours' for no key update;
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
  delete from public.cf_party_asks where hero_id = i.hero_id and party_id = p.id;
  delete from public.cf_party_out where hero_id = i.hero_id and party_id = p.id;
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
  select * into p from public.cf_parties where id = pid for no key update;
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
  insert into public.cf_party_out (party_id, hero_id) values (p.id, p_hero) on conflict do nothing;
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

-- Take a hero away from its DM table. Changes from the table that no device has
-- picked up are dropped, unless p_keep.
create or replace function public.cf_table_drop(p_hero text, p_keep boolean) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare tid uuid;
begin
  -- Waits for a change being sent right now (cf_table_hp holds this row).
  delete from public.cf_table_members where hero_id = p_hero returning table_id into tid;
  if tid is null then return null; end if;
  delete from public.cf_table_invites where table_id = tid and hero_id = p_hero and status <> 'pending';
  delete from public.cf_party_asks where table_id = tid and hero_id = p_hero;
  if not p_keep then
    update public.cf_events set status = 'declined', resolved_at = now(), settled_at = now()
     where to_hero = p_hero and table_id = tid and status = 'pending';
  end if;
  return tid;
end $$;

-- A deleted hero leaves its party and its table, and its invites are cancelled;
-- the same for a deleted profile's heroes.
create or replace function public.cf_party_on_hero() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.deleted and not old.deleted then
    perform public.cf_party_drop(new.id, 'left', new.id, '{"why":"deleted"}'::jsonb);
    update public.cf_invites set status = 'cancelled', resolved_at = now() where hero_id = new.id and status = 'pending';
    perform public.cf_table_drop(new.id, false);
    delete from public.cf_table_invites where hero_id = new.id;
    delete from public.cf_party_asks where hero_id = new.id;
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
    for h in select id from public.cf_heroes where profile_id = new.id order by id loop
      perform public.cf_table_drop(h, false);
    end loop;
    delete from public.cf_table_invites where hero_id in (select id from public.cf_heroes where profile_id = new.id);
    delete from public.cf_party_asks where hero_id in (select id from public.cf_heroes where profile_id = new.id);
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

-- Table invites end after 12 hours, or 5 minutes after the DM's map last read the
-- table. For one table, or all.
create or replace function public.cf_table_expire(p_table uuid default null) returns void
language sql security definer set search_path = public, pg_temp as $$
  update public.cf_table_invites set status = 'expired' where id in (
    select i.id from public.cf_table_invites i join public.cf_tables t on t.id = i.table_id
     where i.status = 'pending' and i.hero_id is not null and (p_table is null or i.table_id = p_table)
       and (i.created_at < now() - interval '12 hours'
            or greatest(i.created_at, t.read_at) < now() - interval '5 minutes')
       for no key update of i skip locked);
$$;

-- Pending sends older than 24 hours expire, a DM table's HP changes after 14 days
-- (its conditions after 24 hours, like the rest), and
-- invites after 12 hours. Called by every send function, so it doesn't wait for
-- the nightly clean-up.
create or replace function public.cf_expire() returns void
language sql security definer set search_path = public, pg_temp as $$
  update public.cf_events set status = 'expired', resolved_at = now(),
         settled_at = case when kind = 'give' then null else now() end
   where status = 'pending' and kind <> 'buff_end'
     and created_at < now() - case when table_id is null or kind = 'condition' then interval '24 hours' else interval '14 days' end;
  update public.cf_invites set status = 'expired', resolved_at = now()
   where status = 'pending' and created_at < now() - interval '12 hours';
  select public.cf_table_expire();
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
-- What comes from DM tables is under its own names, so that versions of the app
-- that don't know about damage never see it: tables (where your heroes are),
-- table_invites, table_events (HP), table_undos (HP changes taken back), table_conditions, table_initiative,
-- taken and undoing (changes and undos a device is busy with), asks (heroes wanting to join a party you run) and blocked (tables you take no invites from).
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
    'tables', coalesce((
    select json_agg(json_build_object('hero', m.hero_id, 'id', t.id, 'name', t.name, 'room', t.room, 'channel', t.channel,
             'joined_at', m.joined_at, 'party', p.id, 'party_name', p.name) order by m.joined_at)
      from public.cf_table_members m
      join public.cf_heroes h on h.id = m.hero_id and h.profile_id = p_profile and not h.deleted
      join public.cf_tables t on t.id = m.table_id
      left join public.cf_parties p on p.id = t.party_id and p.deleted_at is null), '[]'::json),
    -- at: the table the hero would leave. party: the one the hero could join with
    -- the table (asks: its creator would have to agree). mine: the party it's in.
    'table_invites', coalesce((
    select json_agg(json_build_object('id', i.id, 'hero', i.hero_id,
             'hero_name', coalesce(nullif(btrim(h.data->>'name'), ''), 'An unnamed hero'),
             'table_id', t.id, 'table', t.name, 'room', t.room, 'channel', t.channel, 'created_at', i.created_at,
             'at', (select t2.name from public.cf_table_members m join public.cf_tables t2 on t2.id = m.table_id
                     where m.hero_id = i.hero_id),
             'party', p.name, 'asks', p.id is not null and not t.party_made and p.created_by_profile <> p_profile,
             'mine', (select p2.name from public.cf_party_members m join public.cf_parties p2 on p2.id = m.party_id
                       where m.hero_id = i.hero_id)) order by i.id)
      from public.cf_table_invites i
      join public.cf_heroes h on h.id = i.hero_id and h.profile_id = p_profile and not h.deleted
      join public.cf_tables t on t.id = i.table_id
      left join public.cf_parties p on p.id = t.party_id and p.deleted_at is null
           and not exists (select 1 from public.cf_party_members m where m.party_id = p.id and m.hero_id = i.hero_id)
           and not exists (select 1 from public.cf_party_out o where o.party_id = p.id and o.hero_id = i.hero_id)
     where i.status = 'pending'), '[]'::json),
    -- Pending, or claimed over 20 seconds ago and in no save since (like "hp"
    -- below). late: over 24 hours old, so the player decides.
    'table_events', coalesce((
    select json_agg(x order by x.id) from (
      select e.id, e.kind, e.status, e.to_hero, coalesce(nullif(btrim(h.data->>'name'), ''), 'An unnamed hero') as to_name,
             e.payload, t.name as table, e.created_at < now() - interval '24 hours' as late, e.created_at
        from public.cf_events e
        join public.cf_heroes h on h.id = e.to_hero and h.profile_id = p_profile and not h.deleted
        join public.cf_tables t on t.id = e.table_id
       where e.kind in ('damage', 'heal')
         and (e.status = 'pending'
              or (e.status = 'applied' and e.saved_at is null and e.applied_at < now() - interval '20 seconds'))
       order by e.id
       limit 100) x), '[]'::json),
    -- Taken back by the DM after a device applied them, and in every save since: to
    -- reverse, also after the hero left the table. settled: a device claimed that over
    -- 20 seconds ago.
    'table_undos', coalesce((
    select json_agg(x order by x.id) from (
      select e.id, e.kind, e.to_hero, coalesce(nullif(btrim(h.data->>'name'), ''), 'An unnamed hero') as to_name,
             e.payload, e.settled_at is not null as settled
        from public.cf_events e
        join public.cf_heroes h on h.id = e.to_hero and h.profile_id = p_profile and not h.deleted
       where e.kind in ('damage', 'heal') and e.table_id is not null and e.status = 'undone'
         and e.applied_at is not null and e.saved_at is null
         and (e.settled_at is null or e.settled_at < now() - interval '20 seconds')
       order by e.id
       limit 100) x), '[]'::json),
    -- Changes a device has just applied that another may not have in its copy of the
    -- hero yet: in no save for up to 20 seconds, or saved in the last minute. A device
    -- without one leaves the hero's later changes until it has it, so that they apply
    -- in the order they were sent. One that a newer change replaced (cf_save) is in no
    -- copy, so there's nothing to wait for. condition: a newer change to the same one
    -- doesn't wait either, as the last one counts.
    'taken', coalesce((
    select json_agg(json_build_object('id', e.id, 'hero', e.to_hero, 'condition', nullif(e.payload->>'condition', 'concentrating'))
                    order by e.id)
      from public.cf_heroes h
      join public.cf_events e on e.to_hero = h.id and e.status = 'applied'
     where h.profile_id = p_profile and not h.deleted
       and e.kind in ('damage', 'heal', 'temp_hp', 'condition')
       and case when e.saved_at is null then e.applied_at >= now() - interval '20 seconds'
                when e.saved_at > now() - interval '1 minute' then coalesce(h.data->'play'->'cfApplied' ? e.id::text, false)
                else false end), '[]'::json),
    -- The same for changes being reversed: claimed up to 20 seconds ago and in no save,
    -- or reversed in a recent one. A device whose copy still has the change unreversed
    -- leaves the hero's other changes until then. (A party send's record goes when it's
    -- reversed; a table change's is marked.)
    'undoing', coalesce((
    select json_agg(json_build_object('id', e.id, 'hero', e.to_hero) order by e.id)
      from public.cf_heroes h
      join public.cf_events e on e.to_hero = h.id and e.status = 'undone'
     where h.profile_id = p_profile and not h.deleted
       and e.kind in ('damage', 'heal', 'temp_hp') and e.applied_at is not null
       and e.settled_at > now() - interval '80 seconds'
       and (e.settled_at >= now() - interval '20 seconds'
            or not coalesce(h.data->'play'->'cfApplied' ? e.id::text
                            and not coalesce(h.data->'play'->'cfApplied'->(e.id::text) ? 'u', false), false))), '[]'::json),
    -- The same as table_events for conditions, which are dropped after 24 hours.
    'table_conditions', coalesce((
    select json_agg(x order by x.id) from (
      select e.id, e.kind, e.status, e.to_hero, coalesce(nullif(btrim(h.data->>'name'), ''), 'An unnamed hero') as to_name,
             e.payload, t.name as table, e.created_at
        from public.cf_heroes h
        cross join lateral public.cf_cond_waiting(h.id) e
        join public.cf_tables t on t.id = e.table_id
       where h.profile_id = p_profile and not h.deleted
         and (e.status = 'pending' or e.applied_at < now() - interval '20 seconds')
       order by e.id
       limit 100) x), '[]'::json),
    'table_initiative', coalesce((
    select json_agg(json_build_object('hero', m.hero_id, 'roll_id', m.init_roll, 'state', m.init_state, 'total', m.init_total)
                    order by m.hero_id)
      from public.cf_table_members m
      join public.cf_heroes h on h.id = m.hero_id and h.profile_id = p_profile and not h.deleted
     where public.cf_init_live(m) and m.init_state <> 'off'), '[]'::json),
    'asks', coalesce((
    select json_agg(json_build_object('id', a.id, 'hero', a.hero_id,
             'hero_name', coalesce(nullif(btrim(h.data->>'name'), ''), 'An unnamed hero'), 'player', pr.name,
             'party_id', p.id, 'party', p.name, 'table', t.name) order by a.id)
      from public.cf_party_asks a
      join public.cf_parties p on p.id = a.party_id and p.deleted_at is null and p.created_by_profile = p_profile
      join public.cf_heroes h on h.id = a.hero_id
      join public.cf_profiles pr on pr.id = h.profile_id
      join public.cf_tables t on t.id = a.table_id
     where a.switch or not exists (select 1 from public.cf_party_members m where m.hero_id = a.hero_id)), '[]'::json),
    'blocked', coalesce((
    select json_agg(json_build_object('id', t.id, 'name', t.name) order by lower(t.name), t.id)
      from public.cf_table_blocks b join public.cf_tables t on t.id = b.table_id
     where b.profile_id = p_profile), '[]'::json),
    'parties', coalesce((select json_agg(distinct m.party_id) from public.cf_party_members m
                          join public.cf_heroes h on h.id = m.hero_id and not h.deleted
                         where m.profile_id = p_profile), '[]'::json),
    'events', coalesce((
    select json_agg(x order by x.id) from (
      select e.id, e.kind, e.status, e.created_at, e.applied_at, e.from_hero, e.to_hero, e.payload, e.party_id,
             e.client_key, e.settled_at is not null as settled,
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
       where e.kind in ('heal', 'temp_hp', 'give', 'buff', 'buff_end') and e.table_id is null
         and ((ht.profile_id = p_profile and not ht.deleted
               and (e.status = 'pending' or (e.status = 'undone' and e.applied_at is not null and e.settled_at is null)
                    -- Or a device claimed the undo over 20 seconds ago (settled), and the
                    -- saved copy still has the change.
                    or (e.status = 'undone' and e.kind in ('heal', 'temp_hp') and e.applied_at is not null
                        and e.settled_at < now() - interval '20 seconds' and e.settled_at > now() - interval '1 hour'
                        and ht.data->'play'->'cfApplied' ? e.id::text)))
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
       where e.kind in ('heal', 'temp_hp') and e.table_id is null and e.status = 'applied' and e.saved_at is null
         and e.applied_at < now() - interval '20 seconds'
       order by e.id
       limit 100) z), '[]'::json));
end $$;

-- Act on a send. Each step changes the row only if it's still in the state the
-- step needs, so only one caller wins; "ok" says whether this one did.
--   apply   (target)  pending -> applied (a give: accepted)
--   decline (target)  a pending give, or a change from a DM table -> declined
--   undo    (sender, within 10 seconds of sending) pending or applied -> undone;
--           (target, within an hour) applied heal or temp_hp -> undone
--   settle  (target)  an undone change that was applied: about to reverse it
--           (sender)  a resolved give: about to take the item back, or let it go
create or replace function public.cf_resolve(p_profile uuid, p_event bigint, p_action text) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare e public.cf_events; tp uuid; fp uuid; n int := 0;
begin
  perform public.cf_live(p_profile);
  perform public.cf_tick(p_profile);
  perform public.cf_expire();
  select * into e from public.cf_events where id = p_event and kind in ('heal', 'temp_hp', 'give', 'buff', 'buff_end', 'damage', 'condition') for no key update;
  if not found then raise exception 'cf:no-event' using errcode = 'P0001'; end if;
  select profile_id into tp from public.cf_heroes where id = e.to_hero;
  select profile_id into fp from public.cf_heroes where id = e.from_hero;
  if p_action = 'apply' and tp = p_profile then
    update public.cf_events set status = 'applied', applied_at = now(), resolved_at = now(),
           settled_at = case when kind = 'give' then null else now() end
     where id = e.id and status = 'pending';
    get diagnostics n = row_count;
  elsif p_action = 'decline' and tp = p_profile and (e.kind = 'give' or e.table_id is not null) then
    update public.cf_events set status = 'declined', resolved_at = now(),
           settled_at = case when kind = 'give' then null else now() end where id = e.id and status = 'pending';
    get diagnostics n = row_count;
  elsif p_action = 'undo' and fp = p_profile then
    if e.created_at < now() - interval '15 seconds' then raise exception 'cf:too-late' using errcode = 'P0001'; end if;
    update public.cf_events set status = 'undone', resolved_at = now(),
           -- Nothing to reverse unless it was applied; an item still goes back.
           settled_at = case when kind = 'give' then null when applied_at is null then now() else null end
     where id = e.id and (status = 'pending' or (status = 'applied' and kind <> 'give'));
    get diagnostics n = row_count;
  elsif p_action = 'undo' and tp = p_profile and e.kind in ('heal', 'temp_hp') and e.table_id is null then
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

-- DM tables ----------------------------------------------------------------
-- The DM's functions (cf_table_* with p_key) return {"error": "cf:..."} instead
-- of failing: cf:bad-table (the key is wrong or was replaced, or the table is
-- gone), cf:bad-payload, cf:bad-key (an event key), cf:not-joined, cf:full (a
-- size or daily limit) and cf:rate with "retry_after" in seconds.

create or replace function public.cf_err(p_code text) returns json
language sql immutable as $$ select json_build_object('error', p_code); $$;

create or replace function public.cf_table_of(p_key text) returns public.cf_tables
language sql stable security definer set search_path = public, pg_temp as $$
  select * from public.cf_tables where key_hash = encode(sha256(convert_to(coalesce(p_key, ''), 'UTF8')), 'hex');
$$;

create or replace function public.cf_table_newkey() returns text
language sql volatile as $$ select 'tk_' || replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''); $$;

-- cf_tick for a table: null, or the error to return.
create or replace function public.cf_table_tick(p_table uuid, p_kind text) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.cf_tick(p_table, p_kind);
  return null;
exception when raise_exception then
  if sqlerrm <> 'cf:rate' then raise; end if;
  return json_build_object('error', 'cf:rate', 'retry_after', ceil(60 - extract(second from now()))::int);
end $$;

create or replace function public.cf_num(p jsonb) returns int
language sql immutable as $$
  select case when jsonb_typeof(p) = 'number' then least(greatest(round(p::text::numeric), -99999), 99999)::int end;
$$;

-- Every HP change to a hero that its saved numbers don't include yet, from a DM
-- table or its party: pending, or claimed by a device that hasn't saved it.
create or replace function public.cf_hp_waiting(p_hero text) returns setof public.cf_events
language sql stable security definer set search_path = public, pg_temp as $$
  select * from public.cf_events
   where to_hero = p_hero and kind in ('heal', 'temp_hp', 'damage')
     and (status = 'pending' or (status = 'applied' and saved_at is null));
$$;

-- A table's damage and healing that the DM took back, but that the hero's saved
-- numbers still include. (Or may be about to: a device that applied one saves it
-- within seconds.)
create or replace function public.cf_hp_undoing(p_hero text) returns setof public.cf_events
language sql stable security definer set search_path = public, pg_temp as $$
  select e.* from public.cf_events e join public.cf_heroes h on h.id = e.to_hero
   where e.to_hero = p_hero and e.kind in ('damage', 'heal') and e.table_id is not null
     and e.status = 'undone' and e.applied_at is not null and e.saved_at is null
     and (e.applied_at > now() - interval '20 seconds' or h.data->'play'->'cfApplied' ? e.id::text);
$$;

-- Whether a hero's initiative still counts (it may be hidden: "off"), and as the
-- map and the sheet get it.
create or replace function public.cf_init_live(m public.cf_table_members) returns boolean
language sql stable as $$
  select m.init_state is not null and m.init_at > now() - interval '12 hours';
$$;

create or replace function public.cf_init_json(m public.cf_table_members) returns json
language sql immutable as $$
  select json_build_object('hero', m.hero_id, 'roll_id', m.init_roll, 'state', m.init_state, 'total', m.init_total,
                           'die', m.init_die, 'mode', m.init_mode, 'by', m.init_by);
$$;

-- The conditions a DM table can read and change, in the sheet's order.
create or replace function public.cf_cond_ids() returns text[]
language sql immutable as $$
  select array['prone', 'poisoned', 'grappled', 'frightened', 'restrained', 'blinded', 'charmed', 'deafened', 'invisible',
               'incapacitated', 'stunned', 'paralyzed', 'petrified', 'unconscious'];
$$;

-- The same as cf_hp_waiting for conditions: they wait at most 24 hours, picked up or not.
create or replace function public.cf_cond_waiting(p_hero text) returns setof public.cf_events
language sql stable security definer set search_path = public, pg_temp as $$
  select * from public.cf_events
   where to_hero = p_hero and kind = 'condition' and status in ('pending', 'applied') and saved_at is null
     and created_at > now() - interval '24 hours';
$$;

-- A hero as its table sees it. "now" is the saved HP with every waiting change
-- applied in order, as the app does: damage takes the Arcane Ward, then
-- temporary HP, then HP; healing stops at the maximum; the higher temporary HP
-- is kept. Its conditions and concentration are the saved ones with the waiting
-- changes to them applied in order.
-- undoing: this table's changes that were taken back and are still in the saved HP.
drop function if exists public.cf_table_hero(text);
create or replace function public.cf_table_hero(p_hero text, p_table uuid) returns json
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare h public.cf_heroes; e public.cf_events; pl jsonb; su jsonb; pic text;
  mx int; hp int; tmp int; wd int; hp0 int; tmp0 int; wd0 int; a int; x int;
  cs0 text[]; cs text[]; sp0 text; sp text; cn text;
begin
  select * into h from public.cf_heroes where id = p_hero;
  pl := h.data->'play'; su := h.data->'cfSum'; pic := h.data->'details'->>'portrait';
  mx := public.cf_num(su->'max');
  hp0 := coalesce(public.cf_num(pl->'hp'), mx);        -- full HP is saved as null
  if hp0 > mx then hp0 := mx; end if;
  tmp0 := coalesce(public.cf_num(pl->'temp'), 0);
  wd0 := coalesce(public.cf_num(pl->'ward'), 0);
  hp := hp0; tmp := tmp0; wd := wd0;
  for e in select * from public.cf_hp_waiting(p_hero) order by id loop
    a := coalesce(public.cf_num(e.payload->'amount'), 0);
    if e.kind = 'damage' then
      x := least(wd, a); wd := wd - x; a := a - x;
      x := least(tmp, a); tmp := tmp - x; a := a - x;
      hp := greatest(0, hp - a);
      if hp0 is null then hp := null; end if;
    elsif e.kind = 'heal' then
      hp := case when hp0 is null then null else least(coalesce(mx, 99999), hp + a) end;
    else
      tmp := greatest(tmp, a);
    end if;
  end loop;
  cs0 := array(select c from unnest(public.cf_cond_ids()) c
                where jsonb_typeof(pl->'conditions') = 'array' and pl->'conditions' ? c);
  sp0 := case when jsonb_typeof(pl->'concentration') = 'string' and btrim(pl->>'concentration') <> ''
              then left(pl->>'concentration', 120) end;
  cs := cs0; sp := sp0;
  for e in select * from public.cf_cond_waiting(p_hero) order by id loop
    cn := e.payload->>'condition';
    if cn = 'concentrating' then
      if sp = e.payload->>'spell' then sp := null; end if;
    else
      cs := array_remove(cs, cn);
      if e.payload->'on' = 'true'::jsonb then cs := cs || cn; end if;
    end if;
  end loop;
  cs := array(select c from unnest(public.cf_cond_ids()) c where c = any(cs));
  return json_build_object('id', h.id, 'name', coalesce(nullif(btrim(h.data->>'name'), ''), 'An unnamed hero'),
    'portrait', case when pic like 'cfimg:%' then substr(pic, 7) end,
    'joined_at', (select joined_at from public.cf_table_members where hero_id = p_hero), 'updated_at', h.updated_at,
    'tickets', coalesce((select json_agg(k.hash order by k.created_at desc) from public.cf_table_tickets k
                          where k.hero_id = p_hero and k.created_at > now() - interval '10 minutes'), '[]'::json),
    'initiative_bonus', public.cf_num(su->'initiative'),
    'initiative', (select public.cf_init_json(m) from public.cf_table_members m where m.hero_id = p_hero and public.cf_init_live(m) and m.init_state <> 'off'),
    'undoing', coalesce((select json_agg(u.client_key order by u.id) from public.cf_hp_undoing(p_hero) u where u.table_id = p_table), '[]'::json),
    'hp', hp0, 'temp', tmp0, 'ward', wd0, 'max', mx, 'ac', public.cf_num(su->'ac'),
    'speed', public.cf_num(su->'speed'), 'darkvision', public.cf_num(su->'darkvision'),
    'conditions', to_json(cs0), 'exhaustion', least(greatest(coalesce(public.cf_num(pl->'exhaustion'), 0), 0), 6), 'concentration', sp0,
    'now', json_build_object('hp', hp, 'temp', tmp, 'ward', wd, 'conditions', to_json(cs), 'concentration', sp));
end $$;

-- All a table sees, as of one moment. It must stay one "stable" function called
-- once: a hero's saved HP and its waiting changes then always match, even while
-- a sheet saves.
create or replace function public.cf_table_json(p_table uuid) returns json
language sql stable security definer set search_path = public, pg_temp as $$
  select json_build_object('v', 1, 'undo', true,
    'table', json_build_object('id', t.id, 'name', t.name, 'room', t.room, 'channel', t.channel),
    'party', (select json_build_object('id', p.id, 'name', p.name) from public.cf_parties p
               where p.id = t.party_id and p.deleted_at is null),
    'invites', coalesce((
      select json_agg(json_build_object('id', i.id, 'hero', i.hero_id, 'party', i.party_id,
               'name', case when i.hero_id is null then p.name
                            else coalesce(nullif(btrim(h.data->>'name'), ''), 'An unnamed hero') end,
               'status', case
                 when i.hero_id is not null then case i.status when 'pending' then 'waiting' else i.status end
                 when exists (select 1 from public.cf_table_members m join public.cf_party_members pm on pm.hero_id = m.hero_id
                               where m.table_id = t.id and pm.party_id = i.party_id) then 'joined'
                 else coalesce((select case when bool_or(x.status = 'pending') then 'waiting'
                                            when bool_or(x.status = 'declined') then 'declined' else 'expired' end
                                  from public.cf_table_invites x
                                 where x.table_id = t.id and x.party_id = i.party_id and x.hero_id is not null), 'expired') end,
               'expires_at', i.created_at + interval '12 hours') order by i.id)
        from public.cf_table_invites i
        left join public.cf_heroes h on h.id = i.hero_id
        left join public.cf_parties p on p.id = i.party_id
       where i.table_id = t.id and i.created_at > now() - interval '24 hours'), '[]'::json),
    'heroes', coalesce((select json_agg(public.cf_table_hero(m.hero_id, t.id) order by m.joined_at, m.hero_id)
                          from public.cf_table_members m where m.table_id = t.id), '[]'::json),
    'waiting', coalesce((
      select json_agg(json_build_object('id', e.id, 'hero', e.to_hero, 'kind', e.kind,
               'amount', public.cf_num(e.payload->'amount'),
               'from', case when e.table_id is null then 'player' else 'dm' end,
               'key', case when e.table_id = t.id then e.client_key end, 'created_at', e.created_at) order by e.id)
        from public.cf_table_members m cross join lateral public.cf_hp_waiting(m.hero_id) e
       where m.table_id = t.id), '[]'::json),
    -- Apart from "waiting", which is HP only.
    'waiting_conditions', coalesce((
      select json_agg(json_build_object('id', e.id, 'hero', e.to_hero, 'condition', e.payload->>'condition', 'on', e.payload->'on',
               'key', case when e.table_id = t.id then e.client_key end, 'created_at', e.created_at) order by e.id)
        from public.cf_table_members m cross join lateral public.cf_cond_waiting(m.hero_id) e
       where m.table_id = t.id), '[]'::json))
  from public.cf_tables t where t.id = p_table;
$$;

-- Make a table. The key is given out only here and by cf_table_new_key.
create or replace function public.cf_table_create(p_name text default null) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare e json; k text := public.cf_table_newkey(); t public.cf_tables;
  -- No control characters, nor ones that turn the text around them.
  nm text := btrim(regexp_replace(coalesce(p_name, ''), '[\x01-\x1f\x7f\u200e\u200f\u202a-\u202e\u2066-\u2069]', '', 'g'));
begin
  e := public.cf_table_tick(null, 'write');
  if e is not null then return e; end if;
  if char_length(nm) not between 1 and 60 then return public.cf_err('cf:bad-payload'); end if;
  if (select count(*) from public.cf_tables) >= (public.cf_limits()->>'tables')::int then return public.cf_err('cf:full'); end if;
  insert into public.cf_tables (name, key_hash) values (nm, encode(sha256(convert_to(k, 'UTF8')), 'hex')) returning * into t;
  return json_build_object('table', json_build_object('id', t.id, 'name', t.name), 'key', k);
end $$;

create or replace function public.cf_table_new_key(p_key text default null) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare t public.cf_tables := public.cf_table_of(p_key); e json; k text := public.cf_table_newkey();
begin
  if t.id is null then return public.cf_err('cf:bad-table'); end if;
  e := public.cf_table_tick(t.id, 'write');
  if e is not null then return e; end if;
  update public.cf_tables set key_hash = encode(sha256(convert_to(k, 'UTF8')), 'hex') where id = t.id and key_hash = t.key_hash;
  if not found then return public.cf_err('cf:bad-table'); end if;
  return json_build_object('key', k);
end $$;

-- The map reads this every few seconds.
create or replace function public.cf_table_read(p_key text default null) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare t public.cf_tables := public.cf_table_of(p_key);
begin
  if t.id is null then return public.cf_err('cf:bad-table'); end if;
  -- First what ended while nobody was reading, then note this read.
  perform public.cf_table_expire(t.id);
  if t.read_at < now() - interval '20 seconds' then
    update public.cf_tables set read_at = now() where id = t.id;
  end if;
  return public.cf_table_json(t.id);
end $$;

create or replace function public.cf_table_search(p_key text default null, p_query text default null) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare t public.cf_tables := public.cf_table_of(p_key); e json;
begin
  if t.id is null then return public.cf_err('cf:bad-table'); end if;
  e := public.cf_table_tick(t.id, 'search');
  if e is not null then return e; end if;
  if char_length(regexp_replace(coalesce(p_query, ''), '[[:space:][:punct:]]', '', 'g')) < 3 then
    return public.cf_err('cf:bad-payload');
  end if;
  return json_build_object(
    'heroes', coalesce((select json_agg(json_build_object('id', x->>'id', 'name', x->>'name', 'class', initcap(x->>'class'),
                                 'level', x->'level', 'player', x->>'player') order by n)
                          from json_array_elements(public.cf_search(p_query, 'hero')) with ordinality as r(x, n)), '[]'::json),
    'parties', public.cf_search(p_query, 'party'));
end $$;

create or replace function public.cf_table_room_ok(p_room text, p_channel text) returns boolean
language sql immutable as $$
  select coalesce(p_room ~ '^[A-Z0-9-]{1,24}$' and p_channel in ('live', 'preview'), false);
$$;

create or replace function public.cf_table_room(p_key text default null, p_room text default null, p_channel text default null) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare t public.cf_tables := public.cf_table_of(p_key); e json;
begin
  if t.id is null then return public.cf_err('cf:bad-table'); end if;
  e := public.cf_table_tick(t.id, 'write');
  if e is not null then return e; end if;
  if not public.cf_table_room_ok(p_room, p_channel) then return public.cf_err('cf:bad-payload'); end if;
  update public.cf_tables set room = p_room, channel = p_channel where id = t.id;
  return json_build_object('ok', true);
end $$;

-- Close the room: open invites end. Joined heroes stay.
create or replace function public.cf_table_close_room(p_key text default null) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare t public.cf_tables := public.cf_table_of(p_key); e json; pid uuid;
begin
  if t.id is null then return public.cf_err('cf:bad-table'); end if;
  e := public.cf_table_tick(t.id, 'write');
  if e is not null then return e; end if;
  update public.cf_tables set room = null, channel = null where id = t.id;
  for pid in with gone as (update public.cf_table_invites set status = 'expired'
                            where table_id = t.id and status = 'pending' and hero_id is not null returning hero_id)
             select distinct h.profile_id from gone join public.cf_heroes h on h.id = gone.hero_id loop
    perform public.cf_nudge_profile(pid);
  end loop;
  return json_build_object('ok', true);
end $$;

-- Put a hero at the table in the table's party, if it has one: at once when the
-- party was started from the table (or its creator is the hero's own player);
-- else its creator is asked. A hero in another party moves only with p_switch.
-- p_ok: the creator said yes.
create or replace function public.cf_table_seat(p_table uuid, p_hero text, p_switch boolean, p_ok boolean) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare p public.cf_parties; mk boolean; owner uuid; cur uuid;
begin
  select party_made into mk from public.cf_tables where id = p_table;
  select x.* into p from public.cf_parties x join public.cf_tables t on t.party_id = x.id
   where t.id = p_table and x.deleted_at is null for no key update of x;
  if not found then return; end if;
  select profile_id into owner from public.cf_heroes where id = p_hero;
  select party_id into cur from public.cf_party_members where hero_id = p_hero;
  if cur = p.id or (cur is not null and not p_switch) then return; end if;
  if not p_ok then
    if exists (select 1 from public.cf_party_out where party_id = p.id and hero_id = p_hero) then return; end if;
    if not mk and p.created_by_profile <> owner then
      insert into public.cf_party_asks (party_id, hero_id, table_id, switch) values (p.id, p_hero, p_table, p_switch)
      on conflict (party_id, hero_id) do update set table_id = excluded.table_id, switch = excluded.switch;
      perform public.cf_nudge_profile(p.created_by_profile);
      return;
    end if;
  end if;
  if (select count(*) from public.cf_party_members where party_id = p.id)
     >= (public.cf_limits()->>'party_members')::int then
    return;
  end if;
  if cur is not null then
    perform public.cf_party_drop(p_hero, 'left', p_hero, '{}'::jsonb);
    perform public.cf_nudge('cf-party-' || cur);
  end if;
  insert into public.cf_party_members (hero_id, party_id, profile_id) values (p_hero, p.id, owner) on conflict do nothing;
  if not found then return; end if;
  delete from public.cf_party_asks where party_id = p.id and hero_id = p_hero;
  delete from public.cf_party_out where party_id = p.id and hero_id = p_hero;
  perform public.cf_event(p.id, p_hero, null, 'joined', '{}'::jsonb, 'applied', false);
  perform public.cf_nudge('cf-party-' || p.id);
  perform public.cf_nudge_profile(owner);
end $$;

-- Give the table a party, if it has none open, and bring in the heroes at it.
create or replace function public.cf_table_adopt(p_table uuid, p_party uuid, p_made boolean) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare h text;
begin
  update public.cf_tables t set party_id = p_party, party_made = p_made
   where t.id = p_table and not exists (select 1 from public.cf_parties p where p.id = t.party_id and p.deleted_at is null);
  if not found then return; end if;
  for h in select hero_id from public.cf_table_members where table_id = p_table order by joined_at, hero_id loop
    perform public.cf_table_seat(p_table, h, false, false);
  end loop;
end $$;

-- Invite one hero. Null, or why not. A block looks like Invites off.
create or replace function public.cf_table_ask(p_table uuid, p_hero text, p_party uuid) returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare owner uuid; off boolean;
begin
  select h.profile_id, pr.invites_off into owner, off from public.cf_heroes h
    join public.cf_profiles pr on pr.id = h.profile_id and pr.deleted_at is null
   where h.id = p_hero and not h.deleted;
  if not found then return 'not-found'; end if;
  if exists (select 1 from public.cf_table_members where hero_id = p_hero and table_id = p_table) then return 'joined'; end if;
  if off or exists (select 1 from public.cf_table_blocks where profile_id = owner and table_id = p_table) then return 'invites-off'; end if;
  perform pg_advisory_xact_lock(hashtextextended('cf-invite:' || p_hero, 0));
  delete from public.cf_table_invites where table_id = p_table and hero_id = p_hero;
  if public.cf_invites_waiting(p_hero) >= (public.cf_limits()->>'invites_per_hero')::int then return 'invites-full'; end if;
  insert into public.cf_table_invites (table_id, hero_id, party_id) values (p_table, p_hero, p_party);
  perform public.cf_nudge_profile(owner);
  return null;
end $$;

-- Invite heroes, and parties (that is, their members), to the table and its room.
-- "invited" counts heroes. At most 50 heroes and 10 parties a call.
create or replace function public.cf_table_invite(p_key text default null, p_room text default null, p_channel text default null,
                                                  p_heroes jsonb default null, p_parties jsonb default null) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare t public.cf_tables := public.cf_table_of(p_key); e json; x text; w text; pid uuid; h record;
  pids uuid[] := '{}'; n int := 0; skipped jsonb := '[]'::jsonb;
begin
  if t.id is null then return public.cf_err('cf:bad-table'); end if;
  e := public.cf_table_tick(t.id, 'write');
  if e is not null then return e; end if;
  p_heroes := coalesce(nullif(p_heroes, 'null'), '[]'); p_parties := coalesce(nullif(p_parties, 'null'), '[]');
  if not public.cf_table_room_ok(p_room, p_channel)
     or jsonb_typeof(p_heroes) <> 'array' or jsonb_typeof(p_parties) <> 'array' then
    return public.cf_err('cf:bad-payload');
  end if;
  if jsonb_array_length(p_heroes) > 50 or jsonb_array_length(p_parties) > 10 then return public.cf_err('cf:bad-payload'); end if;
  perform 1 from public.cf_tables where id = t.id for no key update;
  perform public.cf_expire();
  update public.cf_tables set room = p_room, channel = p_channel, read_at = now() where id = t.id;
  for x in select distinct v from jsonb_array_elements_text(p_parties) v order by v loop
    select id into pid from public.cf_parties where id::text = lower(x) and deleted_at is null;
    if not found then skipped := skipped || jsonb_build_object('id', x, 'why', 'not-found'); continue; end if;
    delete from public.cf_table_invites where table_id = t.id and party_id = pid and hero_id is null;
    insert into public.cf_table_invites (table_id, party_id) values (t.id, pid);
    pids := pids || pid;
  end loop;
  -- In order of id, so that two tables inviting the same heroes don't lock each other up.
  for h in select q.hero, (array_agg(q.party) filter (where q.party is not null))[1] as party from (
             select v as hero, null::uuid as party from jsonb_array_elements_text(p_heroes) v
             union all select hero_id, party_id from public.cf_party_members where party_id = any (pids)) q
            group by q.hero order by q.hero loop
    w := public.cf_table_ask(t.id, h.hero, h.party);
    if w is null then n := n + 1; else skipped := skipped || jsonb_build_object('id', h.hero, 'why', w); end if;
  end loop;
  -- One of a party's heroes may be here already.
  foreach pid in array pids loop
    if exists (select 1 from public.cf_party_members pm join public.cf_table_members m on m.hero_id = pm.hero_id
                where pm.party_id = pid and m.table_id = t.id) then
      perform public.cf_table_adopt(t.id, pid, false);
    end if;
  end loop;
  return json_build_object('invited', n, 'skipped', skipped);
end $$;

-- The hero's player answers. If the hero is at another table, joining returns
-- {"ok": false, "table": its name} and changes nothing, unless p_move. p_switch:
-- also leave the party it's in for the table's. Locks: the table, the hero, then
-- the parties in order of id.
create or replace function public.cf_table_answer(p_profile uuid, p_invite bigint, p_accept boolean,
                                                  p_move boolean default false, p_switch boolean default false) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare i public.cf_table_invites; t public.cf_tables; old uuid;
begin
  perform public.cf_live(p_profile);
  perform public.cf_tick(p_profile);
  select x.* into i from public.cf_table_invites x
    join public.cf_heroes h on h.id = x.hero_id and h.profile_id = p_profile and not h.deleted
   where x.id = p_invite;
  if not found then raise exception 'cf:no-invite' using errcode = 'P0001'; end if;
  select * into t from public.cf_tables where id = i.table_id for no key update;
  perform public.cf_table_expire(t.id);
  perform 1 from public.cf_heroes where id = i.hero_id for no key update;
  perform 1 from public.cf_table_invites where id = i.id and status = 'pending' for no key update;
  if not found then raise exception 'cf:no-invite' using errcode = 'P0001'; end if;
  if not coalesce(p_accept, false) then
    update public.cf_table_invites set status = 'declined' where id = i.id;
    return json_build_object('ok', true);
  end if;
  select table_id into old from public.cf_table_members where hero_id = i.hero_id;
  if old is not null and not coalesce(p_move, false) then
    return json_build_object('ok', false, 'table', (select name from public.cf_tables where id = old));
  end if;
  if (select count(*) from public.cf_table_members where table_id = t.id) >= (public.cf_limits()->>'table_heroes')::int then
    raise exception 'cf:table-full' using errcode = 'P0001';
  end if;
  perform 1 from public.cf_parties where id in (t.party_id, i.party_id,
    (select party_id from public.cf_party_members where hero_id = i.hero_id)) order by id for no key update;
  perform public.cf_table_drop(i.hero_id, false);
  insert into public.cf_table_members (hero_id, table_id) values (i.hero_id, t.id);
  update public.cf_table_invites set status = 'joined' where id = i.id;
  if exists (select 1 from public.cf_party_members where hero_id = i.hero_id and party_id = i.party_id) then
    perform public.cf_table_adopt(t.id, i.party_id, false);
  end if;
  perform public.cf_table_seat(t.id, i.hero_id, coalesce(p_switch, false), false);
  return json_build_object('ok', true, 'table', t.name, 'room', t.room, 'channel', t.channel);
end $$;

-- Take your own hero away from its table.
create or replace function public.cf_table_leave(p_profile uuid, p_hero text) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.cf_own_hero(p_profile, p_hero);
  perform public.cf_tick(p_profile);
  return public.cf_table_drop(p_hero, false) is not null;
end $$;

-- Take no invites from a table for any of this profile's heroes, or allow them again.
create or replace function public.cf_table_block(p_profile uuid, p_table uuid, p_on boolean) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.cf_tick(public.cf_live(p_profile));
  if not coalesce(p_on, false) then
    delete from public.cf_table_blocks where profile_id = p_profile and table_id = p_table;
    return false;
  end if;
  if not exists (select 1 from public.cf_tables where id = p_table) then raise exception 'cf:no-table' using errcode = 'P0001'; end if;
  insert into public.cf_table_blocks (profile_id, table_id) values (p_profile, p_table) on conflict do nothing;
  update public.cf_table_invites set status = 'declined'
   where table_id = p_table and status = 'pending' and hero_id in (select id from public.cf_heroes where profile_id = p_profile);
  return true;
end $$;

-- The DM takes a hero off the table. Changes already sent still reach it.
create or replace function public.cf_table_remove(p_key text default null, p_hero text default null) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare t public.cf_tables := public.cf_table_of(p_key); e json;
begin
  if t.id is null then return public.cf_err('cf:bad-table'); end if;
  e := public.cf_table_tick(t.id, 'write');
  if e is not null then return e; end if;
  perform 1 from public.cf_table_members where hero_id = p_hero and table_id = t.id for no key update;
  if found then
    perform public.cf_table_drop(p_hero, true);
    perform public.cf_nudge_profile((select profile_id from public.cf_heroes where id = p_hero));
  end if;
  return json_build_object('ok', true);
end $$;

-- Start the table's party from the map: the hero that joined first and is in no
-- party runs it, and the others in no party are added. If the table has a party
-- already, that one is returned. cf:not-joined: no hero here is free to run one.
create or replace function public.cf_table_party(p_key text default null, p_name text default null) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare t public.cf_tables := public.cf_table_of(p_key); e json; p public.cf_parties; h text; owner uuid;
begin
  if t.id is null then return public.cf_err('cf:bad-table'); end if;
  e := public.cf_table_tick(t.id, 'write');
  if e is not null then return e; end if;
  select * into t from public.cf_tables where id = t.id for no key update;
  select * into p from public.cf_parties where id = t.party_id and deleted_at is null;
  if found then return json_build_object('party', json_build_object('id', p.id, 'name', p.name)); end if;
  perform 1 from public.cf_heroes where id in (select hero_id from public.cf_table_members where table_id = t.id) order by id for no key update;
  if not exists (select 1 from public.cf_table_members where table_id = t.id) then return public.cf_err('cf:not-joined'); end if;
  if char_length(btrim(coalesce(p_name, ''))) not between 1 and 40 then return public.cf_err('cf:bad-payload'); end if;
  select m.hero_id, x.profile_id into h, owner from public.cf_table_members m join public.cf_heroes x on x.id = m.hero_id
   where m.table_id = t.id and not exists (select 1 from public.cf_party_members pm where pm.hero_id = m.hero_id)
   order by m.joined_at, m.hero_id limit 1;
  if not found then return public.cf_err('cf:not-joined'); end if;
  if (select count(*) from public.cf_parties) >= (public.cf_limits()->>'parties')::int then return public.cf_err('cf:full'); end if;
  insert into public.cf_parties (name, created_by_profile, created_by_hero) values (btrim(p_name), owner, h) returning * into p;
  insert into public.cf_party_members (hero_id, party_id, profile_id) values (h, p.id, owner);
  perform public.cf_event(p.id, h, null, 'created', json_build_object('party', p.name)::jsonb, 'applied', false);
  perform public.cf_nudge_profile(owner);
  perform public.cf_table_adopt(t.id, p.id, true);
  return json_build_object('party', json_build_object('id', p.id, 'name', p.name));
end $$;

-- The same from a joined player's sheet; their hero runs it.
create or replace function public.cf_table_start_party(p_profile uuid, p_hero text, p_name text) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare tid uuid; pid uuid;
begin
  perform public.cf_own_hero(p_profile, p_hero);
  select table_id into tid from public.cf_table_members where hero_id = p_hero;
  if tid is null then raise exception 'cf:no-table' using errcode = 'P0001'; end if;
  perform 1 from public.cf_tables where id = tid for no key update;
  if exists (select 1 from public.cf_tables t join public.cf_parties p on p.id = t.party_id and p.deleted_at is null where t.id = tid) then
    raise exception 'cf:table-party' using errcode = 'P0001';
  end if;
  perform 1 from public.cf_heroes where id in (select hero_id from public.cf_table_members where table_id = tid) order by id for no key update;
  if not exists (select 1 from public.cf_table_members where hero_id = p_hero and table_id = tid) then
    raise exception 'cf:no-table' using errcode = 'P0001';
  end if;
  pid := (public.cf_party_create(p_profile, p_hero, p_name)->>'id')::uuid;
  perform public.cf_table_adopt(tid, pid, true);
  return public.cf_party_json(pid);
end $$;

-- The party's creator answers for a hero at a table who'd join the party.
create or replace function public.cf_party_approve(p_profile uuid, p_ask bigint, p_yes boolean) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare a public.cf_party_asks; cur uuid;
begin
  perform public.cf_live(p_profile);
  perform public.cf_tick(p_profile);
  select * into a from public.cf_party_asks where id = p_ask;
  if not found then raise exception 'cf:no-invite' using errcode = 'P0001'; end if;
  perform 1 from public.cf_heroes where id = a.hero_id for no key update;
  select party_id into cur from public.cf_party_members where hero_id = a.hero_id;
  perform 1 from public.cf_parties where id in (a.party_id, cur) order by id for no key update;
  perform public.cf_my_party(p_profile, a.party_id);
  select * into a from public.cf_party_asks where id = p_ask for no key update;
  if not found then raise exception 'cf:no-invite' using errcode = 'P0001'; end if;
  if coalesce(p_yes, false) and cur is distinct from a.party_id then
    if cur is not null and not a.switch then raise exception 'cf:other-party' using errcode = 'P0001'; end if;
    if (select count(*) from public.cf_party_members where party_id = a.party_id)
       >= (public.cf_limits()->>'party_members')::int then
      raise exception 'cf:party-full' using errcode = 'P0001';
    end if;
    -- The table's party may have changed since.
    if not exists (select 1 from public.cf_tables where id = a.table_id and party_id = a.party_id) then
      raise exception 'cf:no-invite' using errcode = 'P0001';
    end if;
    perform public.cf_table_seat(a.table_id, a.hero_id, a.switch, true);
  end if;
  delete from public.cf_party_asks where id = a.id;
  return json_build_object('ok', true);
end $$;

-- Portraits of the heroes at the table, by hash.
create or replace function public.cf_table_portraits(p_key text default null, p_hashes jsonb default null) returns json
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare t public.cf_tables := public.cf_table_of(p_key);
begin
  if t.id is null then return public.cf_err('cf:bad-table'); end if;
  if jsonb_typeof(p_hashes) is distinct from 'array' then return public.cf_err('cf:bad-payload'); end if;
  return coalesce((select json_object_agg(p.hash, p.data) from public.cf_portraits p
    where p.data like 'data:image/%' and p_hashes ? p.hash
      and p.hash in (select substr(h.data->'details'->>'portrait', 7) from public.cf_table_members m
                       join public.cf_heroes h on h.id = m.hero_id
                      where m.table_id = t.id and h.data->'details'->>'portrait' like 'cfimg:%')), '{}'::json);
end $$;

-- Store a change to a hero at the table for its devices to apply, for the two
-- functions below. p_ok: whether the payload is one the caller allows.
-- p_event_key is the map's own id for the change: sending it again returns the
-- first one.
create or replace function public.cf_table_event(p_key text, p_hero text, p_kind text, p_payload jsonb, p_ok boolean,
                                                 p_event_key text) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare t public.cf_tables := public.cf_table_of(p_key); e public.cf_events; r json;
begin
  if t.id is null then return public.cf_err('cf:bad-table'); end if;
  if coalesce(p_event_key, '') !~ '^[A-Za-z0-9_-]{8,64}$' then return public.cf_err('cf:bad-key'); end if;
  select * into e from public.cf_events where table_id = t.id and client_key = p_event_key;
  if e.id is null then
    r := public.cf_table_tick(t.id, 'hp');
    if r is not null then return r; end if;
    if p_ok is not true then return public.cf_err('cf:bad-payload'); end if;
    -- Held until this is stored, so a hero leaving now drops it too.
    perform 1 from public.cf_table_members where hero_id = p_hero and table_id = t.id for share;
    if not found then return public.cf_err('cf:not-joined'); end if;
    if (select count(*) from public.cf_events where created_at > now() - interval '1 day')
         >= (public.cf_limits()->>'events_per_day')::int
       or (select count(*) from public.cf_events where table_id = t.id and created_at > now() - interval '1 day')
         >= (public.cf_limits()->>'events_per_table_day')::int then
      return public.cf_err('cf:full');
    end if;
    -- A condition has no party: it isn't in the party's log.
    insert into public.cf_events (party_id, table_id, to_hero, kind, payload, status, client_key)
    values (case when p_kind <> 'condition' then (select party_id from public.cf_party_members where hero_id = p_hero) end,
            t.id, p_hero, p_kind, p_payload, 'pending', p_event_key)
    on conflict (table_id, client_key) where table_id is not null do nothing
    returning * into e;
    if e.id is not null then
      perform public.cf_nudge_profile((select profile_id from public.cf_heroes where id = p_hero));
    else
      -- The same change arrived twice at once.
      select * into e from public.cf_events where table_id = t.id and client_key = p_event_key;
    end if;
  end if;
  if (e.to_hero, e.kind, e.payload) is distinct from (p_hero, p_kind, p_payload) then return public.cf_err('cf:bad-payload'); end if;
  return json_build_object('id', e.id, 'status', case e.status when 'pending' then 'waiting' else e.status end);
end $$;

-- Damage or heal a hero at the table.
create or replace function public.cf_table_hp(p_key text default null, p_hero text default null, p_kind text default null,
                                              p_amount jsonb default null, p_event_key text default null) returns json
language sql security definer set search_path = public, pg_temp as $$
  select public.cf_table_event(p_key, p_hero, p_kind, jsonb_build_object('amount', p_amount),
    coalesce(p_kind, '') in ('damage', 'heal') and jsonb_typeof(p_amount) = 'number' and p_amount::text ~ '^[1-9][0-9]{0,2}$',
    p_event_key);
$$;

-- Take back damage or healing: p_of is its event key, p_event_key the undo's own.
-- Returns "status": cancelled (no device had applied it, and none can now),
-- undoing (one had: the hero's own devices reverse what it did) or undone (the
-- saved HP shows that). Asking again changes nothing and says where it stands.
-- "touched" has what the change did that isn't restored: "concentration" (it ended)
-- and "death-saves"; known once the sheet has saved the change.
-- Errors, besides the usual ones: cf:no-event (no such damage or healing for this
-- hero from this table) and cf:too-late (applied over 24 hours ago).
create or replace function public.cf_table_undo(p_key text default null, p_hero text default null, p_of text default null,
                                                p_event_key text default null) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare t public.cf_tables := public.cf_table_of(p_key); e public.cf_events; r json; st text; x jsonb;
begin
  if t.id is null then return public.cf_err('cf:bad-table'); end if;
  if coalesce(p_event_key, '') !~ '^[A-Za-z0-9_-]{8,64}$' then return public.cf_err('cf:bad-key'); end if;
  select * into e from public.cf_events
   where table_id = t.id and client_key = p_of and to_hero = p_hero and kind in ('damage', 'heal');
  if e.id is null or e.status <> 'undone' then
    r := public.cf_table_tick(t.id, 'hp');
    if r is not null then return r; end if;
    if e.id is null then return public.cf_err('cf:no-event'); end if;
    -- In this order: a hero leaving does the same.
    perform 1 from public.cf_table_members where hero_id = p_hero and table_id = t.id for share;
    if not found then return public.cf_err('cf:not-joined'); end if;
    -- Waits for a device claiming or saving it right now.
    select * into e from public.cf_events where id = e.id for no key update;
    if e.id is null then return public.cf_err('cf:no-event'); end if;
  end if;
  if e.status = 'undone' then
    st := case when e.applied_at is null then 'cancelled'
               when exists (select 1 from public.cf_hp_undoing(p_hero) u where u.id = e.id) then 'undoing'
               else 'undone' end;
  elsif e.status = 'pending' then
    update public.cf_events set status = 'undone', resolved_at = now(), settled_at = now() where id = e.id;
    st := 'cancelled';
  elsif e.status = 'applied' then
    if e.applied_at < now() - interval '24 hours' then return public.cf_err('cf:too-late'); end if;
    update public.cf_events set status = 'undone', resolved_at = now(), settled_at = null, saved_at = null where id = e.id;
    st := 'undoing';
  else
    st := 'cancelled';  -- dropped by the player, or expired: it never changed the hero
  end if;
  if e.applied_at is not null then
    select h.data->'play'->'cfApplied'->(e.id::text)->'x' into x from public.cf_heroes h where h.id = p_hero;
  end if;
  if e.status <> 'undone' then
    perform public.cf_nudge_profile((select profile_id from public.cf_heroes where id = p_hero));
  end if;
  return json_build_object('id', e.id, 'status', st, 'touched',
    to_json(array(select c from unnest(array['concentration', 'death-saves']) c where jsonb_typeof(x) = 'array' and x ? c)));
end $$;

-- Set or clear a condition on a hero at the table (p_on true or false), or end
-- its concentration: p_condition 'concentrating', p_on false, and p_spell the
-- spell as cf_table_read gave it.
create or replace function public.cf_table_condition(p_key text default null, p_hero text default null, p_condition text default null,
                                                     p_on jsonb default null, p_event_key text default null,
                                                     p_spell text default null) returns json
language sql security definer set search_path = public, pg_temp as $$
  select public.cf_table_event(p_key, p_hero, 'condition',
    jsonb_build_object('condition', p_condition, 'on', p_on) || case when p_spell is null then '{}'::jsonb else jsonb_build_object('spell', p_spell) end,
    case when p_condition = 'concentrating'
         then p_on = 'false'::jsonb and btrim(coalesce(p_spell, '')) <> '' and char_length(p_spell) <= 120
         else p_condition = any(public.cf_cond_ids()) and jsonb_typeof(p_on) = 'boolean' and p_spell is null end,
    p_event_key);
$$;

-- Initiative for heroes at the table. p_heroes: [{hero, roll_id, state, total?,
-- force?}], at most 50; heroes that aren't at this table are skipped. state: ask
-- (the player should roll), set (here's the total, or just: it's no longer their
-- turn), next, turn, or off (hidden: read as no initiative and takes no roll, but
-- the same roll_id brings its total back).
-- A roll keeps the first total it gets, from here or from the sheet; only "set"
-- with force replaces it. A new roll_id starts without one. Returns what is
-- stored now for each hero.
create or replace function public.cf_table_initiative(p_key text default null, p_heroes jsonb default null) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare t public.cf_tables := public.cf_table_of(p_key); r json; x jsonb; m public.cf_table_members; was public.cf_table_members;
  st text; n int; res jsonb := '{}'; seen text[] := '{}'; told uuid[] := '{}'; pid uuid;
begin
  if t.id is null then return public.cf_err('cf:bad-table'); end if;
  r := public.cf_table_tick(t.id, 'write');
  if r is not null then return r; end if;
  if jsonb_typeof(p_heroes) is distinct from 'array' then return public.cf_err('cf:bad-payload'); end if;
  if jsonb_array_length(p_heroes) > 50 then return public.cf_err('cf:bad-payload'); end if;
  for x in select e from jsonb_array_elements(p_heroes) e loop
    if (jsonb_typeof(x) = 'object' and jsonb_typeof(x->'hero') = 'string'
        and jsonb_typeof(x->'roll_id') = 'string' and x->>'roll_id' ~ '^[A-Za-z0-9_-]{1,40}$'
        and x->>'state' in ('ask', 'set', 'next', 'turn', 'off')
        and coalesce(jsonb_typeof(x->'force'), 'null') in ('boolean', 'null')
        and case coalesce(jsonb_typeof(x->'total'), 'null')
              when 'null' then x->'force' is distinct from 'true'::jsonb
              when 'number' then (x->>'total')::numeric between -30 and 80 and (x->>'total')::numeric % 1 = 0
              else false end) is not true then
      return public.cf_err('cf:bad-payload');
    end if;
  end loop;
  -- One at a time for each hero, always in the same order.
  perform 1 from public.cf_table_members where table_id = t.id
     and hero_id in (select e->>'hero' from jsonb_array_elements(p_heroes) e) order by hero_id for no key update;
  for x in select e from jsonb_array_elements(p_heroes) with ordinality as j(e, i) order by i loop
    select * into m from public.cf_table_members where hero_id = x->>'hero' and table_id = t.id;
    continue when not found;
    was := m; st := x->>'state'; n := (x->>'total')::numeric::int;
    if m.init_roll is distinct from x->>'roll_id' or not public.cf_init_live(m) then
      m.init_total := null; m.init_die := null; m.init_mode := null; m.init_by := null;
    end if;
    m.init_roll := x->>'roll_id'; m.init_state := st;
    if n is not null and (m.init_total is null or (st = 'set' and x->'force' = 'true'::jsonb)) then
      m.init_total := n; m.init_die := null; m.init_mode := null; m.init_by := 'dm';
    end if;
    update public.cf_table_members set init_roll = m.init_roll, init_state = m.init_state, init_total = m.init_total,
           init_die = m.init_die, init_mode = m.init_mode, init_by = m.init_by, init_at = now()
     where hero_id = m.hero_id;
    -- Tell the player's devices, once each, if there's something new to show.
    if (was.init_roll, was.init_state, was.init_total) is distinct from (m.init_roll, m.init_state, m.init_total) then
      select profile_id into pid from public.cf_heroes where id = m.hero_id;
      if pid <> all(told) then told := told || pid; end if;
    end if;
    if m.hero_id <> all(seen) then seen := seen || m.hero_id; end if;
    res := res || jsonb_build_object(m.hero_id, public.cf_init_json(m));
  end loop;
  foreach pid in array told loop perform public.cf_nudge_profile(pid); end loop;
  return json_build_object('heroes', coalesce((select json_agg(res->h order by i) from unnest(seen) with ordinality as u(h, i)), '[]'::json));
end $$;

-- The player's own roll, answering the map: the die kept, the total and normal,
-- adv or dis. Refused (cf:no-roll) unless p_roll_id is the hero's current roll.
-- If that already has a total, it stays. Returns what is stored.
create or replace function public.cf_table_roll(p_profile uuid, p_hero text, p_roll_id text, p_die integer, p_total integer,
                                                p_mode text) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare m public.cf_table_members;
begin
  perform public.cf_own_hero(p_profile, p_hero);
  perform public.cf_tick(p_profile);
  if (p_die between 1 and 20 and p_total between -30 and 80 and p_mode in ('normal', 'adv', 'dis')) is not true then
    raise exception 'cf:bad-payload' using errcode = 'P0001';
  end if;
  select * into m from public.cf_table_members where hero_id = p_hero for no key update;
  if not found or not public.cf_init_live(m) or m.init_state = 'off' or m.init_roll is distinct from p_roll_id then
    raise exception 'cf:no-roll' using errcode = 'P0001';
  end if;
  if m.init_total is null then
    update public.cf_table_members set init_total = p_total, init_die = p_die, init_mode = p_mode, init_by = 'sheet', init_at = now()
     where hero_id = p_hero returning * into m;
    perform public.cf_nudge_profile(p_profile);
  end if;
  return public.cf_init_json(m);
end $$;

-- Note that this hero's player is opening the map: p_hash is the lowercase hex
-- SHA-256 of "cf-ticket:" and the ticket in the map's address. The newest 5 count,
-- for 10 minutes. False if the hero is at no table.
create or replace function public.cf_table_ticket(p_profile uuid, p_hero text, p_hash text) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.cf_own_hero(p_profile, p_hero);
  perform public.cf_tick(p_profile);
  if coalesce(p_hash, '') !~ '^[0-9a-f]{64}$' then raise exception 'cf:bad-payload' using errcode = 'P0001'; end if;
  perform 1 from public.cf_table_members where hero_id = p_hero for no key update;
  if not found then return false; end if;
  insert into public.cf_table_tickets (hero_id, hash) values (p_hero, p_hash) on conflict do nothing;
  delete from public.cf_table_tickets where hero_id = p_hero
     and (created_at < now() - interval '10 minutes'
          or hash not in (select hash from public.cf_table_tickets where hero_id = p_hero order by created_at desc limit 5));
  return true;
end $$;

-- Maintenance: run by the database (scheduled below), never by the website --

-- Removes profiles deleted over 30 days ago (with their characters). Keeps
-- every copy from the last 30 days, then the newest per character per day up
-- to 180 days, then one per week. Clears old rate counters and portraits that
-- nothing refers to, party log lines older than 30 days, answered invites older
-- than 7 days, parties closed over 30 days ago, and DM tables nobody has read for
-- 30 days (their heroes are let go).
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
  delete from public.cf_table_invites where status <> 'pending' and created_at < now() - interval '7 days';
  delete from public.cf_tables where read_at < now() - interval '30 days';
  delete from public.cf_table_tickets where created_at < now() - interval '10 minutes';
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
  public.cf_expire(), public.cf_table_expire(uuid), public.cf_invites_waiting(text), public.cf_table_drop(text, boolean),
  public.cf_err(text), public.cf_num(jsonb), public.cf_table_of(text), public.cf_table_newkey(), public.cf_table_tick(uuid, text),
  public.cf_hp_waiting(text), public.cf_hp_undoing(text), public.cf_cond_ids(), public.cf_cond_waiting(text),
  public.cf_init_live(public.cf_table_members), public.cf_init_json(public.cf_table_members),
  public.cf_table_event(text, text, text, jsonb, boolean, text), public.cf_table_hero(text, uuid), public.cf_table_json(uuid), public.cf_table_room_ok(text, text),
  public.cf_table_seat(uuid, text, boolean, boolean), public.cf_table_adopt(uuid, uuid, boolean), public.cf_table_ask(uuid, text, uuid)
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
  public.cf_set_invites(uuid, boolean),
  -- DM tables: the DM's map, then players.
  public.cf_table_create(text), public.cf_table_new_key(text), public.cf_table_read(text), public.cf_table_search(text, text),
  public.cf_table_room(text, text, text), public.cf_table_close_room(text),
  public.cf_table_invite(text, text, text, jsonb, jsonb), public.cf_table_remove(text, text), public.cf_table_party(text, text),
  public.cf_table_portraits(text, jsonb), public.cf_table_hp(text, text, text, jsonb, text), public.cf_table_undo(text, text, text, text),
  public.cf_table_condition(text, text, text, jsonb, text, text), public.cf_table_initiative(text, jsonb),
  public.cf_table_roll(uuid, text, text, integer, integer, text), public.cf_table_ticket(uuid, text, text),
  public.cf_table_answer(uuid, bigint, boolean, boolean, boolean), public.cf_table_leave(uuid, text),
  public.cf_table_block(uuid, uuid, boolean), public.cf_table_start_party(uuid, text, text), public.cf_party_approve(uuid, bigint, boolean)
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
