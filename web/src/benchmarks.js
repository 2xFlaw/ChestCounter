// Anonymous percentile rankings for the app's dashboard tiles.
// The app sends its own summary figures (no names, Epic IDs, match IDs or replay files) under a random install ID.
// Linking a PC is not needed. A linked PC may add its token so its synced matches are not counted twice.
const J = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const sha = async s => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))), v => v.toString(16).padStart(2, '0')).join('');
export const MATCH_EXTRAS = "CREATE TABLE IF NOT EXISTS match_extras (profile_id TEXT NOT NULL, session_id TEXT NOT NULL, mates INTEGER, duration_s INTEGER, PRIMARY KEY (profile_id, session_id))";
const TABLE = "CREATE TABLE IF NOT EXISTS benchmarks (key TEXT PRIMARY KEY, matches INTEGER NOT NULL, total INTEGER NOT NULL, mates INTEGER NOT NULL, avg REAL NOT NULL, avg_all REAL NOT NULL, best INTEGER NOT NULL, best_all INTEGER NOT NULL, pm REAL, pm_all REAL, updated_at TEXT NOT NULL DEFAULT (datetime('now')))";
// The order matters: it is the order of the columns in the population query below.
const METRICS = ['total', 'mates', 'avg', 'avgAll', 'best', 'bestAll', 'pm', 'pmAll'];
const COLUMNS = { total: 'total', mates: 'mates', avg: 'avg', avgAll: 'avg_all', best: 'best', bestAll: 'best_all', pm: 'pm', pmAll: 'pm_all' };
const MIN_MATCHES = 3;
const num = (v, max) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max;

function validate(b) {
  if (!b || typeof b.id !== 'string' || !/^[a-f0-9]{32}$/.test(b.id)) return null;
  const m = b.matches;
  if (!Number.isSafeInteger(m) || m < 0 || m > 100000) return null;
  const v = {
    total: b.total, mates: b.mates, avg: b.avg, avgAll: b.avgAll,
    best: b.best, bestAll: b.bestAll, pm: b.pm ?? null, pmAll: b.pmAll ?? null,
  };
  if (!Number.isSafeInteger(v.total) || !Number.isSafeInteger(v.mates) || !Number.isSafeInteger(v.best) || !Number.isSafeInteger(v.bestAll)) return null;
  // Plausibility limits: a single Battle Royale match never gets near these.
  if (!num(v.total, m * 400) || !num(v.mates, m * 1200) || !num(v.best, 400) || !num(v.bestAll, 1600)) return null;
  if (!num(v.avg, 400) || !num(v.avgAll, 1600) || v.avg > v.best + 0.001 || v.avgAll > v.bestAll + 0.001 || v.bestAll < v.best) return null;
  if (v.pm !== null && !num(v.pm, 30)) return null;
  if (v.pmAll !== null && !num(v.pmAll, 120)) return null;
  return { matches: m, ...v };
}

async function linkedProfile(req, env) {
  const a = (req.headers.get('authorization') || '').match(/^Bearer ([a-f0-9]+)\.([a-f0-9]+)$/);
  if (!a) return null;
  const pc = await env.DB.prepare('SELECT profile_id FROM linked_pcs WHERE id=? AND token_hash=?').bind(a[1], await sha(a[2])).first();
  return pc ? pc.profile_id : null;
}

// Public website profiles with enough synced matches, one row per profile. Cached because it reads every match.
const PUBLIC_TTL_S = 600;
let memo = null;
async function publicProfiles(env) {
  const now = Date.now();
  if (memo && now - memo.at < PUBLIC_TTL_S * 1000) return memo.rows;
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const ck = new Request('https://cache.chestcounter.internal/benchmarks-public-v1');
  if (cache) {
    try {
      const hit = await cache.match(ck);
      if (hit) { const rows = await hit.json(); memo = { at: now, rows }; return rows; }
    } catch { /* fall through to the database */ }
  }
  const { results } = await env.DB.prepare(`SELECT m.profile_id AS id,
      SUM(m.opened+m.destroyed) AS total,
      CASE WHEN COUNT(e.mates)=COUNT(*) THEN SUM(e.mates) END AS mates,
      AVG(m.opened+m.destroyed) AS avg,
      CASE WHEN COUNT(e.mates)=COUNT(*) THEN AVG(m.opened+m.destroyed+e.mates) END AS avg_all,
      MAX(m.opened+m.destroyed) AS best,
      CASE WHEN COUNT(e.mates)=COUNT(*) THEN MAX(m.opened+m.destroyed+e.mates) END AS best_all,
      CASE WHEN SUM(e.duration_s)>0 THEN SUM(CASE WHEN e.duration_s>0 THEN m.opened+m.destroyed END)*60.0/SUM(e.duration_s) END AS pm,
      CASE WHEN SUM(CASE WHEN e.mates IS NOT NULL THEN e.duration_s END)>0 THEN SUM(CASE WHEN e.duration_s>0 AND e.mates IS NOT NULL THEN m.opened+m.destroyed+e.mates END)*60.0/SUM(CASE WHEN e.mates IS NOT NULL THEN e.duration_s END) END AS pm_all
    FROM matches m JOIN profiles p ON p.id=m.profile_id
    LEFT JOIN match_extras e ON e.profile_id=m.profile_id AND e.session_id=m.session_id
    WHERE p.is_private=0
    GROUP BY m.profile_id HAVING COUNT(*)>=${MIN_MATCHES}`).all();
  memo = { at: now, rows: results };
  if (cache) {
    try { await cache.put(ck, new Response(JSON.stringify(results), { headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${PUBLIC_TTL_S}` } })); } catch { /* cache is optional */ }
  }
  return results;
}

export async function handleBenchmarks(req, env, url) {
  if (url.pathname !== '/api/benchmarks') return null;
  if (req.method !== 'POST' && req.method !== 'DELETE') return J({ error: 'Not found' }, 404);
  const raw = await req.text();
  if (raw.length > 2000) return J({ error: 'Too large' }, 413);
  let body; try { body = JSON.parse(raw); } catch { return J({ error: 'Invalid JSON' }, 400); }
  if (req.method === 'DELETE') {
    // Rankings turned off in the app: its figures are removed straight away.
    if (!body || typeof body.id !== 'string' || !/^[a-f0-9]{32}$/.test(body.id)) return J({ error: 'Invalid ID' }, 400);
    await env.DB.prepare(TABLE).run();
    await env.DB.prepare('DELETE FROM benchmarks WHERE key=?').bind('a:' + await sha('benchmark:' + body.id)).run();
    const linked = await linkedProfile(req, env);
    if (linked) await env.DB.prepare('DELETE FROM benchmarks WHERE key=?').bind('p:' + linked).run();
    return J({ ok: true });
  }
  const v = validate(body);
  if (!v) return J({ error: 'Invalid statistics' }, 400);
  await env.DB.batch([env.DB.prepare(TABLE), env.DB.prepare(MATCH_EXTRAS)]);
  const profile = await linkedProfile(req, env);
  const key = profile ? 'p:' + profile : 'a:' + await sha('benchmark:' + body.id);
  // A PC that links later replaces its anonymous row, so one player never counts twice.
  if (profile) await env.DB.prepare('DELETE FROM benchmarks WHERE key=?').bind('a:' + await sha('benchmark:' + body.id)).run();
  const stored = v.matches >= MIN_MATCHES;
  if (stored) {
    await env.DB.prepare("INSERT INTO benchmarks (key,matches,total,mates,avg,avg_all,best,best_all,pm,pm_all) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET matches=excluded.matches,total=excluded.total,mates=excluded.mates,avg=excluded.avg,avg_all=excluded.avg_all,best=excluded.best,best_all=excluded.best_all,pm=excluded.pm,pm_all=excluded.pm_all,updated_at=datetime('now')")
      .bind(key, v.matches, v.total, v.mates, v.avg, v.avgAll, v.best, v.bestAll, v.pm, v.pmAll).run();
  } else {
    await env.DB.prepare('DELETE FROM benchmarks WHERE key=?').bind(key).run();
  }
  // Population: app rankings from the last 180 days, plus public website profiles with synced matches that the app
  // has not reported yet. Their teammate figures count once every match has them (synced by app 2.4.3+), and their
  // per-minute figures use the matches whose length is known.
  // The public-profile part scans every synced match, so it is cached for a few minutes instead of running on every upload.
  const [own, pub] = await Promise.all([
    env.DB.prepare(`SELECT key,${METRICS.map(k => COLUMNS[k]).join(',')},(matches>=${MIN_MATCHES} AND julianday(updated_at)>julianday('now','-180 days')) AS recent FROM benchmarks`).all(),
    publicProfiles(env),
  ]);
  const reported = new Set(own.results.map(r => r.key));
  const pop = own.results.filter(r => r.recent).concat(pub.filter(r => !reported.has('p:' + r.id)));
  const row = {};
  for (const k of METRICS) {
    const col = COLUMNS[k];
    let n = 0, g = 0;
    for (const r of pop) { const x = r[col]; if (x === null || x === undefined) continue; n++; if (x > (v[k] ?? -1)) g++; }
    row['n_' + k] = n; row['g_' + k] = g;
  }
  const top = {}, players = {};
  for (const k of METRICS) {
    if (v[k] === null) continue;
    // The caller is part of the population only once it has been stored.
    const n = row['n_' + k] + (stored ? 0 : 1), rank = row['g_' + k] + 1;
    players[k] = n;
    top[k] = Math.min(100, Math.max(1, Math.ceil(100 * rank / n)));
  }
  return J({ top, players, minMatches: MIN_MATCHES });
}
