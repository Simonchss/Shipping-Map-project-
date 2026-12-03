// MARGos predictions: small Bayesian models, shared by the browser and the Node scripts (attach to globalThis).
//
// 1. ROUGH-WEATHER CHANCE. For every forecast hour the true wind and wave height are uncertain:
//    true value ~ Normal(consensus of the models, σ), where σ grows with lead time (forecasts get
//    worse further out) and with how much ECMWF, GFS and ICON disagree. From that we get the
//    probability that conditions pass this ship's limit (wind, or waves scaled to its length).
//    Hours within a 12 h block are treated as one event; blocks are combined as independent.
// 2. POSITION. Speed is a normal–normal (conjugate) update: prior = the ship's service speed,
//    data = AIS speed over ground and speeds measured along the recent track. Position error then
//    grows with time since the last fix from speed and course uncertainty, plus a small drift.
// 3. ETA. Distance to go divided by the posterior speed gives a likely (80 %) arrival window.
//
// CALIBRATION. scripts/score.mjs scores past predictions against what happened (squared error,
// Dawid–Sebastiani, CRPS / energy score, Brier) and learns a factor k for each σ so that the
// standardized errors have the right size. setCalibration() applies those factors (k = 1 = untuned).
globalThis.Bayes = (() => {
  const HORIZON_H = 72;

  // ---------- maths ----------
  const erf = x => { const s = Math.sign(x), t = 1 / (1 + 0.3275911 * Math.abs(x)); return s * (1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x)); };
  const Phi = z => 0.5 * (1 + erf(z / Math.SQRT2));
  const pAbove = (limit, mean, sd) => 1 - Phi((limit - mean) / sd);
  const Z80 = 1.2816;           // 80 % two-sided interval
  const R90 = 2.146;            // radius holding 90 % of a round 2-D normal, in σ

  // ---------- calibration (learned by scripts/score.mjs) ----------
  const BUCKETS = [[0, 'h0-12'], [12, 'h12-24'], [24, 'h24-48'], [48, 'h48-72']];
  const bucket = h => { let b = BUCKETS[0][1]; for (const [from, k] of BUCKETS) if (h >= from) b = k; return b; };
  let CAL = { pos: 1, wind: {}, wave: {} };
  const clampK = k => (Number.isFinite(k) ? Math.min(4, Math.max(0.5, k)) : 1);
  function setCalibration(c) {
    CAL = { pos: clampK(c?.pos ?? 1), wind: {}, wave: {} };
    for (const [, b] of BUCKETS) { CAL.wind[b] = clampK(c?.wind?.[b] ?? 1); CAL.wave[b] = clampK(c?.wave?.[b] ?? 1); }
  }
  setCalibration(null);

  // ---------- 1. rough-weather chance ----------
  const WIND_LIMIT_KN = 28;                 // near gale (Beaufort 7)
  const BERTHED_WIND_LIMIT_KN = 34;         // gale: alongside or at anchor ships are sheltered
  const WAVE_LIMIT_M = [[60, 3.5], [120, 4.5], [Infinity, 5.5]]; // by hull length (m)
  const waveLimit = loa => WAVE_LIMIT_M.find(([below]) => (loa ?? 80) < below)[1];
  const effWind = r => Math.max(r.kn ?? -1, r.gust != null ? 0.75 * r.gust : -1);
  // forecast error (1 σ) before calibration: typical 10 m wind error of global models grows ~1.5 → 4.7 kn
  // over 72 h; model disagreement (max − min of three) adds its own variance
  const windSdRaw = (h, spread) => Math.hypot(1.5 + 0.045 * h, (spread ?? 0) / 2);
  const waveSdRaw = (hs, h) => 0.1 + 0.12 * hs + 0.003 * h;
  const windSd = (h, spread) => windSdRaw(h, spread) * CAL.wind[bucket(h)];
  const waveSd = (hs, h) => waveSdRaw(hs, h) * CAL.wave[bucket(h)];
  const BANDS = [[0, 'Low', '#2a9d6f'], [0.10, 'Moderate', '#c98a1b'], [0.30, 'High', '#e0572e'], [0.60, 'Severe', '#a8326e']];
  const band = p => { let b = BANDS[0]; for (const x of BANDS) if (p >= x[0]) b = x; return { label: b[1], color: b[2] }; };

  // chance that one forecast hour is rough for this ship, and what drives it
  function hourRisk(ship, r, { berthed }) {
    const windLim = berthed ? BERTHED_WIND_LIMIT_KN : WIND_LIMIT_KN, waveLim = waveLimit(ship.loa);
    const eff = effWind(r);
    const pw = eff >= 0 ? pAbove(windLim, eff, windSd(r.h, r.spread)) : 0;
    const pv = !berthed && r.wave != null ? pAbove(waveLim, r.wave, waveSd(r.wave, r.h)) : 0;
    const p = 1 - (1 - pw) * (1 - pv);
    return { p, pw, pv, driver: pv > pw ? 'waves' : 'wind', wind: eff, wave: r.wave, windLimit: windLim, waveLimit: berthed ? null : waveLim, ...band(p) };
  }
  function weather(ship, rows, { berthed }) {
    const windLim = berthed ? BERTHED_WIND_LIMIT_KN : WIND_LIMIT_KN, waveLim = waveLimit(ship.loa);
    const blocks = new Map();
    let peak = { p: -1 };
    for (const r of rows.filter(x => x.h <= HORIZON_H)) {
      const { p, pw, pv, wind: eff } = hourRisk(ship, r, { berthed });
      const k = Math.floor(r.h / 12);
      blocks.set(k, Math.max(blocks.get(k) ?? 0, p));
      if (p > peak.p) peak = { p, h: r.h, ts: r.ts, driver: pv > pw ? 'waves' : 'wind', wind: eff, wave: r.wave };
    }
    const chance = 1 - [...blocks.values()].reduce((q, p) => q * (1 - p), 1);
    // shown as 1–99 %: a forecast is never certain either way
    return { score: Math.min(99, Math.max(1, Math.round(chance * 100))), chance, max: 100, ...band(chance), peak, windLimit: windLim, waveLimit: berthed ? null : waveLim };
  }

  // ---------- 2. position ----------
  const POS_BANDS = [[0, 'Low', '#2a9d6f'], [5, 'Medium', '#c98a1b'], [25, 'High', '#e0572e'], [100, 'Very high', '#a8326e']];
  // track: [[ms, lat, lon], …]; dist(a, b) in nm
  function speed(ship, p, dist) {
    let prec = 1 / 9, sum = (ship.serviceSpeed ?? p.sog ?? 10) / 9;           // prior: service speed ± 3 kn
    const add = (v, sd) => { prec += 1 / (sd * sd); sum += v / (sd * sd); };
    if (p.sog != null && p.sog >= 1) add(p.sog, 0.7);                         // AIS speed over ground ± 0.7 kn
    const t = p.track || [];
    for (let i = 1; i < t.length; i++) {
      const hrs = (t[i][0] - t[i - 1][0]) / 36e5;
      if (hrs >= 0.25 && hrs <= 12) { const v = dist([t[i - 1][1], t[i - 1][2]], [t[i][1], t[i][2]]) / hrs; if (v >= 1 && v <= 30) add(v, 1.5); }
    }
    return { mean: sum / prec, sd: Math.sqrt(1 / prec) };
  }
  // σ (nm, per axis) of a round 2-D normal around the estimated position, before calibration
  function posSigmaRaw(v, { ageH, moving, toDest }) {
    if (!moving) return (0.3 + 0.02 * ageH) / R90;                           // drift at a berth or anchor
    const course = (toDest ? 8 : 15) * Math.PI / 180;                         // course error, 1 σ
    const along = v.sd * ageH, across = v.mean * ageH * course;
    return Math.sqrt((along * along + across * across) / 2 + 0.05 + 0.5 * ageH);
  }
  function position(ship, p, { ageH, moving, toDest, dist }) {
    const v = speed(ship, p, dist);
    const sigma = posSigmaRaw(v, { ageH, moving, toDest }) * CAL.pos;
    const radiusNm = Math.min(600, R90 * sigma);
    let b = POS_BANDS[0]; for (const x of POS_BANDS) if (radiusNm >= x[0]) b = x;
    return { score: Math.round(radiusNm), radiusNm, sigma, label: b[1], color: b[2], speed: v };
  }

  // ---------- 3. ETA window ----------
  function eta(distNm, v, now = Date.now()) {
    if (!(distNm >= 0) || !v || v.mean < 1) return null;
    const at = s => now + (distNm / Math.max(1, s)) * 36e5;
    return { mid: at(v.mean), early: at(v.mean + Z80 * v.sd), late: at(Math.max(1, v.mean - Z80 * v.sd)) };
  }

  // ---------- Method tab ----------
  const f1 = v => Number(v).toFixed(1);
  function checksHtml(sc) {
    const s = sc?.stats;
    if (!s || !(s.pos?.n || Object.values(s.wind || {}).some(x => x.n))) return '<p class="fine0">Checking has started: scores appear here once the first forecasts can be compared with what happened (within a few hours).</p>';
    const pick = o => (o?.['h12-24']?.n ? ['h12-24', o['h12-24']] : o?.['h0-12']?.n ? ['h0-12', o['h0-12']] : [null, null]);
    const [wb, w] = pick(s.wind), [, wv] = pick(s.wave), pos = s.pos;
    const row = (chip, title, text) => `<div><dt><span class="mchip">${chip}</span>${title}</dt><dd>${text}</dd></div>`;
    const min = sc.minChecks ?? 20;
    const adj = (k, n) => (n < min ? `Uncertainty is re-tuned from ${min} checks` : Math.abs(k - 1) < 0.05 ? 'No adjustment needed' : `Uncertainty ${k > 1 ? 'widened' : 'narrowed'} ×${f1(k)} to match`);
    const ahead = b => (b === 'h12-24' ? 'about a day ahead' : 'up to 12 h ahead');
    return `<dl class="mlist">
      ${pos?.n ? row(`${Math.round(pos.hit90 * 100)}%`, 'Positions inside the 90% circle', `Target 90%, from ${pos.n} checks; typical miss ${f1(Math.sqrt(pos.se))} nm. ${adj(sc.calib.pos, pos.n)}.`) : ''}
      ${w?.n ? row(`${f1(w.crps)} kn`, `Wind forecast, ${ahead(wb)}`, `Average error score (CRPS, lower is better) from ${w.n} checks. ${adj(sc.calib.wind[wb], w.n)}.`) : ''}
      ${wv?.n ? row(`${f1(wv.crps)} m`, 'Wave forecast', `Average error score (CRPS) from ${wv.n} checks.`) : ''}
    </dl>
    <p class="fine0">Scored every 10 minutes with proper scoring rules (squared error, Dawid–Sebastiani, CRPS / energy score, Brier), and each uncertainty is re-tuned from the results. Last check ${new Date(sc.updatedAt).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}.</p>`;
  }
  const methodHtml = sc => `
    <p class="mlead">Every number here is a prediction with its uncertainty, worked out with simple Bayesian statistics.</p>
    <dl class="mlist">
      <div><dt><span class="mchip">23%</span>Rough weather</dt><dd>The chance this ship meets wind of ${WIND_LIMIT_KN}+ kn or waves above its size limit (${WAVE_LIMIT_M.map(([, m]) => `${m} m`).join(' / ')} for small / medium / large ships) in the next 3 days. The forecast from ECMWF, GFS and ICON is the best guess, and it gets less certain further ahead and when the models disagree.</dd></div>
      <div><dt><span class="mchip">±12 nm</span>Position</dt><dd>Where the ship is now, 90% sure. Its speed is learned from its usual speed plus its recent AIS speeds, and the circle grows with time since the last signal.</dd></div>
      <div><dt><span class="mchip">18–19 Dec</span>Arrival</dt><dd>Likely arrival window (80% sure) from the distance left and the learned speed.</dd></div>
    </dl>
    <h3 class="ch3">How good are the predictions?</h3>
    ${checksHtml(sc)}
    <p class="fine0">Weather is forecast along the ship's current heading, not its voyage plan. A guide, not a replacement for weather routing or the captain's judgement.</p>`;

  return { weather, hourRisk, BANDS, position, speed, eta, methodHtml, setCalibration, bucket, BUCKETS, posSigmaRaw, windSdRaw, waveSdRaw, effWind, Phi, R90, HORIZON_H, WIND_LIMIT_KN, waveLimit, get calibration() { return CAL; } };
})();
