-- Local stand-in for a Supabase project's roles, for the sync tests only.
-- Like Supabase, it hands the website roles access to new tables and functions
-- by default, so the tests prove that schema.sql closes them again.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticator') then
    create role authenticator login password 'cf-test' noinherit;
  end if;
end $$;
grant anon, authenticated to authenticator;
grant usage on schema public to anon, authenticated;
alter default privileges in schema public grant all on tables to anon, authenticated;
alter default privileges in schema public grant all on sequences to anon, authenticated;
alter default privileges in schema public grant all on functions to anon, authenticated;
-- Supabase's realtime.send, as far as schema.sql uses it: it stores the message,
-- and tests/cloud/helpers.mjs (rtPump) passes it on to the listening pages.
create schema if not exists realtime;
create table if not exists realtime.messages (
  id bigserial primary key, topic text, event text, payload jsonb, private boolean, inserted_at timestamptz default now());
create or replace function realtime.send(payload jsonb, event text, topic text, private boolean default true) returns void
language sql as $$ insert into realtime.messages (topic, event, payload, private) values ($3, $2, $1, $4) $$;
