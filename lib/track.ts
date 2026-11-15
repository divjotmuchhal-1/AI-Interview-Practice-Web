/**
 * Funnel events.
 *
 * Page views alone cannot answer the question that matters: where do people
 * stop? These mark the steps between landing and becoming an engaged user.
 *
 * Events go to /api/track, which stores anonymous counts in Supabase
 * (supabase/funnel_events.sql). Never pass anything identifying (email, user
 * id, code, prompts): the route drops any field it does not expect, and the
 * privacy policy promises these counts carry none of that.
 */
export type FunnelEvent =
  | 'signup_started'      // clicked a sign-up method on /login
  | 'signup_completed'    // account created
  | 'scenario_opened'     // opened the session config modal
  | 'session_started'     // actually entered the workspace
  | 'session_completed'   // ended a session and reached the review screen
  | 'upgrade_clicked';    // clicked the button to buy a pack

export function track(event: FunnelEvent, props?: Record<string, string | number | boolean>) {
  if (typeof window === 'undefined') return;
  try {
    const body = JSON.stringify({ event, props: props ?? {} });
    // sendBeacon is delivered even when the page is navigating away, which
    // signup_started and upgrade_clicked always are (to Google, to Stripe). A
    // plain string goes out as text/plain, which needs no CORS preflight.
    const queued =
      typeof navigator.sendBeacon === 'function' && navigator.sendBeacon('/api/track', body);
    if (!queued) {
      void fetch('/api/track', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        keepalive: true,
      }).catch(() => {});
    }
  } catch {
    // Analytics must never break a user flow.
  }
}
