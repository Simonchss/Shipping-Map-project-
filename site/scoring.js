// Scoring model for Wind Fleet Live. Every threshold and weight is in this file
// and the site renders its "How scores work" panel from these same tables,
// so the published method and the computed numbers can never drift apart.
//
// RISK = WEATHER HAZARD (1–5) × SHIP VULNERABILITY (1–5)  →  1–25 (5×5 risk matrix)
//   Hazard        = worst of: wind, sea state (size-scaled, steepness-aware), visibility,
//                   sailing conditions (propulsion-scaled), over the next HORIZON_H hours
//                   along the projected route, using the consensus of three weather models.
//   Vulnerability = weighted mean of size, propulsion and cargo sensitivity.
//   Confidence    = low when the position is uncertain or the weather models disagree.
// UNCERTAINTY (1–5) = weighted mean of fix age, data completeness and data source.
globalThis.Scoring = (() => {
  const HORIZON_H = 72;
  const MODELS = [
    { id: 'ecmwf_ifs025', label: 'ECMWF IFS' },
    { id: 'gfs_seamless', label: 'NOAA GFS' },
    { id: 'icon_seamless', label: 'DWD ICON' },
  ];
  // score = 1 + number of thresholds reached
  const step = (v, thresholds) => v == null ? null : 1 + thresholds.filter(t => v >= t).length;
  const stepBelow = (v, thresholds) => v == null ? null : 1 + thresholds.filter(t => v < t).length;
  const round1 = x => Math.round(x * 10) / 10;

  // ---------- hazard ----------
  const WIND_KN = [17, 22, 28, 41];         // Beaufort 5, 6, 7, 9 lower bounds
  const GUST_FACTOR = 0.75;                 // effective wind = max(sustained, 0.75 × gust)
  const SIZE_CLASSES = [                    // significant wave height thresholds scale with hull length
    { name: 'small',  maxLoa: 60,       waves: [1.5, 2.5, 3.5, 5] },
    { name: 'medium', maxLoa: 120,      waves: [2, 3, 4.5, 6] },
    { name: 'large',  maxLoa: Infinity, waves: [2.5, 4, 5.5, 7] },
  ];
  const STEEP = 1 / 25;                     // wave steepness Hs / (1.56 T²) above which seas count as steep (+1)
  const VIS_M = [3704, 1852, 926, 200];     // visibility below 2 nm, 1 nm, 0.5 nm, 200 m
  const ADVERSE_SHARE = [0.15, 0.30, 0.50, 0.75]; // share of route hours with head wind ≥ 15 kn or calm < 6 kn
  const SPREAD_KN = { fair: 6, poor: 12 };  // max model disagreement on wind speed
  const PRESSURE_DROP = 8;                  // hPa fall within 12 h flagged as a deepening low (shown, not scored)
  const sizeClass = loa => SIZE_CLASSES.find(c => (loa ?? 80) < c.maxLoa);
  const steepness = (hs, t) => (hs != null && t ? hs / (1.56 * t * t) : null);

  // ---------- vulnerability ----------
  const SIZE_LOA = [
    { below: 30, s: 5, label: 'under 30 m' }, { below: 60, s: 4, label: '30–60 m' },
    { below: 100, s: 3, label: '60–100 m' }, { below: 150, s: 2, label: '100–150 m' }, { below: Infinity, s: 1, label: '150 m and over' },
  ];
  const PROPULSION = {
    'sail-primary':  { s: 4, cap: 5, label: 'Sail is the main propulsion; small auxiliary engine' },
    'hybrid':        { s: 3, cap: 3, label: 'Sails and engines share propulsion' },
    'wind-assisted': { s: 2, cap: 2, label: 'Engines are primary; wind rigs cut fuel' },
    // cap 0: wind direction does not limit these ships, so sailing conditions are not scored
    'battery-electric': { s: 3, cap: 0, label: 'Battery-electric; range limited by stored energy, no engine reserve' },
    'battery-hybrid':   { s: 2, cap: 0, label: 'Engines plus batteries; battery adds power redundancy' },
  };
  const CARGO = {
    'general': { s: 2, label: 'Palletised general cargo (wine, coffee, cocoa…)' },
    'roro':    { s: 3, label: 'Ro-ro: trailers, vehicles, containers; lashing-sensitive' },
    'project': { s: 5, label: 'High-value project cargo (e.g. launcher stages)' },
    'bulk':      { s: 2, label: 'Dry bulk (ore, coal, grain); cargo shift and liquefaction risk' },
    'passenger': { s: 4, label: 'Passengers and vehicles (ro-pax)' },
    'deck':      { s: 5, label: 'Deck cargo exposed to green water' },
    'container': { s: 3, label: 'Containers; stack collapse and loss risk in heavy rolling' },
    'tanker':    { s: 3, label: 'Liquid cargo (fuel, chemicals); spill consequence' },
    'live-fish': { s: 3, label: 'Live fish in wells; free-surface and welfare risk' },
    'offshore-supply': { s: 4, label: 'Offshore supply: deck cargo and work alongside platforms' },
    'service':   { s: 1, label: 'No cargo: towage or harbour service' },
  };
  const V_WEIGHTS = { size: 0.4, propulsion: 0.3, cargo: 0.3 };
  const RISK_BANDS = [[1, 'Low', '#2a9d6f'], [5, 'Moderate', '#c98a1b'], [10, 'High', '#e0572e'], [15, 'Severe', '#a8326e']];

  // ---------- uncertainty ----------
  const AGE_H = [1, 6, 24, 72];
  const U_WEIGHTS = { age: 0.6, completeness: 0.25, source: 0.15 };
  const UNC_BANDS = [[1, 'Low', '#2a9d6f'], [2, 'Medium', '#c98a1b'], [3, 'High', '#e0572e'], [4, 'Very high', '#a8326e']];

  const band = (bands, v) => { let b = bands[0]; for (const x of bands) if (v >= x[0]) b = x; return { label: b[1], color: b[2] }; };
  const fmt = (v, d = 0) => (v == null ? '–' : Number(v).toFixed(d));
  const at = h => (h ? ` at +${h} h` : ' now');

  function vulnerability(ship) {
    const size = SIZE_LOA.find(r => (ship.loa ?? 80) < r.below);
    const prop = PROPULSION[ship.propulsion] || PROPULSION['wind-assisted'];
    const cargo = CARGO[ship.cargo] || CARGO.general;
    const factors = [
      { name: 'Size', value: `${ship.loa ?? '?'} m LOA`, s: size.s, w: V_WEIGHTS.size },
      { name: 'Propulsion', value: prop.label, s: prop.s, w: V_WEIGHTS.propulsion },
      { name: 'Cargo', value: ship.cargoNote || cargo.label, s: cargo.s, w: V_WEIGHTS.cargo },
    ];
    return { score: round1(factors.reduce((t, f) => t + f.s * f.w, 0)), factors };
  }

  // rows: [{h, kn, gust, spread, wave, per, vis, a}], a = true wind angle (null when not under way)
  function hazard(ship, rows, { moving, berthed }) {
    rows = rows.filter(r => r.h <= HORIZON_H);
    let w = { v: null, h: 0 }, sea = { s: 1, hs: null, per: null, steep: false, h: 0 }, vis = { v: null, h: 0 };
    const cls = sizeClass(ship.loa);
    for (const r of rows) {
      const eff = Math.max(r.kn ?? -1, r.gust != null ? r.gust * GUST_FACTOR : -1);
      if (eff >= 0 && (w.v == null || eff > w.v)) w = { v: eff, h: r.h };
      if (r.wave != null) {
        const st = steepness(r.wave, r.per);
        const steep = st != null && st >= STEEP && r.wave >= 1.5;
        const s = Math.min(5, step(r.wave, cls.waves) + (steep ? 1 : 0));
        if (s > sea.s || (s === sea.s && r.wave > (sea.hs ?? -1))) sea = { s, hs: r.wave, per: r.per, steep, h: r.h };
      }
      if (r.vis != null && (vis.v == null || r.vis < vis.v)) vis = { v: r.vis, h: r.h };
    }
    const windS = step(w.v, WIND_KN) ?? 1;
    const factors = [{ name: 'Wind', value: `${fmt(w.v)} kn effective${at(w.h)}${berthed ? ' (berthed: −1, sheltered)' : ''}`, s: berthed ? Math.max(1, windS - 1) : windS }];
    if (berthed) factors.push({ name: 'Sea state', value: 'Alongside or at anchor: sheltered, not scored', s: 1 });
    else factors.push({ name: 'Sea state', value: `${fmt(sea.hs, 1)} m${sea.per ? `, ${fmt(sea.per)} s` : ''}${sea.steep ? ', steep (+1)' : ''}${at(sea.h)} (${cls.name}-ship scale)`, s: sea.s });
    const visTxt = vis.v == null ? 'no data' : `${vis.v >= 10000 ? '10+ km' : vis.v >= 1000 ? fmt(vis.v / 1000, 1) + ' km' : fmt(vis.v) + ' m'} minimum${at(vis.h)}`;
    // fog only matters to a ship that is navigating
    factors.push(berthed ? { name: 'Visibility', value: `${visTxt} (berthed: not scored)`, s: 1 } : { name: 'Visibility', value: visTxt, s: stepBelow(vis.v, VIS_M) ?? 1 });
    const propW = PROPULSION[ship.propulsion] || PROPULSION['wind-assisted'];
    if (moving && propW.cap > 0) {
      const prop = propW;
      const bad = rows.filter(r => (r.kn != null && r.kn < 6) || (r.a != null && Math.abs(r.a) < 45 && r.kn >= 15)).length / rows.length;
      factors.push({ name: 'Sailing conditions', value: `${Math.round(bad * 100)}% of hours head wind or calm${prop.cap < 5 ? ` (capped at ${prop.cap}: engine backup)` : ''}`, s: Math.min(prop.cap, step(bad, ADVERSE_SHARE)) });
    }
    const worst = factors.reduce((m, f) => (f.s > m.s ? f : m), factors[0]);
    return { score: worst.s, driver: worst.name, factors };
  }

  function agreement(rows) {
    const s = rows.filter(r => r.h <= HORIZON_H).reduce((m, r) => (r.spread != null && r.spread > m.v ? { v: r.spread, h: r.h } : m), { v: null, h: 0 });
    const label = s.v == null ? 'Single model' : s.v >= SPREAD_KN.poor ? 'Poor' : s.v >= SPREAD_KN.fair ? 'Fair' : 'Good';
    return { label, spread: s.v, h: s.h };
  }

  function risk(ship, rows, ctx) {
    const H = hazard(ship, rows, ctx), V = vulnerability(ship), A = agreement(rows);
    const score = Math.round(H.score * V.score);
    const why = [];
    if (ctx.uncertainty >= 3) why.push('position uncertain');
    if (A.label === 'Poor') why.push(`models disagree by ${fmt(A.spread)} kn${at(A.h)}`);
    return { score, max: 25, H, V, agreement: A, ...band(RISK_BANDS, score), lowConfidence: why.length > 0, confidenceWhy: why };
  }

  function uncertainty(p, { ageH, moving, berthed, demo }) {
    const ageS = Math.min(berthed ? 2 : 5, step(ageH, AGE_H));
    const missing = [];
    if (/under way/i.test(p.navStatus || '') && !moving) missing.push('course/speed');
    if (moving && p.heading == null) missing.push('heading');
    if (!p.destination) missing.push('destination');
    if (!p.eta) missing.push('ETA');
    const factors = [
      { name: 'Fix age', value: `${ageH < 1 ? '< 1' : Math.round(ageH)} h${berthed ? ' (berthed: capped at 2)' : ''}`, s: ageS, w: U_WEIGHTS.age },
      { name: 'Data completeness', value: missing.length ? `missing ${missing.join(', ')}` : 'complete', s: Math.min(5, 1 + missing.length), w: U_WEIGHTS.completeness },
      { name: 'Data source', value: demo ? 'sample data' : 'live AIS', s: demo ? 5 : 1, w: U_WEIGHTS.source },
    ];
    const score = round1(factors.reduce((t, f) => t + f.s * f.w, 0));
    return { score, max: 5, factors, ...band(UNC_BANDS, score) };
  }

  const methodHtml = esc => {
    const li = a => a.map(x => `<li>${x}</li>`).join('');
    return `<p><b>Weather data</b>: three global models (${MODELS.map(m => m.label).join(', ')}) from Open-Meteo, combined as the median (consensus); waves, swell and currents from Open-Meteo's marine models. <b>Model agreement</b> is the largest gap between models on wind speed over the next ${HORIZON_H} h: under ${SPREAD_KN.fair} kn good, ${SPREAD_KN.fair}–${SPREAD_KN.poor} kn fair, ${SPREAD_KN.poor}+ kn poor.</p>
    <p><b>Risk = weather hazard × ship vulnerability</b>, each scored 1–5, giving 1–25 on a 5×5 risk matrix. Bands: ${RISK_BANDS.map(b => `${b[0]}+ ${b[1]}`).join(', ')}. Marked <b>low confidence</b> when position uncertainty is 3+ or model agreement is poor.</p>
    <p><b>Weather hazard</b>: the worst (maximum) of these sub-scores over the next ${HORIZON_H} h along the projected route. Each is 1 + the number of thresholds reached.</p>
    <ul>${li([
      `Wind: effective wind = max(sustained, ${GUST_FACTOR} × gust); thresholds ${WIND_KN.join(' / ')} kn; one step lower when berthed`,
      `Sea state: significant wave height scaled by length: ${SIZE_CLASSES.map(c => `${c.name} ${c.waves.join(' / ')} m`).join('; ')}. +1 when seas are steep (height ÷ wavelength ≥ 1/${Math.round(1 / STEEP)}, wavelength = 1.56 × period²). Not scored when berthed.`,
      `Visibility: below ${VIS_M.map(v => v >= 1000 ? (v / 1852).toFixed(v % 1852 ? 1 : 0) + ' nm' : v + ' m').join(' / ')}`,
      `Sailing conditions (under way only): share of hours with head wind (&lt; 45° off the bow, ≥ 15 kn) or calm (&lt; 6 kn); thresholds ${ADVERSE_SHARE.map(x => x * 100 + '%').join(' / ')}. Capped by propulsion: ${Object.values(PROPULSION).filter(p => p.cap > 0).map(p => `${esc(p.label.split(';')[0].toLowerCase())} max ${p.cap}`).join(', ')}; not scored for battery-electric and battery-hybrid ships.`,
    ])}</ul>
    <p><b>Ship vulnerability</b>: weighted mean of size (${V_WEIGHTS.size * 100}%), propulsion (${V_WEIGHTS.propulsion * 100}%) and cargo (${V_WEIGHTS.cargo * 100}%).</p>
    <ul>${li([
      `Size: ${SIZE_LOA.map(r => `${r.label} = ${r.s}`).join(', ')}`,
      `Propulsion: ${Object.values(PROPULSION).map(p => `${esc(p.label)} = ${p.s}`).join('; ')}`,
      `Cargo: ${Object.values(CARGO).map(c => `${esc(c.label)} = ${c.s}`).join('; ')}`,
    ])}</ul>
    <p><b>Position uncertainty</b> (1–5): weighted mean of fix age (${U_WEIGHTS.age * 100}%; thresholds ${AGE_H.join(' / ')} h, capped at 2 when berthed), data completeness (${U_WEIGHTS.completeness * 100}%; 1 + number missing among course/speed, heading, destination, ETA) and data source (${U_WEIGHTS.source * 100}%; live AIS = 1, sample = 5). Bands: ${UNC_BANDS.map(b => `${b[0]}+ ${b[1]}`).join(', ')}.</p>
    <p>Shown but not scored: a pressure fall of ${PRESSURE_DROP}+ hPa within 12 h (deepening low) and ocean currents. Cargo classes are each operator's typical trade, not manifests. Weather is forecast along a projection of the current course, not the voyage plan. A screening tool, not a substitute for weather routing or the master's judgement.</p>`;
  };

  return { risk, uncertainty, hazard, vulnerability, agreement, methodHtml, sizeClass, steepness, HORIZON_H, MODELS, PRESSURE_DROP, STEEP };
})();
