import { NextResponse, type NextRequest } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { checkRateLimit, rateLimitResponse } from '@/lib/rateLimit';
import { readJsonCapped } from '@/lib/inputLimits';
import { obj } from '@/lib/validate';

// Anonymous funnel counts, written to supabase/funnel_events.sql.
//
// No login required: signup_started fires before an account exists. Nothing
// identifying is stored. The IP is read only to key the in-memory rate limit
// below and is never written anywhere, which is what the privacy policy says.

// One event with a few short fields is well under 200 characters.
const MAX_TRACK_CHARS = 2_000;

// A whole session sends about four events, so this only bites a script. People
// behind one shared IP (a campus network) share it, which is acceptable for
// counts. The durable ceiling is the 5,000-per-hour cap in record_funnel_event.
const PER_IP_PER_MINUTE = 60;

type PropKind = 'scenario' | 'bool' | 'method';

// Which fields each event may carry. Anything else is dropped, so a caller
// cannot attach an email or free text to a count. Mirrors FunnelEvent in
// lib/track.ts and the check constraint in supabase/funnel_events.sql: adding
// an event means changing all three.
const EVENTS: Record<string, Record<string, PropKind>> = {
  signup_started:    { method: 'method' },
  signup_completed:  { method: 'method' },
  scenario_opened:   { scenario: 'scenario' },
  session_started:   { scenario: 'scenario', aiEnabled: 'bool', practiceMode: 'bool' },
  session_completed: { scenario: 'scenario', aiEnabled: 'bool' },
  upgrade_clicked:   {},
};

const METHODS = new Set(['email', 'google']);
// Scenario ids are kebab-case slugs such as "lru-cache"; "unknown" is the
// fallback the practice page sends when none is set.
const SCENARIO_ID = /^[a-z0-9-]{1,80}$/;

function clean(kind: PropKind, v: unknown): string | boolean | undefined {
  switch (kind) {
    case 'bool':     return typeof v === 'boolean' ? v : undefined;
    case 'method':   return typeof v === 'string' && METHODS.has(v) ? v : undefined;
    case 'scenario': return typeof v === 'string' && SCENARIO_ID.test(v) ? v : undefined;
  }
}

function clientIp(req: NextRequest): string {
  const forwarded = req.headers.get('x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0].trim();
  return req.headers.get('x-real-ip') ?? 'unknown';
}

export async function POST(req: NextRequest) {
  const rl = checkRateLimit(`ip:${clientIp(req)}`, 'track', PER_IP_PER_MINUTE);
  if (!rl.ok) return rateLimitResponse(rl.retryAfter!);

  // The client sends this with navigator.sendBeacon as text/plain, so the body
  // is parsed as JSON whatever the content type says.
  const parsed = await readJsonCapped<unknown>(req, MAX_TRACK_CHARS);
  if (!parsed.ok) return parsed.response;

  const body = obj(parsed.data);
  const event = typeof body.event === 'string' ? body.event : '';
  const spec = Object.prototype.hasOwnProperty.call(EVENTS, event) ? EVENTS[event] : undefined;
  if (!spec) return NextResponse.json({ error: 'unknown_event' }, { status: 400 });

  const submitted = obj(body.props);
  const props: Record<string, string | boolean> = {};
  for (const [key, kind] of Object.entries(spec)) {
    const value = clean(kind, submitted[key]);
    if (value !== undefined) props[key] = value;
  }

  const { error } = await createAdminClient().rpc('record_funnel_event', {
    p_event: event,
    p_props: props,
  });
  // Logged so a missing table or a broken function shows up in the server logs
  // instead of silently dropping every event for weeks.
  if (error) console.error('funnel event insert failed:', error.message);

  // 204 whatever happened to the insert: a count that failed to save must never
  // look like a failed action to the person using the app.
  return new Response(null, { status: 204 });
}
