// Weather engine shared by the browser (site/app.js) and the GitHub Action
// (scripts/fetch-weather.mjs). Fetches Open-Meteo for each ship's projected route,
// combines three global models into a consensus + spread, and adds sea state,
// visibility, currents and pressure tendency. Exposes globalThis.WeatherCore.
(function (root) {
  const FC = 'https://api.open-meteo.com/v1/forecast';
  const MA = 'https://marine-api.open-meteo.com/v1/marine';
  const MODELS = ['ecmwf_ifs025', 'gfs_seamless', 'icon_seamless'];
  const HORIZON_H = 72;
  const ROUTE_HOURS = Array.from({ length: HORIZON_H / 6 + 1 }, (_, i) => i * 6);
  const FC_VARS = 'wind_speed_10m,wind_direction_10m,wind_gusts_10m,visibility,pressure_msl';
  const MA_VARS = 'wave_height,wave_direction,wave_period,wind_wave_height,swell_wave_height,swell_wave_period,swell_wave_direction,ocean_current_velocity,ocean_current_direction';
  const CHUNK = 50; // locations per request
  const R = Math.PI / 180;

  const wrapLon = l => ((l + 540) % 360) - 180;
  const isMoving = p => (p.sog ?? 0) >= 1 && p.cog != null;
  const r1 = v => (v == null || Number.isNaN(v) ? null : Math.round(v * 10) / 10);

  // Great-circle destination from lat/lon, bearing (deg), distance (nm).
  function project(lat, lon, brg, nm) {
    const d = nm / 3440.065, p1 = lat * R, l1 = lon * R, b = brg * R;
    const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(b));
    const l2 = l1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
    return [p2 / R, wrapLon(l2 / R)];
  }

  // Dead-reckoned position now, and an error radius that grows with fix age.
  // With a known destination roughly ahead, the ship is moved along the great circle toward it
  // (and stops there) instead of along its last course; that also allows reckoning further ahead.
  function estimate(p, ageH, dest) {
    const VC = root.VoyageCore;
    const moving = isMoving(p);
    const toDest = !!(moving && dest && VC && VC.headingFits(p, dest));
    let est = [p.lat, p.lon], arrived = false;
    if (moving && toDest && ageH <= 21 * 24) {
      const total = VC.distanceNm([p.lat, p.lon], dest), run = p.sog * ageH;
      est = VC.along([p.lat, p.lon], dest, total ? run / total : 1);
      arrived = run >= total;
    } else if (moving && ageH <= 48) est = project(p.lat, p.lon, p.cog, p.sog * ageH);
    // following a known destination keeps the error growing more slowly than open dead reckoning
    const rate = toDest ? 0.06 * p.sog + 0.4 : 0.12 * (p.sog || 0) + 0.6;
    const radiusNm = Math.min(600, moving ? 0.5 + ageH * rate : 0.3 + ageH * 0.02);
    return { est, radiusNm, moving: moving && !arrived, toDest, arrived };
  }

  // True wind angle relative to heading: 0 = head to wind, ±180 = dead downwind, negative = port.
  const twa = (windFrom, heading) => (windFrom == null || heading == null ? null : ((windFrom - heading + 540) % 360) - 180);

  // Fetches each distinct location once (rounded to 0.05°, finer than any model grid): ships in the
  // same port and the repeated points of stationary ships share one request slot.
  async function om(base, pts, params) {
    if (!pts.length) return [];
    const key = p => `${p[0].toFixed(2)},${wrapLon(p[1]).toFixed(2)}`, snap = v => Math.round(v * 20) / 20;
    const uniq = new Map();
    for (const p of pts) { const k = key([snap(p[0]), snap(p[1])]); if (!uniq.has(k)) uniq.set(k, [snap(p[0]), snap(p[1])]); }
    const res = await omFetch(base, [...uniq.values()], params);
    const byKey = new Map([...uniq.keys()].map((k, i) => [k, res[i]]));
    return pts.map(p => byKey.get(key([snap(p[0]), snap(p[1])])));
  }
  // Requests run a few at a time; on HTTP 429 (Open-Meteo's per-minute limit) they wait and retry.
  // root.WX_PACE = { concurrency, retryWaitMs, retries, deadline (epoch ms) } lets the server job pace itself more gently.
  async function omFetch(base, pts, params) {
    const { concurrency = 3, retryWaitMs = 20e3, retries = 2, deadline = Infinity } = root.WX_PACE || {};
    const chunks = [];
    for (let i = 0; i < pts.length; i += CHUNK) chunks.push(pts.slice(i, i + CHUNK));
    const one = async c => {
      const lat = c.map(p => p[0].toFixed(3)).join(','), lon = c.map(p => wrapLon(p[1]).toFixed(3)).join(',');
      for (let a = 0; ; a++) {
        const r = await fetch(`${base}?latitude=${lat}&longitude=${lon}&timeformat=unixtime&timezone=GMT&${params}`);
        if (r.status === 429 && a < retries && Date.now() + retryWaitMs * (a + 1) < deadline) { await new Promise(res => setTimeout(res, retryWaitMs * (a + 1))); continue; }
        if (!r.ok) throw new Error(`${base.split('/')[2]} HTTP ${r.status}`);
        const j = await r.json();
        return Array.isArray(j) ? j : [j];
      }
    };
    const parts = new Array(chunks.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(concurrency, chunks.length) }, async () => {
      while (next < chunks.length) { const i = next++; parts[i] = await one(chunks[i]); }
    }));
    return parts.flat();
  }

  // All series for one variable: the unsuffixed key (single model) or one per model suffix.
  function series(res, key) {
    const h = res?.hourly;
    if (!h) return [];
    return Object.keys(h).filter(k => k === key || MODELS.some(m => k === `${key}_${m}`)).map(k => h[k]);
  }
  function idxAt(times, t) {
    if (!times) return -1;
    let best = 0, bd = Infinity;
    for (let i = 0; i < times.length; i++) { const d = Math.abs(times[i] - t); if (d < bd) { bd = d; best = i; } }
    return best;
  }
  // nearest non-null value within ±3 h (some models are 3-hourly further out)
  function valAt(a, i) {
    if (!a || i < 0) return null;
    for (let d = 0; d <= 3; d++) { if (a[i - d] != null) return a[i - d]; if (a[i + d] != null) return a[i + d]; }
    return null;
  }
  const median = a => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  const circMean = a => { let x = 0, y = 0; for (const d of a) { x += Math.cos(d * R); y += Math.sin(d * R); } return (Math.atan2(y, x) / R + 360) % 360; };

  // Consensus of all available models at time t.
  function sample(res, key, t, kind) {
    const i = idxAt(res?.hourly?.time, t);
    const vals = series(res, key).map(a => valAt(a, i)).filter(v => v != null);
    if (!vals.length) return { v: null, spread: null };
    if (kind === 'dir') return { v: circMean(vals), spread: null };
    return { v: median(vals), spread: vals.length > 1 ? Math.max(...vals) - Math.min(...vals) : null };
  }

  // Route points for the forecast: toward the destination when known (stopping there), else along the course.
  function routePoints(it, hours = ROUTE_HOURS) {
    const VC = root.VoyageCore;
    if (!it.moving) return hours.map(() => ({ pt: it.start, hdg: null }));
    if (it.dest && VC) {
      const total = VC.distanceNm(it.start, it.dest);
      return hours.map(h => {
        const f = total ? (it.sog * h) / total : 1;
        if (f >= 1) return { pt: it.dest, hdg: null, arrived: true };
        const pt = VC.along(it.start, it.dest, f);
        return { pt, hdg: VC.bearing(pt, it.dest) };
      });
    }
    return hours.map(h => ({ pt: project(it.start[0], it.start[1], it.cog, it.sog * h), hdg: it.cog }));
  }

  // items: [{mmsi, start:[lat,lon], moving, cog, sog, dest?:[lat,lon]}]
  async function shipWeather(items, { t0 = Date.now() / 1000, hours = ROUTE_HOURS } = {}) {
    const plans = items.map(it => routePoints(it, hours));
    const pts = plans.flatMap(pl => pl.map(x => x.pt));
    let wx, multiModel = true;
    try {
      wx = await om(FC, pts, `hourly=${FC_VARS}&models=${MODELS.join(',')}&wind_speed_unit=kn&forecast_days=4`);
    } catch (e) {
      multiModel = false; // fall back to Open-Meteo's single best-match model
      wx = await om(FC, pts, `hourly=${FC_VARS}&wind_speed_unit=kn&forecast_days=4`);
    }
    const sea = await om(MA, pts, `hourly=${MA_VARS}&forecast_days=4`).catch(() => []);
    const ships = {};
    let k = 0;
    for (const [n, it] of items.entries()) {
      const plan = plans[n];
      const rows = hours.map((h, i) => {
        const w = wx[k + i], s = sea[k + i], t = t0 + h * 3600;
        const kn = sample(w, 'wind_speed_10m', t), dir = sample(w, 'wind_direction_10m', t, 'dir');
        const cur = sample(s, 'ocean_current_velocity', t);
        return {
          h, ts: Math.round(t), lat: r1(pts[k + i][0]), lon: r1(pts[k + i][1]),
          kn: r1(kn.v), spread: r1(kn.spread), dir: r1(dir.v), gust: r1(sample(w, 'wind_gusts_10m', t).v),
          vis: r1(sample(w, 'visibility', t).v), pres: r1(sample(w, 'pressure_msl', t).v),
          wave: r1(sample(s, 'wave_height', t).v), wdir: r1(sample(s, 'wave_direction', t, 'dir').v), per: r1(sample(s, 'wave_period', t).v),
          wwh: r1(sample(s, 'wind_wave_height', t).v), swh: r1(sample(s, 'swell_wave_height', t).v),
          swp: r1(sample(s, 'swell_wave_period', t).v), swd: r1(sample(s, 'swell_wave_direction', t, 'dir').v),
          cur: r1(cur.v == null ? null : cur.v / 1.852), curDir: r1(sample(s, 'ocean_current_direction', t, 'dir').v), // km/h → kn
          a: plan[i].hdg != null ? r1(twa(dir.v, plan[i].hdg)) : null, hdg: r1(plan[i].hdg), arrived: plan[i].arrived || undefined,
        };
      });
      const p0 = rows[0]?.pres, p12 = rows.find(r => r.h === 12)?.pres;
      ships[it.mmsi] = { moving: it.moving, toDest: !!it.dest, rows, pressureDrop12h: p0 != null && p12 != null ? r1(p0 - p12) : null };
      k += hours.length;
    }
    return { generatedAt: new Date(t0 * 1000).toISOString(), multiModel, models: multiModel ? MODELS : ['best_match'], horizonH: HORIZON_H, ships };
  }

  root.WeatherCore = { FC, MA, MODELS, HORIZON_H, ROUTE_HOURS, project, estimate, routePoints, isMoving, twa, wrapLon, om, sample, idxAt, shipWeather };
})(globalThis);
