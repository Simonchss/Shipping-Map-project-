// What ships actually do, learned from public data only. Runs after score.mjs on every update.
//
// 1. WIND DEPENDENCE. Each moving ship is sampled at most every SAMPLE_EVERY_H: its AIS speed over
//    ground, and the wind it met (Open-Meteo at the same place and hour) as strength and true wind
//    angle. The mutual information I(speed ; wind) says, in bits, how much knowing the wind tells
//    you about the ship's speed. A ship that sails on wind has a clear signal; a battery tug has
//    none. Storm hours (> 34 kn) are dropped, because they slow every ship whatever drives it.
//    Small samples overstate mutual information, so each value is compared with the same ship's
//    speeds shuffled against the wind (a permutation test): only the excess above that counts.
//
// 2. ELECTRIFICATION SCREENING. Port visits (stopped ≥ 1 h at a port in ports.json, or moored at
//    any other place) give each ship's port distribution. Its entropy H turns into perplexity 2^H,
//    the effective number of ports it uses. Few ports and short legs: charging is predictable and
//    battery-electric is realistic. Many ports or long legs: a drop-in fuel is the answer.
//    Ports where low-perplexity ships concentrate are where chargers pay off.
//
// Files (deployed, not committed, like positions and weather):
//   site/data/insights.json        small summary read by the site
//   site/data/insights-state.json  samples and visits, read by the next run (PREVIOUS_INSIGHTS_URL)

import { readFile, writeFile } from 'node:fs/promises';

await import(new URL('../site/voyage-core.js', import.meta.url));
await import(new URL('../site/weather-core.js', import.meta.url));
const WC = globalThis.WeatherCore, VC = globalThis.VoyageCore;
// gentle pacing: this step must never eat the weather budget
globalThis.WX_PACE = { concurrency: 1, retryWaitMs: 30e3, retries: 1, deadline: Date.now() + 90e3 };

const OUT_PUBLIC = 'site/data/insights.json', OUT_STATE = 'site/data/insights-state.json';
const PREV = process.env.PREVIOUS_INSIGHTS_URL;
const SAMPLE_EVERY_H = Number(process.env.SAMPLE_EVERY_H || 1);
const KEEP_DAYS = 120, MAX_SAMPLES = 600, MAX_VISITS = 300;
const STORM_KN = 34, MIN_WIND_N = 40, EARLY_WIND_N = 15, MIN_VISITS = 4; // early: a first, less certain result from 15 samples
const PORT_NM = 6, VISIT_MIN_H = 1;
const now = Date.now();

const read = async (f, d) => { try { return JSON.parse(await readFile(f, 'utf8')); } catch { return d; } };
const fleet = (await read('site/data/fleet.json', { ships: [] })).ships;
const positions = await read('site/data/positions.json', { ships: {} });
const ports = (await read('site/data/ports.json', { ports: {} })).ports;
const weather = await read('site/data/weather.json', { ships: {} });
if (positions.demo) { console.log('Sample positions: no insights.'); process.exit(0); }

// ---------- previous state ----------
let st = { since: new Date(now).toISOString(), wind: {}, visits: {}, cur: {} };
if (PREV) {
  try {
    const r = await fetch(`${PREV}?t=${now}`);
    if (r.ok) {
      st = { ...st, ...(await r.json()) };
      await writeFile(OUT_STATE, JSON.stringify(st)); // keep what was learned even if this run fails
    } else console.log(`No previous insights (HTTP ${r.status}); starting fresh.`);
  } catch (e) { console.log(`No previous insights (${e.message}); starting fresh.`); }
}

const fixT = p => Date.parse(p.time);
const STOPPED = new Set(['Moored', 'At anchor', 'Aground']);
const underWay = p => p.sog != null && p.sog >= 0.5 && !STOPPED.has(p.navStatus);
const nearestPort = (lat, lon) => {
  let best = null, bd = Infinity;
  for (const [code, pt] of Object.entries(ports)) { const d = VC.distanceNm([lat, lon], [pt.lat, pt.lon]); if (d < bd) { bd = d; best = code; } }
  return bd <= PORT_NM ? best : null;
};

// ---------- 1. wind samples ----------
const due = [];
for (const f of fleet) {
  const p = positions.ships?.[f.mmsi];
  if (!p || p.lat == null || !p.time || !underWay(p) || p.cog == null) continue;
  const t = fixT(p);
  if (now - t > 2 * 36e5) continue;                                   // only fresh fixes
  const last = st.wind[f.mmsi]?.at(-1)?.[0] ?? 0;
  if (t - last < SAMPLE_EVERY_H * 36e5) continue;
  due.push({ f, p, t });
}
let added = 0, fromForecast = 0, failed = '';
const keep = (f, p, t, kn, dir) => {
  const a = WC.twa(dir, p.cog);
  if (kn == null || a == null) return false;
  (st.wind[f.mmsi] ||= []).push([t, +p.sog.toFixed(1), Math.round(Math.abs(a)), +kn.toFixed(1)]);
  added++; return true;
};
// first the forecast this run already computed (its first row is the wind at the ship now: free)
const rest = due.filter(({ f, p, t }) => {
  const r = weather.ships?.[f.mmsi]?.rows?.[0];
  if (!r || r.h !== 0 || Math.abs(r.ts * 1000 - t) > 1.5 * 36e5 || Math.hypot(r.lat - p.lat, WC.wrapLon(r.lon - p.lon)) > 0.3) return true;
  if (keep(f, p, t, r.kn, r.dir)) { fromForecast++; return false; }
  return true;
});
// then Open-Meteo for the others, gently (one request, one retry)
if (rest.length) {
  try {
    const res = await WC.om(WC.FC, rest.map(x => [x.p.lat, x.p.lon]), 'hourly=wind_speed_10m,wind_direction_10m&wind_speed_unit=kn&past_days=1&forecast_days=1');
    rest.forEach(({ f, p, t }, i) => keep(f, p, t, WC.sample(res[i], 'wind_speed_10m', t / 1000).v, WC.sample(res[i], 'wind_direction_10m', t / 1000, 'dir').v));
  } catch (e) { failed = ` (Open-Meteo: ${e.message}; ${rest.length} ships wait for the next run)`; }
}
// ---------- 1b. backfill from the AIS track ----------
// Each stretch of track between two fixes 0.5–3 h apart gives a speed (distance / time) and a course
// (bearing); the wind there and then comes from Open-Meteo's recent past (past_days). This fills the
// history from the days already on the map instead of waiting for new fixes. Locations are snapped to
// 0.5° and capped per run (BACKFILL_LOCS) so it stays well inside Open-Meteo's free limits;
// st.bf[mmsi] remembers how far each ship's track has been read.
const BACKFILL_LOCS = Number(process.env.BACKFILL_LOCS || 60);
st.bf ||= {};
let backfilled = 0;
{
  const snap = v => Math.round(v * 2) / 2, segs = [], locs = new Set(), bfBefore = { ...st.bf };
  const order = [...fleet].sort((a, b) => (['sail', 'wing', 'rotor'].includes(b.tech) - ['sail', 'wing', 'rotor'].includes(a.tech)));
  for (const f of order) {
    const tr = positions.ships?.[f.mmsi]?.track || [], from = st.bf[f.mmsi] ?? 0, have = (st.wind[f.mmsi] || []).map(x => x[0]);
    const mine = [];
    let lastT = -Infinity;
    // stretches of about an hour: from each point, the first later point at least 1 h on (at most 3 h)
    for (let i = 0, j = 1; i < tr.length - 1; i = Math.max(i + 1, j)) {
      j = i + 1; while (j < tr.length && tr[j][0] - tr[i][0] < 36e5) j++;
      if (j >= tr.length) break;
      const [t0, la0, lo0] = tr[i], [t1, la1, lo1] = tr[j], hrs = (t1 - t0) / 36e5, tm = (t0 + t1) / 2;
      if (t1 <= from || now - tm > 30 * 864e5 || hrs > 3) continue;
      const kn = VC.distanceNm([la0, lo0], [la1, lo1]) / hrs;
      if (kn < 1 || kn > 30 || tm - lastT < SAMPLE_EVERY_H * 36e5 || have.some(h => Math.abs(h - tm) < SAMPLE_EVERY_H * 36e5)) continue;
      const pt = [snap((la0 + la1) / 2), snap(WC.wrapLon((lo0 + lo1) / 2))];
      mine.push({ f, t: Math.round(tm), sog: kn, cog: VC.bearing([la0, lo0], [la1, lo1]), pt, end: t1 });
      lastT = tm;
    }
    const need = new Set(mine.map(x => x.pt.join())), fresh = [...need].filter(k => !locs.has(k));
    if (locs.size + fresh.length > BACKFILL_LOCS && locs.size) break;         // the rest waits for the next run
    fresh.forEach(k => locs.add(k)); segs.push(...mine);
    if (tr.length) st.bf[f.mmsi] = Math.max(from, tr[tr.length - 1][0]);
  }
  if (segs.length) {
    const days = Math.min(31, Math.ceil((now - Math.min(...segs.map(x => x.t))) / 864e5) + 1);
    try {
      const pts = [...locs].map(k => k.split(',').map(Number)), res = await WC.om(WC.FC, pts, `hourly=wind_speed_10m,wind_direction_10m&wind_speed_unit=kn&past_days=${days}&forecast_days=1`);
      const byLoc = new Map([...locs].map((k, i) => [k, res[i]]));
      for (const x of segs) {
        const r = byLoc.get(x.pt.join()); if (!r) continue;
        const kn = WC.sample(r, 'wind_speed_10m', x.t / 1000).v, dir = WC.sample(r, 'wind_direction_10m', x.t / 1000, 'dir').v;
        if (keep(x.f, { sog: x.sog, cog: x.cog }, x.t, kn, dir)) { backfilled++; added--; }
      }
    } catch (e) {
      st.bf = bfBefore;                                                        // retry these ships next run
      failed += ` (backfill: ${e.message})`;
    }
  }
}
for (const [k, a] of Object.entries(st.wind)) st.wind[k] = a.sort((x, y) => x[0] - y[0]).filter(x => now - x[0] < KEEP_DAYS * 864e5).slice(-MAX_SAMPLES);

// ---------- 2. port visits ----------
let visitsAdded = 0;
for (const f of fleet) {
  const p = positions.ships?.[f.mmsi];
  if (!p || p.lat == null || !p.time) continue;
  const t = fixT(p), stopped = !underWay(p) && (p.sog == null || p.sog < 0.5);
  const code = stopped ? nearestPort(p.lat, p.lon) : null;
  // a stop counts at a known port, or anywhere the ship reports itself moored (quays not in the gazetteer)
  const key = code || (stopped && p.navStatus === 'Moored' ? `~${p.lat.toFixed(1)},${p.lon.toFixed(1)}` : null);
  if (!key) { if (!stopped || p.sog >= 0.5) delete st.cur[f.mmsi]; continue; }
  const c = st.cur[f.mmsi];
  if (!c || c.key !== key) { st.cur[f.mmsi] = { key, lat: +p.lat.toFixed(3), lon: +p.lon.toFixed(3), since: t, counted: false }; continue; }
  if (!c.counted && t - c.since >= VISIT_MIN_H * 36e5) {
    (st.visits[f.mmsi] ||= []).push([c.since, key, c.lat, c.lon]);
    c.counted = true; visitsAdded++;
  }
}
for (const [k, a] of Object.entries(st.visits)) st.visits[k] = a.filter(x => now - x[0] < KEEP_DAYS * 864e5).slice(-MAX_VISITS);

// ---------- information measures ----------
const log2 = Math.log2;
// plug-in entropy (bits) of counts, plus the Miller–Madow small-sample correction
function entropy(counts, n, mm = false) {
  let h = 0, m = 0;
  for (const c of counts) if (c > 0) { const q = c / n; h -= q * log2(q); m++; }
  return mm ? h + (m - 1) / (2 * n * Math.LN2) : h;
}
function mutualInfo(xs, ys, kx, ky) {
  const n = xs.length, cx = new Array(kx).fill(0), cy = new Array(ky).fill(0), cxy = new Array(kx * ky).fill(0);
  for (let i = 0; i < n; i++) { cx[xs[i]]++; cy[ys[i]]++; cxy[xs[i] * ky + ys[i]]++; }
  return entropy(cx, n) + entropy(cy, n) - entropy(cxy, n);
}
// speed bins: the ship's own quartiles (by rank, so ties never empty a bin)
function quartileBins(v) {
  const idx = v.map((x, i) => [x, i]).sort((a, b) => a[0] - b[0]), out = new Array(v.length);
  idx.forEach(([, i], r) => { out[i] = Math.min(3, Math.floor((4 * r) / v.length)); });
  return out;
}
const STRENGTH = [8, 16, 24], ANGLE = [60, 120];  // kn; degrees off the bow: upwind / reaching / downwind
const binOf = (v, edges) => edges.filter(e => v >= e).length;
const windBin = (kn, a) => binOf(kn, STRENGTH) * 3 + binOf(a, ANGLE);
let seed = 20261203;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const median = a => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length ? (s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : null; };

function windDependence(samples) {
  const ok = samples.filter(s => s[3] <= STORM_KN);
  if (ok.length < EARLY_WIND_N) return { n: ok.length };
  const sp = quartileBins(ok.map(s => s[1])), wb = ok.map(s => windBin(s[3], s[2]));
  const mi = mutualInfo(sp, wb, 4, 12);
  // permutation test: the same speeds shuffled against the same winds
  const nulls = [], perm = [...sp];
  for (let k = 0; k < 300; k++) {
    for (let i = perm.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [perm[i], perm[j]] = [perm[j], perm[i]]; }
    nulls.push(mutualInfo(perm, wb, 4, 12));
  }
  const nullMean = nulls.reduce((a, b) => a + b, 0) / nulls.length;
  const p = (nulls.filter(x => x >= mi).length + 1) / (nulls.length + 1);
  const hS = entropy([0, 1, 2, 3].map(b => sp.filter(x => x === b).length), sp.length);
  const share = Math.max(0, mi - nullMean) / hS;                     // share of speed uncertainty explained by wind
  // plain profile: median speed in light / moderate / fresh / strong wind, off the wind (≥ 60°)
  const prof = [0, 1, 2, 3].map(b => { const v = ok.filter(s => s[2] >= 60 && binOf(s[3], STRENGTH) === b).map(s => s[1]); return v.length >= 3 ? +median(v).toFixed(1) : null; });
  const verdict = p < 0.05 && share >= 0.15 ? 'driven' : p < 0.05 ? 'some' : 'none';
  return { n: ok.length, early: ok.length < MIN_WIND_N, mi: +mi.toFixed(3), nullMi: +nullMean.toFixed(3), p: +p.toFixed(3), share: +share.toFixed(3), verdict, prof };
}

function portPattern(visits) {
  if (visits.length < MIN_VISITS) return { visits: visits.length };
  const counts = {};
  for (const v of visits) counts[v[1]] = (counts[v[1]] || 0) + 1;
  const n = visits.length, H = entropy(Object.values(counts), n), perplexity = 2 ** H;
  const legs = [];
  for (let i = 1; i < visits.length; i++) if (visits[i][1] !== visits[i - 1][1]) legs.push(VC.distanceNm([visits[i - 1][2], visits[i - 1][3]], [visits[i][2], visits[i][3]]));
  const medLegNm = median(legs);
  const days = Math.max(1, (visits.at(-1)[0] - visits[0][0]) / 864e5);
  const verdict = perplexity <= 3 && medLegNm != null && medLegNm <= 40 ? 'battery' : perplexity <= 6 && (medLegNm == null || medLegNm <= 120) ? 'plugin' : 'dropin';
  const top = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, c]) => [ports[k]?.name || 'other quay', +(c / n).toFixed(2)]);
  return { visits: n, places: Object.keys(counts).length, H: +H.toFixed(2), perplexity: +perplexity.toFixed(1), medLegNm: medLegNm == null ? null : Math.round(medLegNm), perWeek: +(n / days * 7).toFixed(1), verdict, top };
}

// ---------- output ----------
const out = { updatedAt: new Date(now).toISOString(), since: st.since, minWindN: MIN_WIND_N, earlyWindN: EARLY_WIND_N, minVisits: MIN_VISITS, wind: {}, ports: {}, chargers: [] };
for (const f of fleet) {
  if (st.wind[f.mmsi]?.length) out.wind[f.mmsi] = windDependence(st.wind[f.mmsi]);
  if (st.visits[f.mmsi]?.length) out.ports[f.mmsi] = portPattern(st.visits[f.mmsi]);
}
// charger siting: visits per week at known ports by ships whose pattern suits batteries
const site = {};
for (const f of fleet) {
  const pp = out.ports[f.mmsi];
  if (!pp?.verdict || pp.verdict === 'dropin') continue;
  const v = st.visits[f.mmsi], days = Math.max(1, (v.at(-1)[0] - v[0][0]) / 864e5);
  for (const x of v) if (ports[x[1]]) { const s = site[x[1]] ||= { code: x[1], name: ports[x[1]].name, perWeek: 0, ships: new Set() }; s.perWeek += 7 / days; s.ships.add(f.name); }
}
out.chargers = Object.values(site).map(s => ({ ...s, perWeek: +s.perWeek.toFixed(1), ships: [...s.ships] })).sort((a, b) => b.perWeek - a.perWeek).slice(0, 8);
out.totals = { windSamples: Object.values(st.wind).reduce((t, a) => t + a.length, 0), visits: Object.values(st.visits).reduce((t, a) => t + a.length, 0) };

await writeFile(OUT_STATE, JSON.stringify(st));
await writeFile(OUT_PUBLIC, JSON.stringify(out));
const ready = Object.values(out.wind).filter(x => x.verdict).length, readyP = Object.values(out.ports).filter(x => x.verdict).length;
console.log(`Insights: +${added} wind samples, ${fromForecast} from this run's forecast, +${backfilled} backfilled from tracks${failed} (${out.totals.windSamples} total, ${ready} ships scored), +${visitsAdded} port visits (${out.totals.visits} total, ${readyP} ships screened).`);
