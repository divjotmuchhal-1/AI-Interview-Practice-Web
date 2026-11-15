-- Funnel events: counts of how many people reach each step of the product.
-- Replaces Vercel Analytics, which only works while the site is hosted on
-- Vercel.
--
-- Anonymous by design. The privacy policy promises these counts never carry an
-- email, account id, code, or chat message, so there is no user_id column and
-- the route that writes here never records one. Per-person data already lives
-- in session_starts and the dashboard view; this table answers "how many", not
-- "who".
--
-- Run once in the Supabase dashboard: SQL Editor -> New query -> paste -> Run.
-- Safe to re-run.

create table if not exists funnel_events (
  id          bigint generated always as identity primary key,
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

create index if not exists funnel_events_created_idx on funnel_events (created_at desc);
create index if not exists funnel_events_event_idx   on funnel_events (event, created_at desc);

-- Writes go only through the service-role route, like issue_reports and
-- user_research: RLS on with no policy means clients can neither read nor
-- write it, and the grants are revoked as a second lock.
alter table funnel_events enable row level security;
revoke all on funnel_events from anon, authenticated, public;

-- The only way in. The route accepts logged-out visitors (sign-up events happen
-- before there is an account), so it cannot rate-limit per user, and its
-- per-IP limit lives in memory and resets when a server instance recycles. This
-- ceiling holds no matter how many instances or IPs are involved: past 5,000
-- events in an hour, new ones are dropped. Real traffic is a few hundred a day.
create or replace function record_funnel_event(p_event text, p_props jsonb)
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

  insert into funnel_events (event, props)
  values (p_event, coalesce(p_props, '{}'::jsonb));
  return true;
end;
$$;

revoke all on function record_funnel_event(text, jsonb) from public, anon, authenticated;

-- Counts per day and event, newest first. Service role and SQL editor only.
create or replace view funnel_daily as
select
  created_at::date as day,
  event,
  count(*)         as n
from funnel_events
group by 1, 2
order by 1 desc, 2;

revoke all on funnel_daily from anon, authenticated, public;


-- ---------------------------------------------------------------------------
-- Reading the results.
-- ---------------------------------------------------------------------------

-- 1. The funnel for the last 30 days, in step order.
-- select event, count(*) as n
-- from funnel_events
-- where created_at > now() - interval '30 days'
-- group by event
-- order by array_position(array['signup_started','signup_completed',
--   'scenario_opened','session_started','session_completed','upgrade_clicked'], event);

-- 2. Which scenarios get opened most.
-- select props ->> 'scenario' as scenario, count(*) as opens
-- from funnel_events where event = 'scenario_opened'
-- group by 1 order by 2 desc;

-- 3. Day by day.
-- select * from funnel_daily limit 60;
