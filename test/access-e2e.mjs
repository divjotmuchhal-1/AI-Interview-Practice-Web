/**
 * End-to-end access check for a paying customer.
 *
 * Answers one question: can this account open a Large Codebase Debugging
 * scenario, talk to the coach, and finish the problem?
 *
 * Nothing here touches production. The subscription row is copied into a
 * throwaway Postgres container and the real functions from supabase/credits.sql
 * are run against the copy, so credits are spent in the sandbox and the live
 * account is only ever read. The one external call is to Anthropic, billed to
 * the key in .env.local (the operator's), never the customer's.
 *
 *   npx tsx test/access-e2e.mjs <user_id>
 */
import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import { pathToFileURL } from 'url';
import Anthropic from '@anthropic-ai/sdk';

const ROOT = new URL('..', import.meta.url).pathname;
const USER = process.argv[2];
if (!USER) { console.error('usage: access-e2e.mjs <user_id>'); process.exit(2); }

const C = { ok: '\x1b[32m', no: '\x1b[31m', dim: '\x1b[90m', off: '\x1b[0m' };
let failures = 0;
const check = (name, pass, detail = '') => {
  if (!pass) failures++;
  console.log(`  ${pass ? C.ok + 'PASS' : C.no + 'FAIL'}${C.off}  ${name}${detail ? C.dim + '  ' + detail + C.off : ''}`);
};
const sh = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8' }).trim();

function env(key) {
  const line = readFileSync(`${ROOT}/.env.local`, 'utf8').split('\n').find((l) => l.startsWith(key + '='));
  return line ? line.slice(key.length + 1).replace(/^['"]|['"]$/g, '').trim() : null;
}

// ── Read the live row (read-only) ────────────────────────────────────────────
const SUPA = env('NEXT_PUBLIC_SUPABASE_URL'), SRV = env('SUPABASE_SERVICE_ROLE_KEY');
const res = await fetch(`${SUPA}/rest/v1/user_subscriptions?user_id=eq.${USER}&select=*`, {
  headers: { apikey: SRV, Authorization: `Bearer ${SRV}` },
});
const [row] = await res.json();
if (!row) { console.error('no subscription row for', USER); process.exit(2); }

console.log(`\n${C.dim}account under test${C.off}  credits=${row.credits_remaining} ` +
            `expires=${String(row.credits_expire_at).slice(0, 10)} ai_calls=${row.ai_calls_remaining}\n`);

// ── 1. Entitlement, against the real SQL functions in a sandbox ──────────────
const CT = 'access_e2e_db';
try { execFileSync('docker', ['rm', '-f', CT], { stdio: 'ignore' }); } catch { /* not running */ }
sh('docker', ['run', '-d', '--name', CT, '-e', 'POSTGRES_PASSWORD=x', 'postgres:15']);
for (let i = 0; i < 40; i++) {
  try { sh('docker', ['exec', CT, 'pg_isready', '-U', 'postgres']); break; }
  catch { await new Promise((r) => setTimeout(r, 500)); }
}
const psql = (sql) => sh('docker', ['exec', CT, 'psql', '-U', 'postgres', '-tAc', sql]);
const q = (v) => (v === null || v === undefined ? 'null' : `'${String(v).replace(/'/g, "''")}'`);

psql(`create schema auth; create role anon; create role authenticated; create role service_role;
  create table auth.users(id uuid primary key, email text);
  create table user_subscriptions(user_id uuid primary key, stripe_customer_id text,
    stripe_subscription_id text, status text default 'free', sessions_used_this_month int default 0,
    sessions_reset_at timestamptz, updated_at timestamptz, trial_used bool default false,
    trial_used_at timestamptz, credits_remaining int default 0, credits_expire_at timestamptz,
    ai_calls_remaining int default 60, ai_calls_reset_at timestamptz);
  insert into auth.users values (${q(USER)}, 'under-test');
  insert into user_subscriptions values (${q(USER)}, ${q(row.stripe_customer_id)},
    ${q(row.stripe_subscription_id)}, ${q(row.status)}, ${row.sessions_used_this_month},
    ${q(row.sessions_reset_at)}, ${q(row.updated_at)}, ${row.trial_used}, ${q(row.trial_used_at)},
    ${row.credits_remaining}, ${q(row.credits_expire_at)}, ${row.ai_calls_remaining},
    ${q(row.ai_calls_reset_at)});`);
sh('docker', ['cp', `${ROOT}/supabase/credits.sql`, `${CT}:/c.sql`]);
execFileSync('docker', ['exec', CT, 'psql', '-U', 'postgres', '-q', '-f', '/c.sql'], { stdio: 'ignore' });

const started = psql(`select ok from consume_session(${q(USER)}::uuid);`);
check('can start a session', started === 't', `consume_session -> ok=${started}`);
const aiOk = psql(`select ok from consume_ai_call(${q(USER)}::uuid);`);
check('can make an AI call', aiOk === 't', `consume_ai_call -> ok=${aiOk}`);

// ── 2. The track gate, at this account's real balance ────────────────────────
const { TRACKS } = await import(pathToFileURL(`${ROOT}/data/scenarios.js`).href);
const FREE_TRACK_LIMIT = 3;
const idx = TRACKS.findIndex((t) => t.id === 'systems-debug');
const tier = row.status === 'pro' ? 'pro' : 'free';
const credits = row.credits_remaining ?? 0;
const locked = tier === 'free' && credits <= 0 && idx >= FREE_TRACK_LIMIT;
check('Large Codebase Debugging is unlocked', !locked, `track ${idx + 1} of ${TRACKS.length}, tier=${tier}`);

const scenario = TRACKS[idx].scenarios[0];
const part = scenario.parts[0];
check('scenario loads with its files', Object.keys(part.starterFiles).length > 1,
      `${scenario.title}, ${Object.keys(part.starterFiles).length} files`);

// ── 3. The bug is really there (starter must fail) ───────────────────────────
const { runTests } = await import(pathToFileURL(`${ROOT}/utils/testRunner.js`).href);
const before = await runTests(part.starterFiles, scenario, 0);
const tally = (r) => {
  const all = [...(r.visible ?? []), ...(r.hidden ?? [])];
  return { pass: all.filter((t) => t.passed).length, total: all.length, err: r.moduleError };
};
const b = tally(before);
check('starter code fails its tests', b.pass < b.total && !b.err, `${b.pass}/${b.total} passing`);

// ── 4. Prompt the coach and get a usable answer ──────────────────────────────
const client = new Anthropic({ apiKey: env('ANTHROPIC_API_KEY') });
const failing = [...(before.visible ?? []), ...(before.hidden ?? [])].find((t) => !t.passed);
let reply = '';
try {
  const msg = await client.messages.create({
    model: 'claude-sonnet-4-6',
    max_tokens: 600,
    system: [
      'You are an interview coach for a debugging exercise. Guide the candidate with',
      'escalating hints and diagnostic questions. Never write the corrected function for them.',
      '',
      `Scenario: ${scenario.title}`,
      part.readme ?? '',
      '',
      'Files:',
      ...Object.entries(part.starterFiles).map(([n, c]) => `--- ${n} ---\n${c}`),
    ].join('\n'),
    messages: [{
      role: 'user',
      content: `The test "${failing?.description ?? 'a test'}" is failing. ` +
               `Which file should I look at first, and what specifically should I check there?`,
    }],
  });
  reply = msg.content.filter((x) => x.type === 'text').map((x) => x.text).join('');
  check('coach answers a prompt', reply.length > 40, `${reply.length} chars back`);
  // Deliberately NOT asserting that it names a file. The coach is built to
  // withhold the location until the candidate has reasoned about the symptom,
  // so a reply that jumps straight to "look in pricingEngine.js" would mean the
  // guardrail had failed. What matters is that the reply is about this problem
  // rather than generic advice, so the check is for scenario vocabulary.
  const vocab = [
    ...String(scenario.title).toLowerCase().split(/\W+/),
    ...String(failing?.description ?? '').toLowerCase().split(/\W+/),
    String(scenario.testRunner?.functionName ?? '').toLowerCase(),
  ].filter((w) => w.length > 4);
  const hits = [...new Set(vocab)].filter((w) => reply.toLowerCase().includes(w));
  check('answer is specific to this scenario', hits.length >= 2,
        hits.length ? `picks up: ${hits.slice(0, 4).join(', ')}` : 'reply reads generic');
  check('coach withholds the fix', !/^\s*(here'?s the fix|replace .* with)/i.test(reply),
        'did not open by handing over code');
} catch (e) {
  check('coach answers a prompt', false, e?.message ?? String(e));
  check('answer is grounded in this codebase', false, 'skipped');
}

// ── 5. The scenario can actually be completed ────────────────────────────────
const after = await runTests({ ...part.starterFiles, ...(part.answerFiles ?? {}) }, scenario, 0);
const a = tally(after);
check('scenario completes with the fix applied', a.pass === a.total && a.total > 0 && !a.err,
      `${a.pass}/${a.total} passing`);

// ── Teardown. Production was never written to. ───────────────────────────────
try { sh('docker', ['rm', '-f', CT]); } catch { /* already gone */ }
if (reply) console.log(`\n${C.dim}coach said: "${reply.slice(0, 150).replace(/\n/g, ' ')}…"${C.off}`);
console.log(`\n  ${failures === 0 ? C.ok + 'ALL CHECKS PASSED' : C.no + failures + ' CHECK(S) FAILED'}${C.off}\n`);
process.exit(failures === 0 ? 0 : 1);
