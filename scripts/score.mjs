// Scores past MARGos predictions against what actually happened, and re-tunes their uncertainty.
// Runs after fetch-weather.mjs on every update.
//
// Proper scoring rules, following "Evaluating Probabilistic Forecasts for Maritime Engineering
// Operations" (TIDE-ITRH/scoringrules): each says something different about a forecast distribution.
//   SE    squared error of the forecast mean                       (is the best guess right?)
//   DSS   Dawid–Sebastiani: log det Σ + (y − μ)ᵀ Σ⁻¹ (y − μ)       (is the spread / tail right?)
//   CRPS  continuous ranked probability score, closed form for a normal (1-D: wind, waves)
//   ES    energy score, its 2-D analogue, by Monte Carlo             (positions)
//   Brier (p − outcome)² for the yes/no "rough" probability at each forecast hour
// All are negatively oriented: lower is better. Running values are exponentially weighted means.
// Plain-language companions (not used for calibration):
//   bias   mean of (observed − forecast): > 0 means the forecast runs low
//   ae     mean absolute error;  in80 share inside the 80 % band;  hit50 / hit90 share inside those circles
//   sep    squared error of persistence ("conditions stay as at issue time"), for a skill score
//   ev, tp, fn, fp  rough-weather hours: observed, warned & happened, missed, false alarm (warned = p ≥ 50 %)
//
// What is checked
//   Positions: the forecast made from a ship's earlier fix (≥ SCORE_MIN_GAP_H before) is compared
//              with its next AIS fix. Only ships that were moving (dead reckoning) are scored.
//   Weather:   forecast hours issued earlier (kept for 72 h) are compared with the fresh model
//              analysis (lead time 0) at the same time and place, by lead-time bucket.
//
// Calibration ("dynamic"): for a correctly sized Gaussian forecast the standardized squared error
// z² = (y − μ)² / σ² averages 1 per dimension. From the untuned σ, k = √(mean z² per dimension) is
// the factor that makes it so; bayes.js multiplies its σ by k once MIN_N checks exist.
//
// Env:
//   PREVIOUS_SCORES_URL  deployed data/score-state.json (scores, calibration and pending forecasts)
//   SCORE_MIN_GAP_H      shortest position forecast to score, hours (default 1)

import { readFile, writeFile } from 'node:fs/promises';

await import(new URL('../site/voyage-core.js', import.meta.url));
await import(new URL('../site/weather-core.js', import.meta.url));
await import(new URL('../site/bayes.js', import.meta.url));
const WC = globalThis.WeatherCore, VC = globalThis.VoyageCore, B = globalThis.Bayes;

const OUT_PUBLIC = 'site/data/scores.json';        // small: read by every visitor
const OUT_STATE = 'site/data/score-state.json';    // larger: read only by the next run
const PREV = process.env.PREVIOUS_SCORES_URL;
const MIN_GAP_H = Number(process.env.SCORE_MIN_GAP_H || 1), MAX_GAP_H = 48;
const ALPHA_MIN = 0.02;      // exponential weighting: roughly the last 50 checks dominate
const MIN_N = 20;            // checks before a calibration factor is applied
const MAX_POS_ERR_NM = 300;  // larger jumps are AIS glitches or ID mix-ups, not forecast errors
const FC_EVERY_H = 5.5, FC_KEEP_H = 80, MATCH_H = 1.5, MATCH_DEG = 0.5;
const now = Date.now();

const read = async (f, d) => { try { return JSON.parse(await readFile(f, 'utf8')); } catch { return d; } };
const fleet = (await read('site/data/fleet.json', { ships: [] })).ships;
const positions = await read('site/data/positions.json', { ships: {} });
const weather = await read('site/data/weather.json', { ships: {} });
if (positions.demo) { console.log('Sample positions: nothing to score.'); process.exit(0); }

// ---------- previous state ----------
let st = { stats: { pos: {}, wind: {}, wave: {} }, snap: {}, fc: {}, hist: [] };
if (PREV) {
  try {
    const r = await fetch(`${PREV}?t=${now}`);
    if (r.ok) {
      st = { ...st, ...(await r.json()) };
      // keep the last scores deployed even if this run fails part-way
      await writeFile(OUT_STATE, JSON.stringify(st));
      await writeFile(OUT_PUBLIC, JSON.stringify(publicPart(st)));
    } else console.log(`No previous scores (HTTP ${r.status}); starting fresh.`);
  } catch (e) { console.log(`No previous scores (${e.message}); starting fresh.`); }
}
const calibOf = s => {
  const k = a => (a?.n >= MIN_N ? Math.sqrt(a.z2) : 1);
  const c = { pos: k(s.pos), wind: {}, wave: {} };
  for (const [, b] of B.BUCKETS) { c.wind[b] = k(s.wind[b]); c.wave[b] = k(s.wave[b]); }
  return c;
};
B.setCalibration(calibOf(st.stats)); // score what visitors were actually shown

// ---------- scoring helpers ----------
const phi = z => Math.exp(-z * z / 2) / Math.sqrt(2 * Math.PI);
const crpsNormal = (y, mu, sd) => { const z = (y - mu) / sd; return sd * (z * (2 * B.Phi(z) - 1) + 2 * phi(z) - 1 / Math.sqrt(Math.PI)); };
const dss1 = (y, mu, sd) => Math.log(sd * sd) + ((y - mu) / sd) ** 2;
// energy score of a round 2-D normal N(0, σ²I) for an error vector e, by Monte Carlo with a fixed seed
const NORMALS = (() => {
  let s = 12345; const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) + 0.5) / 2147483648;
  return Array.from({ length: 500 }, () => { const r = Math.sqrt(-2 * Math.log(rnd())), t = 2 * Math.PI * rnd(); return [r * Math.cos(t), r * Math.sin(t)]; });
})();
function energyScore(ex, ey, sd) {
  let a = 0, b = 0;
  NORMALS.forEach(([x, y], i) => {
    a += Math.hypot(sd * x - ex, sd * y - ey);
    const [x2, y2] = NORMALS[(i + 1) % NORMALS.length];
    b += Math.hypot(sd * (x - x2), sd * (y - y2));
  });
  return a / NORMALS.length - 0.5 * b / NORMALS.length;
}
function add(acc, obs) {
  acc.n = (acc.n || 0) + 1;
  const a = Math.max(1 / acc.n, ALPHA_MIN);
  for (const [k, v] of Object.entries(obs)) acc[k] = acc[k] == null ? v : acc[k] + a * (v - acc[k]);
}
// plain-language companions for one forecast value: bias, absolute error, 80 % band, rough-weather warning outcome
const Z80 = 1.2816;
const plain = (y, mu, sd, p, hit) => {
  const warned = p >= 0.5 ? 1 : 0;
  return { bias: y - mu, ae: Math.abs(y - mu), in80: Math.abs(y - mu) <= Z80 * sd ? 1 : 0, ev: hit, tp: warned & hit, fn: (1 - warned) & hit, fp: warned & (1 - hit) };
};
const counts = { pos: 0, wind: 0, wave: 0 };

// ---------- positions ----------
for (const f of fleet) {
  const p = positions.ships?.[f.mmsi];
  if (!p || p.lat == null || !p.time) continue;
  const t = Date.parse(p.time), sn = st.snap[f.mmsi];
  if (sn) {
    const dtH = (t - sn.t) / 36e5;
    if (dtH < MIN_GAP_H) continue;              // keep the older fix until the gap is worth scoring
    if (dtH <= MAX_GAP_H) {
      const p0 = { lat: sn.lat, lon: sn.lon, sog: sn.sog, cog: sn.cog };
      const e = WC.estimate(p0, dtH, null);
      if (e.moving) {
        const sdRaw = B.posSigmaRaw({ mean: sn.vm, sd: sn.vs }, { ageH: dtH, moving: true, toDest: false });
        const sd = sdRaw * B.calibration.pos;
        const ey = (p.lat - e.est[0]) * 60, ex = (WC.wrapLon(p.lon - e.est[1])) * 60 * Math.cos((p.lat + e.est[0]) * Math.PI / 360);
        const d2 = ex * ex + ey * ey;
        if (Math.sqrt(d2) <= MAX_POS_ERR_NM) {
          add(st.stats.pos, { se: d2, dss: 2 * Math.log(sd * sd) + d2 / (sd * sd), es: energyScore(ex, ey, sd), hit90: Math.sqrt(d2) <= B.R90 * sd ? 1 : 0, hit50: Math.sqrt(d2) <= 1.1774 * sd ? 1 : 0, ae: Math.sqrt(d2), gapH: dtH, z2: d2 / (sdRaw * sdRaw) / 2 });
          counts.pos++;
        }
      }
    }
  }
  const v = B.speed(f, p, VC.distanceNm);
  st.snap[f.mmsi] = { t, lat: p.lat, lon: p.lon, sog: p.sog ?? null, cog: p.cog ?? null, vm: +v.mean.toFixed(2), vs: +v.sd.toFixed(2) };
}
for (const k of Object.keys(st.snap)) if (!positions.ships?.[k]) delete st.snap[k];

// ---------- weather ----------
// stored forecast rows: [ts, h, lat, lon, effWind, spread, wave]; scored rows are set to null
const shipById = Object.fromEntries(fleet.map(f => [String(f.mmsi), f]));
for (const [id, d] of Object.entries(weather.ships || {})) {
  const f = shipById[id], rows = d?.rows;
  if (!f || !rows?.length) continue;
  const o = rows[0], fresh = o.h === 0 && Math.abs(now / 1000 - o.ts) < 3600;
  const list = (st.fc[id] || []).filter(x => now / 1000 - x.gen < FC_KEEP_H * 3600);
  if (fresh) {
    const yW = B.effWind(o), lim = B.waveLimit(f.loa);
    for (const fcst of list) {
      fcst.rows.forEach((r, i) => {
        if (!r || r[1] === 0 || Math.abs(r[0] - o.ts) > MATCH_H * 3600 || Math.hypot(r[2] - o.lat, WC.wrapLon(r[3] - o.lon)) > MATCH_DEG) return;
        const [, h, , , mu, spread, wave] = r, b = B.bucket(h);
        if (mu != null && mu >= 0 && yW >= 0) {
          const sdRaw = B.windSdRaw(h, spread), sd = sdRaw * B.calibration.wind[b];
          const p = 1 - B.Phi((B.WIND_LIMIT_KN - mu) / sd), hit = yW >= B.WIND_LIMIT_KN ? 1 : 0;
          const acc = st.stats.wind[b] ||= {};
          add(acc, { se: (yW - mu) ** 2, dss: dss1(yW, mu, sd), crps: crpsNormal(yW, mu, sd), brier: (p - hit) ** 2, z2: ((yW - mu) / sdRaw) ** 2, ...plain(yW, mu, sd, p, hit) });
          if (fcst.obs0?.[0] != null) add(acc.skill ||= {}, { se: (yW - mu) ** 2, sep: (yW - fcst.obs0[0]) ** 2 });
          counts.wind++;
        }
        if (wave != null && o.wave != null) {
          const sdRaw = B.waveSdRaw(wave, h), sd = sdRaw * B.calibration.wave[b];
          const p = 1 - B.Phi((lim - wave) / sd), hit = o.wave >= lim ? 1 : 0;
          const acc = st.stats.wave[b] ||= {};
          add(acc, { se: (o.wave - wave) ** 2, dss: dss1(o.wave, wave, sd), crps: crpsNormal(o.wave, wave, sd), brier: (p - hit) ** 2, z2: ((o.wave - wave) / sdRaw) ** 2, ...plain(o.wave, wave, sd, p, hit) });
          if (fcst.obs0?.[1] != null) add(acc.skill ||= {}, { se: (o.wave - wave) ** 2, sep: (o.wave - fcst.obs0[1]) ** 2 });
          counts.wave++;
        }
        fcst.rows[i] = null;
      });
    }
    // keep this forecast for later checks (at most one every FC_EVERY_H per ship)
    const last = list.reduce((m, x) => Math.max(m, x.gen), 0);
    if (o.ts - last >= FC_EVERY_H * 3600) {
      const r2 = v => (v == null ? null : Math.round(v * 100) / 100);
      list.push({ gen: o.ts, obs0: [r2(B.effWind(o)), r2(o.wave)], rows: rows.filter(r => r.h > 0).map(r => [r.ts, r.h, r2(r.lat), r2(r.lon), r2(B.effWind(r)), r2(r.spread), r2(r.wave)]) });
    }
  }
  st.fc[id] = list;
}
for (const k of Object.keys(st.fc)) if (!st.fc[k].length || !shipById[k]) delete st.fc[k];

// ---------- calibration, history, output ----------
st.calib = calibOf(st.stats);
st.updatedAt = new Date(now).toISOString();
const day = st.updatedAt.slice(0, 10), w24 = st.stats.wind['h12-24'] || {};
const today = { d: day, posHit: st.stats.pos.hit90 ?? null, posN: st.stats.pos.n || 0, windCrps24: w24.crps ?? null, windN24: w24.n || 0, kPos: st.calib.pos };
st.hist = [...(st.hist || []).filter(x => x.d !== day), today].slice(-60);

function publicPart(s) {
  const round = o => JSON.parse(JSON.stringify(o, (k, v) => (typeof v === 'number' ? Math.round(v * 1000) / 1000 : v)));
  return round({ updatedAt: s.updatedAt, minChecks: MIN_N, calib: s.calib, stats: s.stats, hist: s.hist });
}
await writeFile(OUT_STATE, JSON.stringify(st));
await writeFile(OUT_PUBLIC, JSON.stringify(publicPart(st)));
const fk = k => (Math.abs(k - 1) < 0.005 ? '1' : k.toFixed(2));
console.log(`Scored ${counts.pos} position, ${counts.wind} wind and ${counts.wave} wave forecasts. Totals: positions ${st.stats.pos.n || 0}, wind ${Object.values(st.stats.wind).reduce((t, a) => t + a.n, 0)}. Calibration k: position ${fk(st.calib.pos)}, wind ${B.BUCKETS.map(([, b]) => fk(st.calib.wind[b])).join('/')}.`);
