// Fills filmes_shows.metacritic_score / metacritic_url for the titles never checked, then the oldest
// checked (migration 013 in the filmes repo). One Metacritic search per title.
// Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY. Optional: BATCH (default 500), PAGE_DELAY_MS (2000),
// RECHECK_DAYS (30). Email of the titles with no match: RESEND_API_KEY, EMAIL_FROM, EMAIL_TO (see report.mjs).
import { call, shutdown } from "../../dist/index.js";
import { pickResult, scoreOf } from "./match.mjs";
import { sendReport } from "./report.mjs";

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) throw new Error("set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY");
const batch = Number(process.env.BATCH ?? 500);
const delay = Number(process.env.PAGE_DELAY_MS ?? 2000);
const recheck = Number(process.env.RECHECK_DAYS ?? 30);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sb = (path, init = {}) =>
  fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      "content-type": "application/json",
      ...init.headers,
    },
  });

const cutoff = new Date(Date.now() - recheck * 864e5).toISOString();
const res = await sb(
  `filmes_shows?select=id,show_type,title,original_title,release_year,first_air_year` +
    `&or=(metacritic_checked_at.is.null,metacritic_checked_at.lt.${cutoff})` +
    `&title=not.is.null&order=metacritic_checked_at.asc.nullsfirst,tmdb_popularity.desc.nullslast&limit=${batch}`,
);
if (!res.ok) throw new Error(`supabase ${res.status}: ${await res.text()}`);
const shows = await res.json();
console.log(`${shows.length} titles to check`);

async function search(q) {
  for (let attempt = 1; ; attempt++) {
    const r = await call("metacritic", "search", { q });
    if (r.ok) return r.data;
    // the op answers a search with no results as `input`: that is a title Metacritic doesn't have
    if (r.class === "input") return [];
    // a block or rate limit won't clear by retrying: stop, and leave the rest unchecked
    if (r.class === "rate" || r.class === "blocked" || attempt === 3) throw new Error(`${q}: ${r.class}: ${r.reason}`);
    await sleep(5000 * attempt);
  }
}

// One title's failed search (not a block or rate limit) skips that title instead of stopping the run:
// a film named "Login" once stopped every run at its first title. MAX_FAILS_IN_A_ROW failures in a row
// still stop it, since then the site is the problem, not the title.
const maxFails = Number(process.env.MAX_FAILS_IN_A_ROW ?? 5);
const blocking = (e) => /: (rate|blocked): /.test(e.message);

let matched = 0;
let done = 0;
let failure;
const unmatched = [];
const failed = [];
// titles whose search failed, marked checked only once a later title works (so a broken site marks none)
let pending = [];
const markChecked = async (id, hit) => {
  const patch = await sb(`filmes_shows?id=eq.${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { prefer: "return=minimal" },
    body: JSON.stringify({
      metacritic_score: scoreOf(hit),
      metacritic_url: hit?.url ?? null,
      metacritic_checked_at: new Date().toISOString(),
    }),
  });
  if (!patch.ok) throw new Error(`supabase ${patch.status}: ${await patch.text()}`);
};
try {
  for (const show of shows) {
    let hit;
    try {
      hit = pickResult(show, await search(show.title));
      if (!hit && show.original_title && show.original_title !== show.title) {
        await sleep(delay);
        hit = pickResult(show, await search(show.original_title));
      }
    } catch (e) {
      if (blocking(e)) throw e;
      console.log(`skipped ${show.id}: ${e.message}`);
      pending.push({ show, reason: e.message });
      if (pending.length >= maxFails) throw new Error(`${pending.length} searches failed in a row, last: ${e.message}`);
      await sleep(delay);
      continue;
    }
    // checked even with no match, so the next run moves on to other titles
    await markChecked(show.id, hit);
    for (const p of pending) {
      await markChecked(p.show.id, undefined);
      failed.push({ id: p.show.id, show_type: p.show.show_type, title: p.show.title, reason: p.reason });
    }
    pending = [];
    done++;
    if (hit) matched++;
    else {
      unmatched.push({
        id: show.id,
        show_type: show.show_type,
        title: show.title,
        original_title: show.original_title,
        year: show.show_type === "series" ? show.first_air_year : show.release_year,
      });
    }
    if (done % 50 === 0) console.log(`${done}/${shows.length} checked, ${matched} matched`);
    await sleep(delay);
  }
  // the last titles failed but earlier ones worked this run: the site is fine, so they count as checked too
  if (done > 0) {
    for (const p of pending) {
      await markChecked(p.show.id, undefined);
      failed.push({ id: p.show.id, show_type: p.show.show_type, title: p.show.title, reason: p.reason });
    }
    pending = [];
  }
} catch (e) {
  failure = e;
} finally {
  await shutdown();
  console.log(`checked ${done}, matched ${matched}`);
}
// the email says what was done even when the run stopped early; a failed email never fails the job
await sendReport({ checked: done, matched, unmatched, failed, error: failure?.message }).catch((e) =>
  console.log(`report not sent: ${e.message}`),
);
if (failure) throw failure;
