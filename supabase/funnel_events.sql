-- Funnel events: which steps of the product people reach, and who reached them.
-- Replaces Vercel Analytics, which only works while the site is hosted on
-- Vercel.
--
-- When the visitor is signed in, each row carries their account id and email so
-- the funnel can be read person by person. Logged-out steps (signup_started,
-- and signup_completed before an email is confirmed) have no account, so both
-- columns are null on those rows. The server reads the account from the
-- sign-in cookie; the browser never sends it, so a page cannot attribute an
-- event to someone else. The privacy policy (section 5) says all of this.
--
-- Deleting an account deletes its events (on delete cascade), which is what
-- the privacy policy's deletion promise requires now that rows carry an email.
--
-- Run in the Supabase dashboard: SQL Editor -> New query -> paste -> Run.
-- Safe to re-run, and safe to run over the first version of this file (which
-- had no user columns): it upgrades that table in place and keeps its rows.

begin;

create table if not exists funnel_events (
  id          bigint generated always as identity primary key,
  user_id     uuid references auth.users(id) on delete cascade,
  -- The account's email at the time of the event. user_id is the stable key;
  -- an email can change later.
  email       text,
  -- Mirrors FunnelEvent in lib/track.ts and EVENTS in app/api/track/route.ts.
  -- Adding an event means changing all three.
  event       text not null check (event in (
                'signup_started',
                'signup_completed',
                'scenario_opened',
                'session_started',
                'session_completed',
                'upgrade_clicked'
              )),
  -- Small, flat details such as which scenario or sign-in method. The route
  -- validates them against a per-event allow-list; the size check here is the
  -- backstop so the table can never be used as storage.
  props       jsonb not null default '{}'::jsonb
                check (jsonb_typeof(props) = 'object' and pg_column_size(props) <= 1024),
  created_at  timestamptz not null default now()
);

-- Upgrades a table created by the first version of this file. New columns are
-- added at the end; rows recorded before this ran keep null user columns.
alter table funnel_events add column if not exists user_id uuid references auth.users(id) on delete cascade;
alter table funnel_events add column if not exists email   text;

create index if not exists funnel_events_created_idx on funnel_events (created_at desc);
create index if not exists funnel_events_event_idx   on funnel_events (event, created_at desc);
create index if not exists funnel_events_user_idx    on funnel_events (user_id, created_at desc);

-- Writes go only through the service-role route, like issue_reports and
-- user_research: RLS on with no policy means clients can neither read nor
-- write it, and the grants are revoked as a second lock. This matters more now
-- that rows carry emails.
alter table funnel_events enable row level security;
revoke all on funnel_events from anon, authenticated, public;

-- The only way in. The route accepts logged-out visitors (sign-up events happen
-- before there is an account), so its per-IP limit lives in memory and resets
-- when a server instance recycles. This ceiling holds no matter how many
-- instances or IPs are involved: past 5,000 events in an hour, new ones are
-- dropped. Real traffic is a few hundred a day.
--
-- The first version of this function took only (p_event, p_props). It is
-- dropped and recreated with the user arguments defaulting to null, inside this
-- transaction, so a server still running the old code keeps recording events
-- while the new code deploys.
drop function if exists record_funnel_event(text, jsonb);

create or replace function record_funnel_event(
  p_event   text,
  p_props   jsonb,
  p_user_id uuid default null,
  p_email   text default null
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_recent int;
begin
  select count(*) into v_recent
  from funnel_events
  where created_at > now() - interval '1 hour';

  if v_recent >= 5000 then
    return false;
  end if;

  insert into funnel_events (event, props, user_id, email)
  values (p_event, coalesce(p_props, '{}'::jsonb), p_user_id, p_email);
  return true;
end;
$$;

revoke all on function record_funnel_event(text, jsonb, uuid, text) from public, anon, authenticated;

-- Per day, per person, per step, newest day first. Logged-out steps appear with
-- an empty email. Dropped and recreated because its columns changed.
-- Service role and SQL editor only.
drop view if exists funnel_daily;
create view funnel_daily as
select
  created_at::date as day,
  email,
  event,
  count(*)         as n
from funnel_events
group by 1, 2, 3
order by 1 desc, 2 nulls last, 3;

revoke all on funnel_daily from anon, authenticated, public;

commit;


-- ---------------------------------------------------------------------------
-- Reading the results.
-- ---------------------------------------------------------------------------

-- 1. What one person did, in order.
-- select created_at, event, props
-- from funnel_events where email = 'someone@example.com'
-- order by created_at;

-- 2. How far each person got in the last 30 days (staff accounts excluded).
-- select f.email,
--        bool_or(f.event = 'scenario_opened')   as opened_scenario,
--        bool_or(f.event = 'session_started')   as started,
--        bool_or(f.event = 'session_completed') as completed,
--        bool_or(f.event = 'upgrade_clicked')   as clicked_upgrade
-- from funnel_events f
-- left join dashboard d on d.user_id = f.user_id
-- where f.email is not null and f.created_at > now() - interval '30 days'
--   and coalesce(d.staff, false) = false
-- group by f.email
-- order by completed desc, started desc;

-- 3. The overall funnel for the last 30 days, in step order.
-- select event, count(*) as n, count(distinct user_id) as people
-- from funnel_events
-- where created_at > now() - interval '30 days'
-- group by event
-- order by array_position(array['signup_started','signup_completed',
--   'scenario_opened','session_started','session_completed','upgrade_clicked'], event);

-- 4. Day by day, person by person.
-- select * from funnel_daily limit 100;
