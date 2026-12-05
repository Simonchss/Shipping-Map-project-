// MARGos: AIS positions (data/positions.json, from GitHub Actions)
// + route weather (data/weather.json, three-model consensus; browser fallback)
// + map weather layers from Open-Meteo + risk / uncertainty scores (scoring.js).
{
const WC = globalThis.WeatherCore, SC = globalThis.Scoring, VC = globalThis.VoyageCore, BY = globalThis.Bayes;
// data files: ask the server whether they changed (ETag) instead of downloading them again every time
const FRESH = { cache: 'no-cache' };
const POS_REFRESH_MS = 2 * 60e3, WX_REFRESH_MS = 30 * 60e3, WX_FILE_MAX_AGE_H = 8;

const WIND = [[0, '#cfe8f3'], [8, '#9fd3e6'], [12, '#7cc8a4'], [18, '#c6dd6a'], [24, '#f2c84b'], [30, '#f09a3e'], [38, '#e0572e'], [46, '#a8326e']];
const WAVE = [[0, '#e8f4f8'], [1, '#bfe0ec'], [2, '#8cc5dc'], [3, '#5ea6cb'], [4, '#4a7fbf'], [6, '#5b54a8'], [8, '#6b2f8c']];
const WIND_TECH = new Set(['sail', 'wing', 'rotor']);
const TECH = { sail: 'Sails', wing: 'Wing sails', rotor: 'Rotor sails', electric: 'Battery-electric', hybrid: 'Battery-hybrid' };
const stepColor = (scale, v) => { let c = scale[0][1]; for (const [t, col] of scale) if (v >= t) c = col; return c; };

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const $ = id => document.getElementById(id);
const fmt = (v, d = 0) => (v == null || Number.isNaN(v) ? '–' : Number(v).toFixed(d));
const compass = d => d == null ? '' : ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'][Math.round(d / 22.5) % 16];
const when = ts => new Date(ts * 1000).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' });
const visTxt = v => v == null ? '–' : v >= 10000 ? '10+ km' : v >= 1000 ? `${fmt(v / 1000, 1)} km` : `${fmt(v)} m`;
const store = { get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } }, set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} } };
function ago(ms) {
  const m = Math.round(ms / 60e3);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} d ago`;
}
// Arrow pointing where wind/current goes. `toward` = direction of travel (currents); otherwise meteorological FROM.
const arrowSvg = (deg, color, size = 14, toward = false) =>
  `<svg class="arr" viewBox="0 0 20 20" width="${size}" height="${size}" style="transform:rotate(${toward ? deg : (deg + 180) % 360}deg)"><path d="M10 1 L15 11 L11 9.5 L11 19 L9 19 L9 9.5 L5 11 Z" fill="${color}" stroke="#0b2a36" stroke-width=".8"/></svg>`;
function pointOfSail(a) {
  if (a == null) return '';
  const x = Math.abs(a), side = a < 0 ? 'port' : 'stbd';
  if (x < 40) return 'head to wind';
  if (x < 70) return `close-hauled, ${side}`;
  if (x < 100) return `beam reach, ${side}`;
  if (x < 150) return `broad reach, ${side}`;
  return 'running';
}
const goodSailing = (kn, a) => kn != null && a != null && kn >= 12 && kn <= 30 && Math.abs(a) >= 60 && Math.abs(a) <= 150;

// ---------- state ----------
const S = {
  fleet: [], pos: {}, demo: false, updatedAt: null, timeShift: 0,
  wx: {}, wxMeta: null, unc: {}, risk: {}, voy: {}, selected: null, hour: 0, grid: null,
  ports: {}, ops: {}, voyages: [],
  f: { q: '', risk: 'all', tech: 'all', status: 'all', op: 'all', sort: store.get('wfl.sort', 'risk') },
  layers: Object.assign({ wind: false, waves: false, currents: false, tracks: true, unc: true, dest: true }, store.get('wfl.layers2', {})),
};
const fixed = () => S.fleet.filter(f => S.pos[f.mmsi]?.lat != null);
const headingOf = p => p.heading ?? p.cog;
const fixTime = p => Date.parse(p.time) + S.timeShift;

const opOf = f => S.ops[f.operatorId] || { name: f.operatorId || 'Unknown operator' };
const dateTxt = ms => ms == null ? '–' : new Date(ms).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const durTxt = ms => { const h = Math.abs(ms) / 36e5; return h < 36 ? `${Math.round(h)} h` : `${(h / 24).toFixed(h < 240 ? 1 : 0)} d`; };

// Voyage first (destination from the operator schedule or AIS), then the estimate that may follow it.
function scoreUncertainty(f, p) {
  const ageH = Math.max(0, (Date.now() - fixTime(p)) / 36e5);
  const v = VC.voyage(f, p, { ports: S.ports, voyages: S.voyages });
  const destPt = v.to && !v.arrived ? [v.to.lat, v.to.lon] : null;
  const e = WC.estimate(p, ageH, destPt);
  const pos = BY.position(f, p, { ageH, moving: e.moving, toDest: e.toDest, dist: VC.distanceNm });
  if (v.to) { // distance and a likely arrival window from where the ship is estimated to be now
    v.distNm = VC.distanceNm(e.est, [v.to.lat, v.to.lon]);
    v.etaWin = e.moving ? BY.eta(v.distNm, pos.speed) : null;
    v.calcEtaMs = v.etaWin?.mid ?? null;
    v.arrivedEst = !v.arrived && (e.arrived || v.distNm < 5) && ageH > 3; // reached only by dead reckoning
    v.arrived = v.arrived || e.arrived || v.distNm < 5;
  }
  S.voy[f.mmsi] = v;
  return { ...pos, ageH, est: e.est, moving: e.moving, berthed: !e.moving, toDest: e.toDest };
}

// ---------- map: 3D satellite globe (MapLibre GL + Esri World Imagery) ----------
const SEL = '#7fd4ff';
const ESRI = 'https://server.arcgisonline.com/ArcGIS/rest/services';
const map = new maplibregl.Map({
  container: 'map', center: [-5, 42], zoom: matchMedia('(max-width: 760px)').matches ? 1.1 : 1.9, minZoom: 0.6, maxZoom: 14, attributionControl: false,
  style: {
    version: 8, projection: { type: 'globe' },
    sky: { 'sky-color': '#05080b', 'horizon-color': '#24465f', 'fog-color': '#05080b', 'sky-horizon-blend': 0.6,
      'atmosphere-blend': ['interpolate', ['linear'], ['zoom'], 0, 1, 5, 1, 7, 0] },
    sources: {
      sat: { type: 'raster', tileSize: 256, maxzoom: 17, tiles: [`${ESRI}/World_Imagery/MapServer/tile/{z}/{y}/{x}`] },
      ref: { type: 'raster', tileSize: 256, maxzoom: 13, tiles: [`${ESRI}/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}`] },
    },
    layers: [
      { id: 'bg', type: 'background', paint: { 'background-color': '#05080b' } },
      { id: 'sat', type: 'raster', source: 'sat', paint: { 'raster-brightness-max': 0.75, 'raster-saturation': -0.3, 'raster-contrast': 0.05 } },
      { id: 'ref', type: 'raster', source: 'ref', minzoom: 3, paint: { 'raster-opacity': 0.7 } },
    ],
  },
});
map.addControl(new maplibregl.AttributionControl({ compact: false, customAttribution: 'Imagery &copy; <a href="https://www.esri.com">Esri</a>, Maxar, Earthstar Geographics · Weather <a href="https://open-meteo.com/">Open-Meteo</a> · AIS <a href="https://openwaters.io/ais/">Open Waters AIS</a>, <a href="https://www.digitraffic.fi/en/">Fintraffic</a> (CC BY 4.0)' }), 'bottom-right');
map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'bottom-right');
map.addControl(new maplibregl.GlobeControl(), 'bottom-right');
// With many ships on screen, name labels only show from zoom 6 (the selected ship keeps its label; hover shows the card).
const syncLabels = () => map.getContainer().classList.toggle('lbl-off', map.getZoom() < 6 && (S.visibleCount ?? 0) > 25);
map.on('zoomend', () => syncLabels());

// GeoJSON helpers: [lat, lon] pairs in, [lon, lat] out; lines unwrapped across the antimeridian.
const ll = ([lat, lon]) => [lon, lat];
const fc = features => ({ type: 'FeatureCollection', features });
const feat = (type, coordinates, properties = {}) => ({ type: 'Feature', geometry: { type, coordinates }, properties });
const unwrap = pts => { let prev = null; return pts.map(([lat, lon]) => { let lo = lon; if (prev != null) { while (lo - prev > 180) lo -= 360; while (prev - lo > 180) lo += 360; } prev = lo; return [lo, lat]; }); };
function circle([lat, lon], nm, n = 48) {
  const r = nm / 3440.065, la = lat * Math.PI / 180, lo = lon * Math.PI / 180, out = [];
  for (let i = 0; i <= n; i++) {
    const b = 2 * Math.PI * i / n, la2 = Math.asin(Math.sin(la) * Math.cos(r) + Math.cos(la) * Math.sin(r) * Math.cos(b));
    out.push([(lo + Math.atan2(Math.sin(b) * Math.sin(r) * Math.cos(la), Math.cos(r) - Math.sin(la) * Math.sin(la2))) * 180 / Math.PI, la2 * 180 / Math.PI]);
  }
  return [out];
}
const GJ = {};
function put(k, features) { GJ[k] = features; const s = map.getSource(k); if (s) s.setData(fc(features)); }

// HTML markers (ships, ports, wind and current arrows) and their hover cards.
const MK = { ships: [], dest: [], wind: [], currents: [] };
const pop = (className, offset) => new maplibregl.Popup({ closeButton: false, closeOnClick: false, offset, maxWidth: '320px', className });
const tips = { card: pop('shipcard', 18), text: pop('tiptext', 12) };
const pin = new maplibregl.Popup({ closeButton: false, closeOnClick: false, offset: 20, maxWidth: '320px', className: 'shipcard pinned', anchor: 'bottom' });
const hideTips = () => { tips.card.remove(); tips.text.remove(); };
function clearMk(k) { for (const m of MK[k]) m.remove(); MK[k] = []; }
function addMk(k, [lat, lon], html, { z = 1, cls = '', onClick, tip, tipHtml } = {}) {
  const el = document.createElement('div');
  el.className = `mkw ${cls}`; el.innerHTML = html; el.style.zIndex = z;
  if (onClick) el.addEventListener('click', e => { e.stopPropagation(); hideTips(); onClick(); });
  if (tip) {
    el.addEventListener('mouseenter', () => tips[tip].setLngLat([lon, lat]).setHTML(typeof tipHtml === 'function' ? tipHtml() : tipHtml).addTo(map));
    el.addEventListener('mouseleave', () => tips[tip].remove());
  }
  MK[k].push(new maplibregl.Marker({ element: el }).setLngLat([lon, lat]).addTo(map));
}

map.on('load', () => {
  for (const k of ['waves', 'dest', 'tracks', 'unc', 'route', 'cursor']) map.addSource(k, { type: 'geojson', data: fc(GJ[k] || []) });
  // wave height as soft, blurred patches (one per grid cell) rather than hard-edged squares
  map.addLayer({ id: 'waves', type: 'circle', source: 'waves', paint: { 'circle-color': ['get', 'c'], 'circle-radius': ['get', 'r'], 'circle-blur': 1, 'circle-opacity': 0.55, 'circle-pitch-alignment': 'map' } });
  map.addLayer({ id: 'unc-fill', type: 'fill', source: 'unc', filter: ['==', ['geometry-type'], 'Polygon'], paint: { 'fill-color': ['get', 'c'], 'fill-opacity': 0.1 } });
  map.addLayer({ id: 'unc-line', type: 'line', source: 'unc', filter: ['!=', ['geometry-type'], 'Point'], paint: { 'line-color': ['get', 'c'], 'line-width': 1.2, 'line-dasharray': [3, 4] } });
  map.addLayer({ id: 'unc-pt', type: 'circle', source: 'unc', filter: ['==', ['geometry-type'], 'Point'], paint: { 'circle-radius': 4, 'circle-color': '#fff', 'circle-stroke-color': ['get', 'c'], 'circle-stroke-width': 1.5 } });
  map.addLayer({ id: 'tracks', type: 'line', source: 'tracks', paint: { 'line-color': ['get', 'c'], 'line-width': 1.5 } });
  map.addLayer({ id: 'dest', type: 'line', source: 'dest', layout: { 'line-cap': 'round' }, paint: { 'line-color': ['get', 'c'], 'line-width': ['get', 'w'], 'line-opacity': ['get', 'o'], 'line-dasharray': [0.3, 4] } });
  map.addLayer({ id: 'route', type: 'line', source: 'route', filter: ['==', ['geometry-type'], 'LineString'], paint: { 'line-color': SEL, 'line-width': 2, 'line-dasharray': [2.5, 3] } });
  map.addLayer({ id: 'route-pt', type: 'circle', source: 'route', filter: ['==', ['geometry-type'], 'Point'], paint: { 'circle-radius': 5, 'circle-color': ['get', 'c'], 'circle-stroke-color': '#05080b', 'circle-stroke-width': 1 } });
  map.addLayer({ id: 'cursor', type: 'circle', source: 'cursor', paint: { 'circle-radius': 8, 'circle-color': '#fff', 'circle-stroke-color': SEL, 'circle-stroke-width': 3 } });
  map.on('mouseenter', 'unc-pt', e => { map.getCanvas().style.cursor = 'help'; tips.text.setLngLat(e.lngLat).setText(e.features[0].properties.tip).addTo(map); });
  map.on('mouseleave', 'unc-pt', () => { map.getCanvas().style.cursor = ''; tips.text.remove(); });
  map.on('mouseenter', 'route-pt', () => { map.getCanvas().style.cursor = 'pointer'; });
  map.on('mouseleave', 'route-pt', () => { map.getCanvas().style.cursor = ''; });
  map.on('click', 'route-pt', e => new maplibregl.Popup({ offset: 10, className: 'tiptext', maxWidth: '260px' }).setLngLat(e.features[0].geometry.coordinates).setHTML(e.features[0].properties.html).addTo(map));
});
// keep the globe centred in the open space beside the panel (above the sheet on phones)
function padMap() {
  const phone = matchMedia('(max-width: 760px)').matches;
  map.setPadding(phone ? { top: 60, bottom: Math.round(innerHeight * 0.3), left: 0, right: 0 } : { top: 40, bottom: 0, right: 0, left: S.sideOpen === false ? 0 : $('side').offsetWidth + 24 });
}
addEventListener('resize', padMap);

// slim stepped colour bars with the bin edges underneath
const scaleBar = (steps, plus) => {
  const n = steps.length, stops = steps.map(([, c], i) => `${c} ${(i / n * 100).toFixed(2)}% ${((i + 1) / n * 100).toFixed(2)}%`).join(',');
  return `<b style="background:linear-gradient(90deg,${stops})"></b><span>${steps.map(([t], i) => `<i>${t}${i === n - 1 ? plus : ''}</i>`).join('')}</span>`;
};
$('wind-scale').innerHTML = scaleBar(WIND, '+');
$('wave-scale').innerHTML = scaleBar(WAVE, '+');
$('method').innerHTML = BY.methodHtml(null);
// Forecast checks from scripts/score.mjs: their calibration factors re-size every uncertainty.
async function loadScores() {
  try { const r = await fetch('data/scores.json', FRESH); if (r.ok) { S.scores = await r.json(); BY.setCalibration(S.scores.calib); } } catch {}
  $('method').innerHTML = BY.methodHtml(S.scores);
  if (S.tab === 'weather') renderWeatherTab();
}

// ---------- data ----------
async function loadFleet() {
  // cache-bust per 5 minutes so edits to these files show up without a hard refresh
  const v = Math.floor(Date.now() / 3e5);
  const get = async (u, d) => { try { const r = await fetch(`${u}?v=${v}`); return r.ok ? await r.json() : d; } catch { return d; } };
  const [fleet, ports, ops, voy] = await Promise.all([get('data/fleet.json', null), get('data/ports.json', {}), get('data/operators.json', {}), get('data/voyages.json', {})]);
  if (!fleet) throw new Error('fleet');
  S.fleet = fleet.ships; S.ports = ports.ports || {}; S.voyages = voy.voyages || [];
  S.ops = Object.fromEntries((ops.operators || []).map(o => [o.id, o])); S.opsAsOf = ops.asOf;
  $('op-select').innerHTML = `<option value="all">All operators</option>` + Object.values(S.ops)
    .filter(o => S.fleet.some(f => f.operatorId === o.id))
    .map(o => `<option value="${esc(o.id)}">${esc(o.name)} (${esc(S.fleet.filter(f => f.operatorId === o.id).length)})</option>`).join('');
}
async function loadPositions() {
  const r = await fetch('data/positions.json', FRESH);
  if (!r.ok) throw new Error(`positions HTTP ${r.status}`);
  const j = await r.json();
  S.demo = !!j.demo;
  S.updatedAt = j.updatedAt ? Date.parse(j.updatedAt) : null;
  S.timeShift = S.demo && S.updatedAt ? Date.now() - S.updatedAt : 0; // static demo file: keep its relative ages
  S.pos = j.ships || {};
  for (const f of fixed()) S.unc[f.mmsi] = scoreUncertainty(f, S.pos[f.mmsi]);
}
// Shared forecast from the GitHub Action; computed here only if it is missing or stale.
async function loadWeather() {
  let data = null, source = 'shared';
  try {
    const r = await fetch('data/weather.json', FRESH);
    if (r.ok) {
      const j = await r.json();
      if (j.ships && Date.now() - Date.parse(j.generatedAt) < WX_FILE_MAX_AGE_H * 36e5) data = j;
    }
  } catch {}
  // Ships missing from the shared forecast, or that moved away from where it was computed, are fetched here.
  const stale = fixed().filter(f => { const r0 = data?.ships?.[f.mmsi]?.rows?.[0], e = S.unc[f.mmsi].est; return !r0 || Math.hypot(r0.lat - e[0], r0.lon - e[1]) >= 1.5; });
  const apply = (d, source) => { S.wx = d.ships || {}; S.wxMeta = { generatedAt: Date.parse(d.generatedAt), multiModel: d.multiModel, source }; scoreAll(); };
  if (!stale.length) { if (data) apply(data, source); return; }
  const items = stale.map(f => { const p = S.pos[f.mmsi], u = S.unc[f.mmsi], v = S.voy[f.mmsi]; return { mmsi: f.mmsi, start: u.est, moving: u.moving, cog: p.cog, sog: p.sog, dest: u.toDest && v?.to ? [v.to.lat, v.to.lon] : null }; });
  const extra = WC.shipWeather(items).then(part => {
    if (data) apply({ ...data, ships: { ...data.ships, ...part.ships } }, 'shared+browser'); else apply(part, 'browser');
  }).catch(e => console.warn('Weather failed', e));
  // show the shared forecast at once; ships fetched here (slow when Open-Meteo is busy) are added when they arrive
  if (data) { apply(data, source); extra.then(() => { renderAll(); renderWeatherTab(); }); return; }
  await extra;
}
function scoreAll() {
  for (const f of fixed()) {
    const d = S.wx[f.mmsi], u = S.unc[f.mmsi];
    S.risk[f.mmsi] = d?.rows?.length ? BY.weather(f, d.rows, { berthed: !d.moving }) : null;
  }
}

// ---------- header status ----------
function renderStatus() {
  const el = $('status');
  if (!S.updatedAt) { el.textContent = 'No position data yet'; return; }
  const age = Date.now() - S.updatedAt - S.timeShift;
  el.innerHTML = `<span class="dot${age > 40 * 60e3 ? ' old' : ''}"></span>${esc(fixed().length)}/${esc(S.fleet.length)} ships · AIS ${esc(ago(age))}`;
  $('demo').hidden = !S.demo;
}

// ---------- filters ----------
const statusOf = f => { const u = S.unc[f.mmsi]; return !u ? 'nofix' : u.moving ? 'underway' : 'port'; };
function visibleShips() {
  const fold = t => String(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const q = fold(S.f.q.trim());
  const list = S.fleet.filter(f =>
    (!q || fold(`${f.name} ${opOf(f).name} ${f.rig} ${S.voy[f.mmsi]?.to?.name || ''} ${S.voy[f.mmsi]?.to?.code || ''}`).includes(q)) &&
    (S.f.op === 'all' || f.operatorId === S.f.op) &&
    (S.f.risk === 'all' || S.risk[f.mmsi]?.label === S.f.risk) &&
    (S.f.tech === 'all' || f.tech === S.f.tech) &&
    (S.f.status === 'all' || statusOf(f) === S.f.status) &&
    (!S.folOnly || isFol(f)));
  const key = {
    risk: f => -(S.risk[f.mmsi]?.score ?? -1),
    wind: f => -(S.wx[f.mmsi]?.rows?.[0]?.kn ?? -1),
    fix: f => (S.pos[f.mmsi]?.time ? -Date.parse(S.pos[f.mmsi].time) : Infinity),
    name: f => f.name.toLowerCase(),
    arrival: f => { const v = S.voy[f.mmsi]; return v?.arrived ? Infinity : (v?.calcEtaMs ?? v?.etaMs ?? Infinity); },
    operator: f => `${opOf(f).name} ${f.name}`.toLowerCase(),
  }[S.f.sort];
  return list.sort((a, b) => { const fa = isFol(a), fb = isFol(b); if (fa !== fb) return fa ? -1 : 1; const x = key(a), y = key(b); return x < y ? -1 : x > y ? 1 : 0; });
}
function renderChips() {
  const count = pred => S.fleet.filter(pred).length;
  const riskOpts = [['all', 'All risk'], ...['Severe', 'High', 'Moderate', 'Low'].map(l => [l, l])];
  $('risk-chips').innerHTML = riskOpts.map(([v, l]) => {
    const n = v === 'all' ? S.fleet.length : count(f => S.risk[f.mmsi]?.label === v);
    const col = { Severe: '#a8326e', High: '#e0572e', Moderate: '#c98a1b', Low: '#2a9d6f' }[v];
    return `<button type="button" class="chip" data-k="risk" data-v="${esc(v)}" aria-pressed="${S.f.risk === v}" ${n || v === 'all' ? '' : 'disabled'}>${col ? `<i style="background:${col}"></i>` : ''}${esc(l)}<span>${esc(n)}</span></button>`;
  }).join('');
  $('tech-chips').innerHTML = [['all', 'All types'], ...Object.entries(TECH)].map(([v, l]) =>
    `<button type="button" class="chip" data-k="tech" data-v="${esc(v)}" aria-pressed="${S.f.tech === v}">${esc(l)}<span>${esc(v === 'all' ? S.fleet.length : count(f => f.tech === v))}</span></button>`).join('');
  for (const b of $('status-seg').querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.v === S.f.status));
  $('sort').value = S.f.sort;
}
document.querySelector('.filters').addEventListener('click', e => {
  const b = e.target.closest('button[data-v]'); if (!b) return;
  const k = b.dataset.k || 'status';
  S.f[k] = S.f[k] === b.dataset.v && k !== 'status' ? 'all' : b.dataset.v;
  renderList();
});
$('q').addEventListener('input', e => { S.f.q = e.target.value; renderList(); });
$('sort').addEventListener('change', e => { S.f.sort = e.target.value; store.set('wfl.sort', S.f.sort); renderList(); });


// ---------- follow: chosen ships, types or operators; what changed since you last looked ----------
const FOL = Object.assign({ ships: [], tech: [], ops: [] }, store.get('wfl.follow', {}));
S.folOnly = store.get('wfl.folOnly', false); S.notify = store.get('wfl.notify', false); S.track = null;
const BRIEF_EVERY_MS = 6 * 36e5; // starred ships get a brief update in the feed every 6 h
const RANK = { Low: 0, Moderate: 1, High: 2, Severe: 3 };
const isFol = f => FOL.ships.includes(f.mmsi) || FOL.tech.includes(f.tech) || FOL.ops.includes(f.operatorId);
const folShips = () => S.fleet.filter(isFol);
const folAny = () => FOL.ships.length + FOL.tech.length + FOL.ops.length > 0;
function toggleFol(kind, v) {
  const a = FOL[kind], i = a.indexOf(v);
  if (i >= 0) a.splice(i, 1); else a.push(v);
  store.set('wfl.follow', FOL);
  if (!folAny() && S.folOnly) { S.folOnly = false; store.set('wfl.folOnly', false); }
  checkFollow(true); renderList(); renderDetail();
}
const starBtn = (f, cls = 'star') => `<button type="button" class="${cls}" data-star="${esc(f.mmsi)}" aria-pressed="${isFol(f)}" title="${isFol(f) ? 'Following (click to stop)' : 'Follow this ship'}" aria-label="${isFol(f) ? 'Stop following' : 'Follow'} ${esc(f.name)}">${isFol(f) ? '★' : '☆'}</button>`;
// one comparable snapshot per followed ship; differences between refreshes become events
function snapOf(f) {
  const p = S.pos[f.mmsi], v = S.voy[f.mmsi], rk = S.risk[f.mmsi];
  if (!p || p.lat == null) return null;
  return { s: statusOf(f), b: rk?.label ?? null, sc: rk?.score ?? null, to: v?.to?.code ?? null, at: v?.arrived ? v.to?.code ?? null : null, t: fixTime(p) };
}
function checkFollow(silent = false) {
  const seen = store.get('wfl.seen', {}), events = store.get('wfl.events', []), fresh = [], now = Date.now();
  const add = (f, txt, c) => fresh.push({ t: now, m: f.mmsi, n: f.name, txt, c });
  for (const f of folShips()) {
    const a = seen[f.mmsi], b = snapOf(f);
    if (!b) continue;
    if (a) {
      const portName = c => S.ports[c]?.name || c;
      if (a.s === 'port' && b.s === 'underway') add(f, 'left port, now under way', '#7cc8a4');
      if (a.s === 'underway' && b.s === 'port') add(f, b.at ? `arrived at ${portName(b.at)}` : 'stopped', '#9fd3e6');
      if (a.to && b.to && a.to !== b.to) add(f, `new destination: ${portName(b.to)}`, '#9fd3e6');
      if (b.b && a.b && RANK[b.b] > RANK[a.b] && RANK[b.b] >= 2) {
        const c = consequence(outlook(f));
        add(f, `rough weather now ${b.b.toLowerCase()} (${b.sc}%)${c ? `: ${c.head.toLowerCase()}` : ''}`, BY.BANDS[RANK[b.b]][2]);
      }
      if (b.b && a.b && RANK[a.b] >= 2 && RANK[b.b] <= 1) add(f, `weather easing (${b.sc}% rough)`, '#2a9d6f');
      if (b.t - a.t > 0 && now - a.t > 6 * 36e5 && now - b.t < 36e5) add(f, `AIS signal back after ${durTxt(b.t - a.t)}`, '#c6dd6a');
    }
    let bt = a?.bt ?? now;
    if (FOL.ships.includes(f.mmsi) && now - bt >= BRIEF_EVERY_MS && S.wx[f.mmsi]) { const br = brief(f); if (br) { add(f, br.text, '#7fd4ff'); bt = now; } }
    seen[f.mmsi] = { ...b, b: b.b ?? a?.b ?? null, sc: b.sc ?? a?.sc ?? null, bt };
  }
  store.set('wfl.seen', seen);
  if (!fresh.length) return;
  store.set('wfl.events', [...fresh, ...events].filter(e => now - e.t < 7 * 864e5).slice(0, 40));
  if (silent) return;
  toast(fresh);
  if (S.notify && 'Notification' in window && Notification.permission === 'granted')
    for (const e of fresh.slice(0, 3)) try { new Notification(`MARGos: ${e.n}`, { body: e.txt, tag: `margos-${e.m}` }); } catch {}
}
let toastTimer = null;
function toast(list) {
  const el = $('toast');
  el.innerHTML = list.slice(0, 3).map(e => `<button type="button" class="tst" data-m="${esc(e.m)}" style="--c:${e.c}"><b>${esc(e.n)}</b> ${esc(e.txt)}</button>`).join('') + (list.length > 3 ? `<span class="tmore">+${list.length - 3} more in Following</span>` : '');
  el.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.hidden = true; }, 9000);
}
$('toast').addEventListener('click', e => { const b = e.target.closest('[data-m]'); if (b?.dataset.m) { $('toast').hidden = true; if (S.selected !== Number(b.dataset.m)) select(Number(b.dataset.m)); } });
function renderFollow() {
  const el = $('folfeed'), n = folShips().length;
  $('folbtn').setAttribute('aria-pressed', String(S.folOnly));
  $('folbtn').querySelector('b').textContent = n || '';
  if (!folAny()) { el.hidden = true; return; }
  el.hidden = false;
  const ev = store.get('wfl.events', []).slice(0, 6);
  const pill = (kind, v, label) => `<button type="button" class="fpill" data-unfol="${esc(kind)}" data-v="${esc(v)}" aria-label="Stop following ${esc(label)}">★ ${esc(label)}<span aria-hidden="true">×</span></button>`;
  const pills = [...FOL.tech.map(t => pill('tech', t, `all ${TECH[t] || t}`)), ...FOL.ops.map(o => pill('ops', o, opOf({ operatorId: o }).name)),
    ...FOL.ships.map(m => { const f = S.fleet.find(x => x.mmsi === m); return f ? pill('ships', m, f.name) : ''; })].join('');
  const canNotify = 'Notification' in window;
  const order = folShips().filter(f => S.pos[f.mmsi]?.lat != null)
    .sort((x, y) => (FOL.ships.includes(y.mmsi) - FOL.ships.includes(x.mmsi)) || (!!S.unc[y.mmsi]?.moving - !!S.unc[x.mmsi]?.moving) || ((S.risk[y.mmsi]?.score ?? 0) - (S.risk[x.mmsi]?.score ?? 0)));
  const shown = S.briefAll ? order : order.slice(0, 5), briefs = shown.map(f => [f, brief(f)]).filter(x => x[1]);
  el.innerHTML = `<div class="fh"><b>Following</b><span class="mute">${esc(n)} ship${n === 1 ? '' : 's'}</span>
      ${canNotify ? `<button type="button" class="mini" id="fol-notify" aria-pressed="${S.notify && Notification.permission === 'granted'}" title="Browser alerts while this page is open">${S.notify && Notification.permission === 'granted' ? 'Alerts on' : 'Alerts off'}</button>` : ''}</div>
    <div class="fpills">${pills}</div>
    ${briefs.length ? `<ul class="fbrief">${briefs.map(([f, b]) => briefHtml(f, b)).join('')}</ul>${order.length > 5 ? `<button type="button" class="mini ghost" id="fol-more">${S.briefAll ? 'Show fewer' : `Show all ${order.length}`}</button>` : ''}` : ''}
    ${ev.length ? '<b class="fsub">Changes</b>' : ''}
    ${ev.length ? `<ul class="fev">${ev.map(e => `<li><button type="button" data-m="${esc(e.m)}"><i style="background:${e.c}"></i><b>${esc(e.n)}</b> ${esc(e.txt)}<span>${esc(ago(Date.now() - e.t))}</span></button></li>`).join('')}</ul>
      <button type="button" class="mini ghost" id="fol-clear">Clear changes</button>`
    : '<p class="fnote">Departures, arrivals, new destinations and rough-weather changes for these ships will show up here.</p>'}`;
}
$('folbtn').addEventListener('click', () => {
  if (!folAny()) { toast([{ m: '', n: 'Nothing followed yet.', txt: 'Tap ☆ on a ship, or follow a ship type or operator from a ship’s details.', c: '#f2c84b' }]); return; }
  S.folOnly = !S.folOnly; store.set('wfl.folOnly', S.folOnly); renderList();
});
$('folfeed').addEventListener('click', async e => {
  const u = e.target.closest('[data-unfol]'); if (u) return toggleFol(u.dataset.unfol, u.dataset.unfol === 'ships' ? Number(u.dataset.v) : u.dataset.v);
  if (e.target.closest('#fol-more')) { S.briefAll = !S.briefAll; return renderFollow(); }
  if (e.target.closest('#fol-clear')) { store.set('wfl.events', []); return renderFollow(); }
  if (e.target.closest('#fol-notify')) {
    if (S.notify && Notification.permission === 'granted') S.notify = false;
    else S.notify = (await Notification.requestPermission()) === 'granted';
    store.set('wfl.notify', S.notify); return renderFollow();
  }
  const m = e.target.closest('[data-m]'); if (m && Number(m.dataset.m) !== S.selected) select(Number(m.dataset.m));
});
// short brief: distance sailed in the last 24 h, conditions now, and whether it keeps its ETA
function sailed24(f) {
  const p = S.pos[f.mmsi], t = p?.track || [], from = Date.now() - 24 * 36e5;
  const pts = t.filter(x => x[0] + S.timeShift >= from).map(x => [x[1], x[2]]);
  if (p?.lat != null) pts.push([p.lat, p.lon]);
  let nm = 0; for (let i = 1; i < pts.length; i++) nm += VC.distanceNm(pts[i - 1], pts[i]);
  const first = t.find(x => x[0] + S.timeShift >= from), hrs = first ? (fixTime(p) - first[0] - S.timeShift) / 36e5 : 0;
  return { nm, hrs };
}
function etaTxt(f, o) {
  const v = S.voy[f.mmsi];
  if (!v?.to) return null;
  if (v.arrived) return { t: `at ${v.to.name}`, c: '#9fd3e6' };
  if (!v.calcEtaMs || !v.etaWin) return { t: `→ ${v.to.name}, not moving`, c: '#8b989f' };
  const rough = o?.spell && o.spell.from.ts * 1000 < v.etaWin.late;
  const tail = rough ? ', rough weather en route' : '';
  if (!v.etaMs) return { t: `→ ${v.to.name}, arrives ~${winTxt(v.etaWin)}${tail}`, c: rough ? '#e0572e' : '#9fd3e6' };
  const eta = dateTxt(v.etaMs);
  if (v.etaMs < v.etaWin.early) return { t: `likely ~${durTxt(v.calcEtaMs - v.etaMs)} late for ETA ${eta}${tail}`, c: '#e0572e' };
  if (v.etaMs > v.etaWin.late) return { t: `likely ~${durTxt(v.etaMs - v.calcEtaMs)} early for ETA ${eta}`, c: '#7cc8a4' };
  return rough ? { t: `on track for ETA ${eta}, but rough weather may delay it`, c: '#c98a1b' } : { t: `on track for ETA ${eta}`, c: '#2a9d6f' };
}
function brief(f) {
  const p = S.pos[f.mmsi], u = S.unc[f.mmsi]; if (!p || p.lat == null || !u) return null;
  const o = outlook(f), n = S.wx[f.mmsi]?.rows?.[0], c = o && consequence(o), sv = sailed24(f), e = etaTxt(f, o);
  const move = sv.nm >= 2 ? `sailed ${fmt(sv.nm)} nm in ${sv.hrs >= 20 ? '24' : Math.max(1, Math.round(sv.hrs))} h${sv.hrs >= 1 ? ` (${fmt(sv.nm / Math.max(1, sv.hrs), 1)} kn avg)` : ''}` : (u.moving ? `under way at ${fmt(p.sog, 1)} kn (no track in the last 24 h)` : (p.navStatus || 'stationary').toLowerCase());
  const cond = n ? `${fmt(n.kn)} kn wind${n.wave != null ? `, ${fmt(n.wave, 1)} m sea` : ''}` : '';
  const out = c && c.head !== 'Fine next 3 days' ? c.head.toLowerCase() : 'fine next 3 days';
  return { move, cond, out, oc: c?.color || '#2a9d6f', eta: e, text: [move, cond && `${cond}, ${out}`, e?.t].filter(Boolean).join(' · ') };
}
const briefHtml = (f, b) => `<li><button type="button" data-m="${esc(f.mmsi)}"><b>${esc(f.name)}</b><span class="bl">${esc(b.move)}</span>${b.cond ? `<span class="bl"><i style="background:${b.oc}"></i>${esc(b.cond)}, ${esc(b.out)}</span>` : ''}${b.eta ? `<span class="bl"><i style="background:${b.eta.c}"></i>${esc(b.eta.t)}</span>` : ''}</button></li>`;
// keep the tracked ship in the middle of the map on every refresh, until the map is dragged
function followCam() {
  const p = S.track && S.pos[S.track]; if (!p) return;
  const u = S.unc[S.track];
  map.easeTo({ center: ll(u?.est || [p.lat, p.lon]), offset: [0, 110], duration: 1200 });
}
map.on('dragstart', () => { if (S.track) { S.track = null; renderDetail(); } });

// ---------- fleet list ----------
const nmTxt = r => fmt(r, r < 10 ? 1 : 0);
const dayTxt = ms => new Date(ms).toLocaleDateString([], { day: 'numeric', month: 'short' });
const winTxt = w => { const a = dayTxt(w.early), b = dayTxt(w.late); return a === b ? a : `${a} – ${b}`; };
const badge = (name, sc) => !sc ? '' : name === 'risk'
  ? `<span class="badge" style="--b:${sc.color}" title="${esc(sc.score)}% chance of rough weather in the next 3 days"><b>${esc(sc.score)}%</b>rough weather</span>`
  : `<span class="badge" style="--b:${sc.color}" title="Where the ship is now, 90% sure"><b>±${esc(nmTxt(sc.radiusNm))}</b>nm position</span>`;

// ---------- outlook: what the next 72 h of forecast mean for this ship ----------
const ROUGH_P = 0.3; // a forecast hour counts as rough from a 30 % chance (the "High" band)
function roleOf(f) {
  const r = `${f.rig || ''} ${f.type || ''}`.toLowerCase();
  if (WIND_TECH.has(f.tech)) return 'wind';
  if (/supply|offshore|psv|service operation|wind farm/.test(r)) return 'offshore';
  if (/tug/.test(r)) return 'tug';
  if (/ferry|passenger|car and|ro-?pax|truck/.test(r)) return 'ferry';
  return 'cargo';
}
function outlook(f) {
  const d = S.wx[f.mmsi];
  if (!d?.rows?.length) return null;
  const berthed = !d.moving;
  const hrs = d.rows.filter(r => r.h <= SC.HORIZON_H).map(r => ({ r, ...BY.hourRisk(f, r, { berthed }) }));
  let spell = null;
  const i0 = hrs.findIndex(x => x.p >= ROUGH_P);
  if (i0 >= 0) {
    let i1 = i0; while (i1 + 1 < hrs.length && hrs[i1 + 1].p >= ROUGH_P) i1++;
    const pk = hrs.slice(i0, i1 + 1).reduce((m, x) => (x.p > m.p ? x : m));
    spell = { from: hrs[i0].r, hours: Math.min(SC.HORIZON_H - hrs[i0].r.h, hrs[i1].r.h - hrs[i0].r.h + 6), toEnd: i1 === hrs.length - 1, pk };
  }
  const peak = hrs.reduce((m, x) => (x.p > m.p ? x : m));
  const good = d.moving && WIND_TECH.has(f.tech) ? hrs.filter(x => goodSailing(x.r.kn, x.r.a)).length * 6 : null;
  const fog = hrs.find(x => x.r.vis != null && x.r.vis < 1852 && d.moving);
  return { f, hrs, berthed, moving: d.moving, spell, peak, good, fog, role: roleOf(f) };
}
const atTxt = r => (r.h ? when(r.ts) : 'now');
// the plain-language consequence for this kind of ship
function impactTxt(o) {
  const { role, berthed, spell } = o, why = spell.pk.driver;
  if (role === 'offshore') return why === 'waves' ? 'offshore cargo and crane work likely on hold' : 'deck work and transfers likely limited';
  if (role === 'ferry') return 'crossings may be delayed or cancelled';
  if (role === 'tug') return 'towage and harbour work may be restricted';
  if (berthed) return 'departure may be held in port';
  if (role === 'wind') return 'sails likely reduced, slower progress';
  return 'expect speed loss; arrival may slip';
}
function consequence(o) {
  if (!o) return null;
  const { spell, peak, f } = o;
  if (spell) {
    const pk = spell.pk, lim = pk.driver === 'waves'
      ? `waves ${fmt(pk.wave, 1)} m, limit ${fmt(pk.waveLimit, 1)} m for a ${fmt(f.loa)} m ship`
      : `wind ${fmt(pk.wind)} kn, limit ${fmt(pk.windLimit)} kn${o.berthed ? ' at berth' : ''}`;
    return { color: pk.color, head: `Rough ${spell.from.h ? `from ${atTxt(spell.from)}` : 'now'}${spell.toEnd ? (spell.from.h ? ' onward' : ', all 3 days') : spell.hours > 6 ? `, ~${spell.hours} h` : ''}`, impact: impactTxt(o), why: lim };
  }
  if (peak.p >= 0.1) return { color: peak.color, head: `Watch ${atTxt(peak.r)}`, impact: `${Math.round(peak.p * 100)}% chance of rough ${peak.driver}`, why: peak.driver === 'waves' ? `waves up to ${fmt(peak.wave, 1)} m` : `wind up to ${fmt(peak.wind)} kn` };
  if (o.fog) return { color: '#7d8f96', head: `Fog ${atTxt(o.fog.r)}`, impact: 'reduced speed likely', why: `visibility ${visTxt(o.fog.r.vis)}` };
  if (o.good != null) return { color: '#2a9d6f', head: o.good >= 12 ? `Good sailing wind ~${o.good} h` : 'Fine, light winds', impact: o.good >= 12 ? 'of the next 72 h' : 'mostly on engine', why: '' };
  return { color: '#2a9d6f', head: 'Fine next 3 days', impact: '', why: '' };
}
// 6-hourly strip coloured by this ship's chance of rough weather; the forecast-hour cursor is outlined
function strip(o, ticks = false) {
  if (!o) return '';
  const cur = S.hour ? Math.round(S.hour / 6) : -1;
  return `<div class="olk">${o.hrs.map((x, i) => `<i class="${i === cur ? 'cur' : ''}" style="--c:${x.color};--a:${Math.round(35 + 65 * Math.min(1, x.p / 0.6))}%" title="${esc(atTxt(x.r))}: wind ${esc(fmt(x.wind))} kn${x.wave != null ? `, sea ${esc(fmt(x.wave, 1))} m` : ''} · ${esc(Math.max(1, Math.round(x.p * 100)))}% rough"></i>`).join('')}</div>${ticks ? '<div class="olt"><span>now</span><span>+24 h</span><span>+48 h</span><span>+72 h</span></div>' : ''}`;
}
function csqLine(o, full = false) {
  const c = consequence(o);
  if (!c) return '';
  return `<div class="csq" style="--c:${c.color}"><b>${esc(c.head)}</b>${c.impact ? ` · ${esc(c.impact)}` : ''}${full && c.why ? `<small>${esc(c.why)}</small>` : ''}</div>`;
}
function voyLine(v) {
  if (!v) return '';
  if (!v.to) return v.raw ? `<div class="voy" title="AIS destination not recognised">→ ${esc(v.raw)}</div>` : '';
  if (v.arrived) return `<div class="voy">${v.arrivedEst ? 'Probably at' : 'At'} ${esc(v.to.name)}${v.arrivedEst ? ' <i class="tag">estimate</i>' : ''}${v.next ? ` · next: → ${esc(S.ports[v.next.to]?.name || v.next.to)} ${esc(dateTxt(v.next.etdMs).split(',')[0])}` : ''}</div>`;
  const eta = v.etaWin ? winTxt(v.etaWin) : v.etaMs ? dayTxt(v.etaMs) : null;
  return `<div class="voy" title="${esc(v.source || '')}${v.raw ? `: ${esc(v.raw)}` : ''}">→ <b>${esc(v.to.name)}</b>${v.distNm != null ? ` · ${esc(fmt(v.distNm))} nm` : ''}${eta ? ` · ETA ${esc(eta)}` : ''}${v.how === 'schedule' ? ' <i class="tag">schedule</i>' : ''}</div>`;
}
function shipCard(f) {
  const p = S.pos[f.mmsi], sel = S.selected === f.mmsi;
  if (!p || p.lat == null) {
    return `<li class="ship nofix${sel ? ' sel' : ''}${isFol(f) ? ' fol' : ''}" tabindex="0" data-m="${esc(f.mmsi)}"><div class="hd">${starBtn(f)}<span class="nm">${esc(f.name)}</span><span class="tech t-${esc(f.tech)}">${esc(TECH[f.tech] || '')}</span></div><div class="op">${esc(opOf(f).name)} · no AIS fix yet</div></li>`;
  }
  const u = S.unc[f.mmsi], d = S.wx[f.mmsi], n = d?.rows?.[0];
  const moving = u.moving;
  return `<li class="ship${sel ? ' sel' : ''}${isFol(f) ? ' fol' : ''}" tabindex="0" data-m="${esc(f.mmsi)}">
    <div class="hd">${starBtn(f)}<span class="nm">${esc(f.name)}</span><span class="tech t-${esc(f.tech)}">${esc(TECH[f.tech] || '')}</span><span class="ago">${esc(ago(Date.now() - fixTime(p)))}</span></div>
    <div class="op">${esc(opOf(f).name)} · ${moving ? `${esc(fmt(p.sog, 1))} kn ${esc(compass(p.cog))}` : esc(p.navStatus || 'Stationary')}</div>
    ${voyLine(S.voy[f.mmsi])}
    <div class="scores">${badge('risk', S.risk[f.mmsi])}${badge('uncertainty', u)}</div>
    ${(o => (o ? `<div class="olw">${strip(o)}${csqLine(o)}</div>` : ''))(outlook(f))}
    ${n ? `<div class="wx">
      <span>${n.kn != null ? arrowSvg(n.dir, stepColor(WIND, n.kn)) : ''}${esc(fmt(n.kn))}<small>kn</small>${n.spread != null ? `<em>±${esc(fmt(n.spread / 2))}</em>` : ''}</span>
      <span><i>gust</i>${esc(fmt(n.gust))}</span>
      <span><i>sea</i>${esc(fmt(n.wave, 1))}<small>m</small> ${n.per ? `${esc(fmt(n.per))}<small>s</small>` : ''}</span>
      ${n.cur != null && n.cur >= 0.3 ? `<span><i>current</i>${esc(fmt(n.cur, 1))}<small>kn</small></span>` : ''}
      ${moving && n.a != null ? `<span><i>TWA</i>${esc(fmt(Math.abs(n.a)))}°</span>` : ''}
    </div>` : ''}
  </li>`;
}
function renderList() {
  renderChips(); renderFollow();
  const list = visibleShips();
  $('fleet').innerHTML = list.map(shipCard).join('');
  $('empty').hidden = list.length > 0;
  $('empty').textContent = S.folOnly ? 'No followed ships match these filters.' : 'No ships match these filters.';
  $('t-fleet-n').textContent = list.length === S.fleet.length ? S.fleet.length : `${list.length}/${S.fleet.length}`;
  renderFilterSummary();
  renderShips(list);
  if (S.tab === 'weather') renderWeatherTab(list);
  if (S.tab === 'ops') renderOpsTab();
  if (S.tab === 'ins') renderInsTab();
}

// ---------- map: ships, tracks, uncertainty ----------
function shipIcon(f, p) {
  const sel = S.selected === f.mmsi, stale = Date.now() - fixTime(p) > 12 * 36e5;
  const col = sel ? SEL : stale ? '#7d8a90' : '#f4f7f8';
  // ring: chance of rough weather over 72 h, or at the forecast hour while the time slider is moved
  const d = S.wx[f.mmsi], r = S.hour && d?.rows ? rowAt(d.rows, S.hour) : null;
  const ring = (r ? BY.hourRisk(f, r, { berthed: !d.moving }).color : S.risk[f.mmsi]?.color) || 'rgba(255,255,255,.55)';
  const h = headingOf(p);
  const body = h == null || !S.unc[f.mmsi]?.moving
    ? `<circle cx="14" cy="14" r="5.5" fill="${col}" stroke="#05080b" stroke-width="1.5"/>`
    : `<path d="M14 4.5 L19.5 21.5 L14 17.5 L8.5 21.5 Z" fill="${col}" stroke="#05080b" stroke-width="1.3" transform="rotate(${h} 14 14)"/>`;
  return `<div class="mk${sel ? ' sel' : ''}${isFol(f) ? ' fol' : ''}"><svg width="28" height="28" viewBox="0 0 28 28"><circle cx="14" cy="14" r="12" fill="rgba(5,8,11,.35)" stroke="${ring}" stroke-width="2.5"/>${body}</svg><span class="lbl">${isFol(f) ? '★ ' : ''}${esc(f.name)}</span></div>`;
}
// Quick card shown when the pointer rests on a ship; built when it opens, so it is always current.
function hoverCard(f, pinned = false) {
  const p = S.pos[f.mmsi], u = S.unc[f.mmsi], n = S.wx[f.mmsi]?.rows?.[0];
  if (!p || !u) return esc(f.name);
  const status = u.moving ? `${fmt(p.sog, 1)} kn ${compass(p.cog)}` : (p.navStatus || 'Stationary');
  const wx = n ? [
    n.kn != null ? `<span>${arrowSvg(n.dir, stepColor(WIND, n.kn), 12)}<b>${esc(fmt(n.kn))}</b> kn${n.gust != null ? `, gust ${esc(fmt(n.gust))}` : ''}</span>` : '',
    n.wave != null ? `<span>sea <b>${esc(fmt(n.wave, 1))}</b> m${n.per ? ` ${esc(fmt(n.per))} s` : ''}</span>` : '',
    u.moving && n.a != null && WIND_TECH.has(f.tech) ? `<span>TWA <b>${esc(fmt(Math.abs(n.a)))}°</b></span>` : '',
  ].join('') : '<span class="mute">weather loading…</span>';
  return `<div class="hc">
    <div class="hc-h">${pinned ? starBtn(f, 'star hc-star') : ''}<b>${esc(f.name)}</b><span class="tech t-${esc(f.tech)}">${esc(TECH[f.tech] || '')}</span>${pinned ? '<button type="button" class="hc-x" aria-label="Close quick view">×</button>' : ''}</div>
    <div class="hc-op">${esc(opOf(f).name)} · ${esc(status)}</div>
    ${voyLine(S.voy[f.mmsi])}
    <div class="scores">${badge('risk', S.risk[f.mmsi])}${badge('uncertainty', u)}</div>
    ${(o => (o ? `<div class="olw">${strip(o, true)}${csqLine(o, true)}</div>` : ''))(outlook(f))}
    <div class="hc-wx">${wx}</div>
    <div class="hc-ft">Last fix ${esc(ago(Date.now() - fixTime(p)))}${p.source ? ` · ${esc(p.source)}` : ''}${pinned ? '' : '<br><span>Click for details</span>'}</div>
  </div>`;
}
function renderShips(list = visibleShips()) {
  clearMk('ships'); clearMk('dest'); pin.remove();
  S.visibleCount = list.length; syncLabels();
  const dest = [], tracks = [], unc = [], portShips = {};
  for (const f of list) {
    const v = S.voy[f.mmsi], u = S.unc[f.mmsi];
    if (!S.layers.dest || !v?.to || !u) continue;
    (portShips[v.to.code] ||= []).push(`${f.name}${v.arrived ? ' (in port)' : v.distNm != null ? ` (${fmt(v.distNm)} nm)` : ''}`);
    if (v.arrived) continue;
    const a = u.est, b = [v.to.lat, v.to.lon], pts = [];
    for (let i = 0; i <= 32; i++) pts.push(VC.along(a, b, i / 32));
    const sel = S.selected === f.mmsi;
    dest.push(feat('LineString', unwrap(pts), { c: sel ? SEL : '#d7e6ec', w: sel ? 2 : 1.1, o: sel ? 0.95 : 0.45 }));
  }
  for (const [code, names] of Object.entries(portShips)) {
    const pt = S.ports[code]; if (!pt) continue;
    addMk('dest', [pt.lat, pt.lon], '<div class="port"></div>', { z: 3, tip: 'text', tipHtml: `<b>${esc(pt.name)}</b>, ${esc(pt.country)}<br>${names.map(esc).join('<br>')}` });
  }
  for (const f of list) {
    const p = S.pos[f.mmsi]; if (!p || p.lat == null) continue;
    const u = S.unc[f.mmsi], sel = S.selected === f.mmsi;
    if (S.layers.tracks && p.track?.length > 1) tracks.push(feat('LineString', unwrap(p.track.map(t => [t[1], t[2]])), { c: sel ? SEL : 'rgba(255,255,255,.5)' }));
    if (S.layers.unc && u.radiusNm > 2) {
      unc.push(feat('Polygon', circle(u.est, u.radiusNm), { c: u.color }));
      if (u.est[0] !== p.lat || u.est[1] !== p.lon) {
        unc.push(feat('LineString', unwrap([[p.lat, p.lon], u.est]), { c: u.color }));
        unc.push(feat('Point', ll(u.est), { c: u.color, tip: `${f.name}: estimated now (±${fmt(u.radiusNm)} nm)` }));
      }
    }
    // The selected ship keeps a pinned quick-view card; the others show it on hover.
    addMk('ships', [p.lat, p.lon], shipIcon(f, p), { z: sel ? 10 : isFol(f) ? 7 : 5, onClick: () => select(f.mmsi), tip: sel ? null : 'card', tipHtml: () => hoverCard(f) });
    if (sel) pin.setLngLat([p.lon, p.lat]).setHTML(hoverCard(f, true)).addTo(map);
  }
  put('dest', dest); put('tracks', tracks); put('unc', unc);
}

// ---------- detail panel ----------
const factorRows = (factors, weighted) => factors.map(x =>
  `<tr><td>${esc(x.name)}</td><td class="fv">${esc(x.value)}</td><td>${esc(x.s)}</td>${weighted ? `<td>${esc(Math.round(x.w * 100))}%</td>` : ''}</tr>`).join('');
function riskBlock(rk) {
  const pk = rk.peak, lim = `wind ${rk.windLimit}+ kn${rk.waveLimit ? ` or waves ${rk.waveLimit}+ m` : ''}`;
  return `<div class="sblock" style="--b:${rk.color}">
    <div class="shead"><span class="snum">${esc(rk.score)}<small>%</small></span><span><b>Chance of rough weather, next 3 days</b><br><span class="lc">Rough for this ship means ${esc(lim)}${pk.p >= 0.02 ? `. Most likely ${esc(pk.h ? when(pk.ts) : 'now')}, from ${esc(pk.driver)}.` : '.'}</span></span></div>
    <div class="meter"><span style="width:${esc(Math.max(2, rk.score))}%"></span></div></div>`;
}
function uncBlock(u) {
  return `<div class="sblock" style="--b:${u.color}">
    <div class="shead"><span class="snum">±${esc(nmTxt(u.radiusNm))}<small> nm</small></span><span><b>Where it is now, 90% sure</b><br><span class="lc">Last AIS signal ${esc(ago(u.ageH * 36e5))}${u.moving ? ` · learned speed ${esc(fmt(u.speed.mean, 1))} ± ${esc(fmt(u.speed.sd, 1))} kn` : ' · not moving'}</span></span></div></div>`;
}
function nowGrid(n, d) {
  const cell = (k, v, sub = '') => `<div><span>${esc(k)}</span><b>${v}</b>${sub ? `<small>${sub}</small>` : ''}</div>`;
  return `<div class="now">
    ${cell('Wind', `${n.kn != null ? arrowSvg(n.dir, stepColor(WIND, n.kn), 13) : ''} ${esc(fmt(n.kn))} kn`, `${esc(compass(n.dir))}${n.spread != null ? ` · models ±${esc(fmt(n.spread / 2))}` : ''}`)}
    ${cell('Gusts', `${esc(fmt(n.gust))} kn`)}
    ${cell('Sea', `${esc(fmt(n.wave, 1))} m`, `${n.per ? `${esc(fmt(n.per))} s` : ''}${n.wdir != null ? ` from ${esc(compass(n.wdir))}` : ''}`)}
    ${cell('Swell', `${esc(fmt(n.swh, 1))} m`, `${n.swp ? `${esc(fmt(n.swp))} s` : ''}${n.swd != null ? ` from ${esc(compass(n.swd))}` : ''}`)}
    ${cell('Wind waves', `${esc(fmt(n.wwh, 1))} m`)}
    ${cell('Current', `${esc(fmt(n.cur, 1))} kn`, n.curDir != null ? `setting ${esc(compass(n.curDir))}` : '')}
    ${cell('Visibility', esc(visTxt(n.vis)))}
    ${cell('Pressure', `${esc(fmt(n.pres))} hPa`, d.pressureDrop12h != null ? `${d.pressureDrop12h > 0 ? '−' : '+'}${esc(fmt(Math.abs(d.pressureDrop12h), 1))} in 12 h` : '')}
  </div>`;
}
function renderDetail() {
  const box = $('detail');
  put('route', []); put('cursor', []);
  const f = S.fleet.find(x => x.mmsi === S.selected), p = f && S.pos[f.mmsi];
  if (!f || !p || p.lat == null) { box.hidden = true; return; }
  box.hidden = false;
  const u = S.unc[f.mmsi], rk = S.risk[f.mmsi], d = S.wx[f.mmsi];
  const v = S.voy[f.mmsi], ol = outlook(f);
  const head = `<div class="dhead"><div><h2>${esc(f.name)}</h2><p class="sub"><button type="button" class="oplink" data-op="${esc(f.operatorId)}">${esc(opOf(f).name)}</button> · ${esc(f.rig)} · ${esc(f.loa)} m · MMSI ${esc(f.mmsi)}${p.source ? ` · AIS via ${esc(p.source)}` : ''}</p></div><button class="icon close" type="button" aria-label="Close details"><svg><use href="#i-close"/></svg></button></div>`
    + folRow(f)
    + (ol ? `<section class="olblock"><h3 class="ch3">Next 3 days for this ship</h3>${strip(ol, true)}${csqLine(ol, true)}</section>` : '')
    + insLines(f)
    + voyageBlock(f, p, v);
  const warn = d?.pressureDrop12h != null && d.pressureDrop12h >= SC.PRESSURE_DROP ? `<p class="warn">Pressure falling ${esc(fmt(d.pressureDrop12h, 1))} hPa in 12 h along the route: a deepening low.</p>` : '';
  if (!d?.rows) { box.innerHTML = head + `<div class="sgrid">${uncBlock(u)}</div><p class="sub">Forecast loading…</p>` + operatorBlock(f); return; }
  const { moving, rows } = d;
  if (moving) {
    const coords = unwrap(rows.map(r => [r.lat, r.lon]));
    S.routeLine = coords.map(([lo, la]) => [la, lo]);
    put('route', [feat('LineString', coords), ...rows.slice(1).map((r, i) => feat('Point', coords[i + 1], { c: stepColor(WIND, r.kn ?? 0),
      html: `<b>${esc(when(r.ts))}</b> (+${esc(r.h)} h)<br>Wind ${esc(fmt(r.kn))} kn ${esc(compass(r.dir))}, gust ${esc(fmt(r.gust))}<br>Sea ${esc(fmt(r.wave, 1))} m ${r.per ? esc(fmt(r.per)) + ' s' : ''}<br>${esc(pointOfSail(r.a))}` }))]);
  } else S.routeLine = null;
  drawCursor();
  box.innerHTML = head + warn + nowGrid(rows[0], d) +
    `<div class="sgrid">${rk ? riskBlock(rk) : ''}${uncBlock(u)}</div>
    <p class="sub">${moving ? (d.toDest && v?.to ? `Next ${esc(SC.HORIZON_H)} h toward ${esc(v.to.name)} at ${esc(fmt(p.sog, 1))} kn (straight great-circle line, not a planned route), from the estimated position` : `Next ${esc(SC.HORIZON_H)} h along course ${esc(fmt(p.cog))}° at ${esc(fmt(p.sog, 1))} kn, from the estimated position`) : `Next ${esc(SC.HORIZON_H)} h at the current position`}</p>
    <div class="scroll"><table class="fc"><thead><tr><th>Time</th><th>Wind</th><th>Gust</th><th>Sea</th><th>Vis.</th>${moving ? '<th>TWA</th>' : ''}</tr></thead><tbody>
    ${rows.map(r => `<tr class="${goodSailing(r.kn, r.a) ? 'good' : ''}"><td>${esc(when(r.ts))}</td>
      <td>${r.kn != null ? arrowSvg(r.dir, stepColor(WIND, r.kn), 12) : ''} ${esc(fmt(r.kn))}${r.spread != null && r.spread >= 6 ? `<em title="model spread">±${esc(fmt(r.spread / 2))}</em>` : ''}</td>
      <td>${esc(fmt(r.gust))}</td><td>${esc(fmt(r.wave, 1))} m${r.per ? ` <span class="mute">${esc(fmt(r.per))}s</span>` : ''}${SC.steepness(r.wave, r.per) >= SC.STEEP && r.wave >= 1.5 ? ' <em title="steep seas">steep</em>' : ''}</td>
      <td>${esc(visTxt(r.vis))}</td>
      ${moving ? `<td title="${esc(pointOfSail(r.a))}">${esc(fmt(r.a == null ? null : Math.abs(r.a)))}°${r.a == null ? '' : r.a < 0 ? ' P' : ' S'}</td>` : ''}</tr>`).join('')}
    </tbody></table></div>
    <p class="key">${moving ? 'Green rows: 12–30 kn true wind, 60–150° off the bow, a rough "good sailing" window. ' : ''}Wind in kn, ± is half the spread between ECMWF, GFS and ICON where it exceeds 6 kn.</p>` + operatorBlock(f);
}
function folRow(f) {
  const on = (k, v) => FOL[k].includes(v);
  const b = (k, v, label) => `<button type="button" class="fbtn" data-fk="${esc(k)}" data-fv="${esc(v)}" aria-pressed="${on(k, v)}">${on(k, v) ? '★' : '☆'} ${esc(label)}</button>`;
  return `<div class="folrow">${b('ships', f.mmsi, on('ships', f.mmsi) ? 'Following' : 'Follow')}${b('tech', f.tech, `All ${TECH[f.tech] || f.tech}`)}${b('ops', f.operatorId, `All ${opOf(f).name}`)}
    <button type="button" class="fbtn track" aria-pressed="${S.track === f.mmsi}" title="Keep this ship in the middle of the map on every update">${S.track === f.mmsi ? '◎ Keeping centred' : '◎ Keep centred'}</button></div>`;
}
function voyageBlock(f, p, v) {
  if (!v || (!v.to && !v.raw && !v.next)) return '';
  const row = (k, val) => val ? `<div><dt>${esc(k)}</dt><dd>${val}</dd></div>` : '';
  const reported = v.etaMs, calc = v.calcEtaMs;
  let diff = '';
  if (reported && calc && !v.arrived) {
    const dms = calc - reported;
    diff = Math.abs(dms) < 6 * 36e5 ? 'on time' : `${durTxt(dms)} ${dms > 0 ? 'later' : 'earlier'} than reported`;
  }
  const overdue = reported && !v.arrived && reported < Date.now() - 6 * 36e5 ? `<span class="late">reported ETA has passed</span>` : '';
  const srcTxt = v.how === 'schedule'
    ? `${esc(v.source)}${v.active?.url ? ` · <a href="${esc(v.active.url)}" target="_blank" rel="noopener">${esc(v.active.ref || 'voyage page')}</a>` : ''}`
    : v.raw ? `AIS destination “${esc(v.raw)}”${v.to ? ` (matched by ${v.how === 'code' ? 'port code' : 'name'})` : ' (not recognised; add it to ports.json)'}` : '';
  return `<section class="vblock">
    <div class="vroute">${v.from ? `<span>${esc(v.from.name)}</span><i>→</i>` : ''}${v.to ? `<b>${esc(v.to.name)}</b><small>${esc(v.to.country)}</small>` : '<b>Destination unknown</b>'}${v.arrived ? `<span class="tag">${v.arrivedEst ? 'probably arrived (estimate from last fix)' : 'in port'}</span>` : ''}</div>
    <dl>
      ${row('Source', srcTxt)}
      ${v.to && !v.arrived ? row('Distance to go', `${esc(fmt(v.distNm))} nm <span class="mute">straight line from the estimated position</span>`) : ''}
      ${row(v.etaSource === 'AIS' ? 'ETA reported (AIS)' : 'ETA (schedule)', reported ? `${esc(dateTxt(reported))} ${overdue}` : '')}
      ${v.to && !v.arrived ? row('Predicted arrival', calc ? `${esc(dateTxt(calc))} <span class="mute">likely ${esc(winTxt(v.etaWin))}${diff ? `, ${esc(diff)}` : ''}</span>` : '<span class="mute">ship not moving</span>') : ''}
      ${v.next ? row('Next scheduled', `${esc(S.ports[v.next.from]?.name || v.next.from)} → ${esc(S.ports[v.next.to]?.name || v.next.to)}, departs ${esc(dateTxt(v.next.etdMs).split(',')[0])}${v.next.url ? ` · <a href="${esc(v.next.url)}" target="_blank" rel="noopener">${esc(v.next.ref)}</a>` : ''}`) : ''}
    </dl></section>`;
}
function operatorBlock(f) {
  const o = S.ops[f.operatorId];
  if (!o) return '';
  const link = (u, t) => u ? `<a class="pill-link" href="${esc(u)}" target="_blank" rel="noopener">${esc(t)}</a>` : '';
  const mates = S.fleet.filter(x => x.operatorId === o.id);
  return `<section class="opblock" id="op-${esc(o.id)}">
    <h3>${esc(o.name)}</h3>
    <p class="sub">${esc(o.kind || '')}${o.country ? ` · ${esc(o.country)}` : ''}</p>
    ${o.note ? `<p class="opnote">${esc(o.note)}</p>` : ''}
    ${(o.services || []).map(sv => `<div class="svc"><b>${esc(sv.name)}</b>${sv.ports?.length ? `<span>${sv.ports.map(c => esc(S.ports[c]?.name || c)).join(' · ')}</span>` : ''}</div>`).join('')}
    <div class="links">${link(o.website, 'Website')}${link(o.tracker, 'Live fleet tracker')}${link(o.schedule, 'Schedule')}</div>
    <div class="mates"><span class="mute">Fleet on this map:</span> ${mates.map(m => `<button type="button" class="mate${m.mmsi === f.mmsi ? ' on' : ''}" data-m="${esc(m.mmsi)}">${esc(m.name)}</button>`).join('')}</div>
    ${o.sources?.length ? `<p class="key">Sources: ${o.sources.map((u, i) => `<a href="${esc(u)}" target="_blank" rel="noopener">[${i + 1}]</a>`).join(' ')} · checked ${esc(S.opsAsOf || '')}</p>` : ''}
  </section>`;
}
function drawCursor() {
  if (!S.routeLine || !S.hour) return put('cursor', []);
  const i = S.hour / 6, a = S.routeLine[Math.floor(i)], b = S.routeLine[Math.min(Math.ceil(i), S.routeLine.length - 1)], t = i % 1;
  if (!a || !b) return put('cursor', []);
  put('cursor', [feat('Point', [a[1] + (b[1] - a[1]) * t, a[0] + (b[0] - a[0]) * t])]);
}
function select(mmsi) {
  S.selected = S.selected === mmsi ? null : mmsi;
  if (S.track && S.track !== S.selected) S.track = null;
  const p = S.pos[mmsi];
  if (S.selected && p) {
    // Centre a little north of the ship so the ship and its pinned card above it both stay in view.
    const z = Math.max(map.getZoom(), 5);
    map.flyTo({ center: [p.lon, p.lat], zoom: z, offset: [0, 110], duration: 1400, essential: true });
    if (matchMedia('(max-width: 760px)').matches) setSheet('mid');
  }
  if (S.selected && S.tab !== 'fleet') showTab('fleet');
  renderList(); renderDetail();
  if (S.selected) $('detail').scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
}
$('map').addEventListener('click', e => {
  if (e.target.closest('.hc-x')) { e.stopPropagation(); select(S.selected); }
  const st = e.target.closest('[data-star]'); if (st) { e.stopPropagation(); toggleFol('ships', Number(st.dataset.star)); }
});
$('fleet').addEventListener('click', e => {
  const st = e.target.closest('[data-star]'); if (st) return toggleFol('ships', Number(st.dataset.star));
  const li = e.target.closest('.ship'); if (li) select(Number(li.dataset.m));
});
$('fleet').addEventListener('keydown', e => { if (e.target.closest('[data-star]')) return; if (e.key === 'Enter' || e.key === ' ') { const li = e.target.closest('.ship'); if (li) { e.preventDefault(); select(Number(li.dataset.m)); } } });
$('detail').addEventListener('click', e => {
  if (e.target.closest('.close')) return select(S.selected);
  if (e.target.closest('.track')) { S.track = S.track === S.selected ? null : S.selected; renderDetail(); return followCam(); }
  const fb = e.target.closest('[data-fk]'); if (fb) return toggleFol(fb.dataset.fk, fb.dataset.fk === 'ships' ? Number(fb.dataset.fv) : fb.dataset.fv);
  const m = e.target.closest('.mate'); if (m && Number(m.dataset.m) !== S.selected) return select(Number(m.dataset.m));
  const o = e.target.closest('.oplink'); if (o) document.getElementById(`op-${o.dataset.op}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
});
$('op-select').addEventListener('change', e => { S.f.op = e.target.value; renderList(); });

// ---------- map weather layers (visible area, single best-match model) ----------
let gridTimer = null, gridSeq = 0;
const GRIDS = new Map(), GRID_TTL_MS = 30 * 60e3;
const scheduleGrid = () => { clearTimeout(gridTimer); gridTimer = setTimeout(loadGrid, 700); };
async function loadGrid() {
  if (!S.layers.wind && !S.layers.waves && !S.layers.currents) { drawGrid(); return; }
  const b = map.getBounds(), el = map.getContainer(), size = { x: el.clientWidth, y: el.clientHeight };
  const s = Math.max(b.getSouth(), -78), n = Math.min(b.getNorth(), 78);
  let w = b.getWest(), e = b.getEast(); if (e - w > 360) { w = -180; e = 180; }
  const nx = Math.max(4, Math.min(11, Math.round(size.x / 80))), ny = Math.max(3, Math.min(8, Math.round(size.y / 80)));
  // round the view to a step that grows with its size, so small pans of the globe reuse the same grid
  const q = Math.max(1, Math.round((n - s) / 6));
  const key = [s, n, w, e].map(v => Math.round(v / q) * q).join() + `:${nx}x${ny}`;
  if (S.grid?.key === key) { drawGrid(); return; }
  // views seen in the last 30 min are reused: each grid costs Open-Meteo up to 88 location calls
  const hit = GRIDS.get(key);
  if (hit && Date.now() - hit.at < GRID_TTL_MS) { S.grid = hit; drawGrid(); return; }
  const dx = (e - w) / nx, dy = (n - s) / ny, pts = [];
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) pts.push([s + dy * (j + .5), w + dx * (i + .5)]);
  const seq = ++gridSeq;
  try {
    const [wx, sea] = await Promise.all([
      WC.om(WC.FC, pts, 'hourly=wind_speed_10m,wind_direction_10m&wind_speed_unit=kn&forecast_days=4'),
      WC.om(WC.MA, pts, 'hourly=wave_height,ocean_current_velocity,ocean_current_direction&forecast_days=4').catch(() => []),
    ]);
    if (seq !== gridSeq) return;
    S.grid = { key, pts, dx, dy, wx, sea, cellPx: Math.round(Math.max(size.x / nx, size.y / ny) * 0.85), at: Date.now() };
    GRIDS.delete(key); GRIDS.set(key, S.grid);
    while (GRIDS.size > 12) GRIDS.delete(GRIDS.keys().next().value);
    drawGrid();
  } catch (err) { console.warn('Grid failed', err); }
}
function drawGrid() {
  clearMk('wind'); clearMk('currents');
  const g = S.grid, waves = [];
  if (!g) return put('waves', waves);
  const t = Date.now() / 1000 + S.hour * 3600;
  g.pts.forEach(([lat, lon], k) => {
    const land = (g.wx[k]?.elevation ?? 0) > 0;
    if (S.layers.waves && !land) {
      const hgt = WC.sample(g.sea[k], 'wave_height', t).v;
      if (hgt != null) waves.push(feat('Point', [lon, lat], { c: stepColor(WAVE, hgt), r: g.cellPx }));
    }
    if (S.layers.currents && !land) {
      const c = WC.sample(g.sea[k], 'ocean_current_velocity', t).v, cd = WC.sample(g.sea[k], 'ocean_current_direction', t, 'dir').v;
      if (c != null && cd != null && c / 1.852 >= 0.2) {
        const sz = Math.round(12 + Math.min(c / 1.852, 3) * 6);
        addMk('currents', [lat - g.dy * 0.25, lon + g.dx * 0.25], arrowSvg(cd, '#3fd1c4', sz, true), { z: 2, cls: 'cur', tip: 'text', tipHtml: `Current ${fmt(c / 1.852, 1)} kn setting ${compass(cd)}` });
      }
    }
    if (S.layers.wind) {
      const kn = WC.sample(g.wx[k], 'wind_speed_10m', t).v, dir = WC.sample(g.wx[k], 'wind_direction_10m', t, 'dir').v;
      if (kn == null || dir == null) return;
      const sz = Math.round(16 + Math.min(kn, 40) * 0.45);
      addMk('wind', [lat, lon], arrowSvg(dir, stepColor(WIND, kn), sz), { z: 1, cls: 'wnd', tip: 'text', tipHtml: `${fmt(kn)} kn from ${compass(dir)}` });
    }
  });
  put('waves', waves);
}
map.on('moveend', scheduleGrid);

// ---------- layers menu, time scrubber, more menu ----------
for (const input of document.querySelectorAll('[data-layer]')) {
  input.checked = !!S.layers[input.dataset.layer];
  input.addEventListener('change', () => {
    S.layers[input.dataset.layer] = input.checked; store.set('wfl.layers2', S.layers);
    if (['tracks', 'unc', 'dest'].includes(input.dataset.layer)) renderShips(); else loadGrid(); // redraws from cache or fetches
  });
}
// close any open menu on outside click or Escape
document.addEventListener('click', e => { for (const m of document.querySelectorAll('details.menu[open]')) if (!m.contains(e.target)) m.open = false; });
document.addEventListener('keydown', e => { if (e.key === 'Escape') for (const m of document.querySelectorAll('details.menu[open]')) m.open = false; });

function setHour(h) {
  S.hour = h; $('hour').value = h;
  $('hour-out').textContent = h ? `${when(Date.now() / 1000 + h * 3600)} · +${h} h` : 'Now';
  drawGrid(); drawCursor(); renderShips(); if (S.selected) renderDetail();
  if (S.tab === 'weather') renderWeatherTab();
}
$('hour').max = SC.HORIZON_H;
$('hour').addEventListener('input', e => { stopPlay(); setHour(Number(e.target.value)); });
let playTimer = null;
function stopPlay() { clearInterval(playTimer); playTimer = null; $('play').innerHTML = '<svg><use href="#i-play"/></svg>'; $('play').setAttribute('aria-label', 'Play forecast'); }
$('play').addEventListener('click', () => {
  if (playTimer) return stopPlay();
  if (S.hour >= SC.HORIZON_H) setHour(0);
  $('play').innerHTML = '<svg><use href="#i-pause"/></svg>'; $('play').setAttribute('aria-label', 'Pause forecast');
  playTimer = setInterval(() => { if (S.hour >= SC.HORIZON_H) return stopPlay(); setHour(S.hour + 3); }, matchMedia('(prefers-reduced-motion: reduce)').matches ? 1500 : 700);
});
$('open-method').addEventListener('click', () => { $('more-menu').open = false; showTab('method', true); });
$('open-ops').addEventListener('click', () => { $('more-menu').open = false; showTab('ops', true); });

// ---------- CSV export ----------
$('csv').addEventListener('click', () => { $('more-menu').open = false; exportCsv(); });
$('csv2').addEventListener('click', () => exportCsv());
function exportCsv() {
  const head = ['name', 'operator', 'dest_code', 'dest_port', 'dest_source', 'dest_ais_text', 'dist_to_go_nm', 'eta_reported_utc', 'eta_at_current_speed_utc', 'tech', 'mmsi', 'fix_time_utc', 'fix_age_h', 'lat', 'lon', 'est_lat', 'est_lon', 'est_error_nm', 'sog_kn', 'cog_deg', 'nav_status', 'destination',
    'wind_kn', 'wind_model_spread_kn', 'wind_from_deg', 'gust_kn', 'wave_m', 'wave_period_s', 'swell_m', 'swell_period_s', 'current_kn', 'visibility_m', 'pressure_hpa', 'pressure_drop_12h_hpa',
    'max_wind_72h_kn', 'max_wave_72h_m', 'propulsion', 'cargo', 'loa_m', 'rough_weather_chance_pct', 'rough_weather_driver', 'rough_weather_level', 'eta_early_utc', 'eta_late_utc', 'position_radius90_nm', 'position_level', 'speed_est_kn', 'speed_sd_kn'];
  const q = v => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const r2 = v => (v == null ? null : Math.round(v * 100) / 100);
  const mx = (rows, k) => rows.reduce((m, r) => (r[k] != null && (m == null || r[k] > m) ? r[k] : m), null);
  const lines = [head.join(',')];
  for (const f of S.fleet) {
    const p = S.pos[f.mmsi] || {}, u = S.unc[f.mmsi], rk = S.risk[f.mmsi], d = S.wx[f.mmsi] || {}, rows = d.rows || [], n = rows[0] || {};
    const v = S.voy[f.mmsi] || {}, iso = ms => (ms ? new Date(ms).toISOString() : null);
    lines.push([f.name, opOf(f).name, v.to?.code, v.to?.name, v.source, v.raw, r2(v.distNm), iso(v.etaMs), iso(v.arrived ? null : v.calcEtaMs), f.tech, f.mmsi, p.time ? new Date(fixTime(p)).toISOString() : '', r2(u?.ageH), p.lat, p.lon, r2(u?.est[0]), r2(u?.est[1]), r2(u?.radiusNm),
      p.sog, p.cog, p.navStatus, p.destination, n.kn, n.spread, n.dir, n.gust, n.wave, n.per, n.swh, n.swp, n.cur, n.vis, n.pres, d.pressureDrop12h,
      mx(rows, 'kn'), mx(rows, 'wave'), f.propulsion, f.cargo, f.loa, rk?.score, rk?.peak.driver, rk?.label, iso(v.etaWin?.early), iso(v.etaWin?.late),
      r2(u?.radiusNm), u ? u.label : 'No data', r2(u?.speed.mean), r2(u?.speed.sd)].map(q).join(','));
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv' }));
  a.download = `wind-fleet-${new Date().toISOString().slice(0, 16).replace(':', '')}.csv`;
  document.body.appendChild(a); a.click(); a.remove();
}

// ---------- sidebar tabs ----------
const TABS = ['fleet', 'weather', 'ins', 'ops', 'method'];
S.tab = TABS.includes(store.get('wfl.tab', 'fleet')) ? store.get('wfl.tab', 'fleet') : 'fleet';
// ---------- collapsible panel (map only) ----------
function setSide(open, focus = false) {
  S.sideOpen = open; store.set('wfl.sideOpen', open);
  document.querySelector('.layout').classList.toggle('side-off', !open);
  document.body.classList.toggle('side-off', !open); // the status line moves with the panel
  $('side-show').hidden = open;
  $('side-hide').setAttribute('aria-expanded', String(open)); $('side-show').setAttribute('aria-expanded', String(open));
  document.documentElement.style.setProperty('--top-h', `${document.querySelector('.top').offsetHeight + ($('demo').hidden ? 0 : $('demo').offsetHeight)}px`);
  map.resize(); padMap();
  if (focus) (open ? $(`t-${S.tab}`) : $('side-show')).focus();
}
// phone: the panel is a bottom sheet with three heights
const SHEET = ['min', 'mid', 'max'];
function setSheet(s) { for (const k of SHEET) document.body.classList.toggle(`sheet-${k}`, k === s); S.sheet = s; }
$('sheet-handle').addEventListener('click', () => setSheet(SHEET[(SHEET.indexOf(S.sheet) + 1) % 3]));
setSheet('mid');
$('side-hide').addEventListener('click', () => setSide(false, true));
$('side-show').addEventListener('click', () => setSide(true, true));

function showTab(t, reveal = false) {
  if (reveal && !S.sideOpen) setSide(true);
  S.tab = t; store.set('wfl.tab', t);
  for (const k of TABS) {
    const b = $(`t-${k}`), on = k === t;
    b.setAttribute('aria-selected', String(on)); b.tabIndex = on ? 0 : -1;
    $(`p-${k}`).hidden = !on;
  }
  if (t === 'weather') renderWeatherTab(visibleShips());
  if (t === 'ops') renderOpsTab();
  if (t === 'ins') renderInsTab();
  $('side').scrollTop = 0;
  // on phones the sidebar sits under the map: bring it into view when opened from the header
  if (reveal && matchMedia('(max-width: 760px)').matches) $('side').scrollIntoView({ behavior: 'smooth', block: 'start' });
  syncHeights();
}
document.querySelector('.tabs').addEventListener('click', e => { const b = e.target.closest('[data-tab]'); if (b) showTab(b.dataset.tab); });
document.querySelector('.tabs').addEventListener('keydown', e => {
  const i = TABS.indexOf(S.tab), d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
  if (!d) return;
  e.preventDefault(); const t = TABS[(i + d + TABS.length) % TABS.length]; showTab(t); $(`t-${t}`).focus();
});

// ---------- collapsible filters ----------
const FILTER_LABEL = { risk: v => `${v} risk`, tech: v => TECH[v] || v, op: v => opOf({ operatorId: v }).name, status: v => ({ underway: 'Under way', port: 'In port' })[v] || v };
function setFiltersOpen(open) {
  S.filtersOpen = open; store.set('wfl.filtersOpen', open);
  $('fbody').hidden = !open; $('ftoggle').setAttribute('aria-expanded', String(open));
  $('filters').classList.toggle('collapsed', !open);
  renderFilterSummary(); syncHeights();
}
function renderFilterSummary() {
  const active = ['risk', 'tech', 'op', 'status'].filter(k => S.f[k] !== 'all');
  $('fcount').hidden = !active.length; $('fcount').textContent = active.length;
  const show = !S.filtersOpen && active.length > 0;
  $('fsum').hidden = !show;
  if (show) $('fsum').innerHTML = active.map(k => `<button type="button" class="fpill" data-clear="${esc(k)}" aria-label="Remove filter ${esc(FILTER_LABEL[k](S.f[k]))}">${esc(FILTER_LABEL[k](S.f[k]))}<span aria-hidden="true">×</span></button>`).join('')
    + `<button type="button" class="fpill reset" data-clear="all">Clear all</button>`;
}
$('ftoggle').addEventListener('click', () => setFiltersOpen(!S.filtersOpen));
$('fsum').addEventListener('click', e => {
  const b = e.target.closest('[data-clear]'); if (!b) return;
  for (const k of b.dataset.clear === 'all' ? ['risk', 'tech', 'op', 'status'] : [b.dataset.clear]) S.f[k] = 'all';
  $('op-select').value = S.f.op; renderList(); syncHeights();
});
setFiltersOpen(store.get('wfl.filtersOpen', !matchMedia('(max-width: 760px)').matches));

// ---------- weather tab: fleet conditions at the scrubber's forecast hour ----------
const effWind = r => (r?.kn == null ? null : Math.max(r.kn, 0.75 * (r.gust ?? 0)));
const rowAt = (rows, h) => rows?.reduce((b, r) => (b == null || Math.abs(r.h - h) < Math.abs(b.h - h) ? r : b), null);
// 72 h wind sparkline: area under the effective wind, dashed near-gale line, marker at the forecast hour
function spark(rows, hour, W = 96, H = 28) {
  const pts = rows.filter(r => r.h <= 72 && effWind(r) != null);
  if (pts.length < 2) return '<svg class="spk"></svg>';
  const top = Math.max(36, ...pts.map(effWind)) * 1.08, x = h => (h / 72) * W, y = v => H - (v / top) * H;
  const line = pts.map(r => `${x(r.h).toFixed(1)},${y(effWind(r)).toFixed(1)}`).join(' ');
  const id = `g${Math.random().toString(36).slice(2, 8)}`, c = stepColor(WIND, Math.max(...pts.map(effWind)));
  return `<svg class="spk" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" aria-hidden="true">
    <defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${c}" stop-opacity=".45"/><stop offset="1" stop-color="${c}" stop-opacity="0"/></linearGradient></defs>
    <polygon points="0,${H} ${line} ${x(pts.at(-1).h).toFixed(1)},${H}" fill="url(#${id})"/>
    <polyline points="${line}" fill="none" stroke="${c}" stroke-width="1.5" stroke-linejoin="round"/>
    <line x1="0" x2="${W}" y1="${y(28).toFixed(1)}" y2="${y(28).toFixed(1)}" stroke="rgba(255,255,255,.3)" stroke-dasharray="2 3"/>
    <line x1="${x(hour).toFixed(1)}" x2="${x(hour).toFixed(1)}" y1="0" y2="${H}" stroke="rgba(255,255,255,.55)"/>
  </svg>`;
}
function renderWeatherTab(list = visibleShips()) {
  const el = $('wx-cond'); if (!el || S.tab !== 'weather') return;
  const ships = list.filter(f => S.wx[f.mmsi]?.rows?.length);
  if (!ships.length) { el.innerHTML = `<div class="card"><p class="mute">${S.wxMeta ? 'No weather for the ships in view.' : 'Weather loading…'}</p></div>${forecastChecksCard()}`; return; }
  const h = S.hour;
  const peak = ships.map(f => {
    const rows = S.wx[f.mmsi].rows;
    const w = rows.reduce((m, r) => (effWind(r) != null && (!m || effWind(r) > effWind(m)) ? r : m), null);
    const wave = rows.reduce((m, r) => (r.wave != null && (!m || r.wave > m.wave) ? r : m), null);
    return { f, w, wave };
  }).filter(x => x.w).sort((a, b) => effWind(b.w) - effWind(a.w)).slice(0, 8);
  const dt = r => (r.h ? `+${r.h} h` : 'now');
  el.innerHTML = `
    <div class="card">
      <div class="wxhead"><h2 class="ch">Toughest weather</h2><span>${esc(ships.length)} ship${ships.length === 1 ? '' : 's'}${list.length < S.fleet.length ? ' in filter' : ''} · next 72 h</span></div>
      <ol class="tough">${peak.map(({ f, w, wave }) => `<li><button type="button" class="tship" data-m="${esc(f.mmsi)}">
        <span class="tn">${esc(f.name)}</span>
        <span class="tm">${(c => (c ? `<em style="color:${c.color}">${esc(c.head)}</em>${c.impact ? ` · ${esc(c.impact)}` : ''}` : ''))(consequence(outlook(f)))}</span>
        ${spark(S.wx[f.mmsi].rows, h)}
        <span class="tpk" style="color:${stepColor(WIND, effWind(w))}"><b>${esc(fmt(effWind(w)))}</b> kn<i>${esc(dt(w))}</i></span>
      </button></li>`).join('')}</ol>
    </div>
    ${forecastChecksCard()}`;
}

// how well past forecasts matched what happened (scripts/score.mjs → data/scores.json)
function forecastChecksCard() {
  const sc = S.scores, st = sc?.stats || {}, min = sc?.minChecks ?? 20;
  const B = BY.BUCKETS.map(([, b]) => b), ahead = b => b.replace('h', '').replace('-', '–') + ' h';
  const has = o => B.some(b => o?.[b]?.n);
  if (!has(st.wind) && !has(st.wave)) return `<div class="card"><div class="wxhead"><h2 class="ch">Forecast accuracy</h2></div><p class="fine0">Checking has started: each forecast is compared with the conditions the ship later met, and results appear here within a few hours.</p></div>`;
  const pct = v => (v == null ? '–' : `${Math.round(v * 100)}%`);
  const sgn = (v, d) => { if (v == null) return '–'; const r = Number(v.toFixed(d)); return `${r > 0 ? '+' : r < 0 ? '−' : '±'}${Math.abs(r).toFixed(d)}`; };
  const skill = x => (x?.skill?.n >= 5 && x.skill.sep > 0 ? 1 - Math.sqrt(x.skill.se / x.skill.sep) : null);
  const tuned = (x, k) => (!x?.n ? '' : x.n < min ? `<span class="mute">${esc(x.n)}/${esc(min)}</span>` : Math.abs(k - 1) < 0.05 ? '<span class="ok">ok</span>' : `×${esc(k.toFixed(1))}`);
  const cls = (v, good, bad) => (v == null ? '' : v >= good ? 'ok' : v <= bad ? 'bad' : '');
  const table = (o, cal, unit, d) => {
    const rows = B.filter(b => o?.[b]?.n);
    if (!rows.length) return '<p class="fine0">No checks yet.</p>';
    return `<table class="chk">
      <thead><tr><th>Ahead</th><th title="Root-mean-square error">Miss</th><th title="Mean of observed − forecast: + means the forecast ran low">Bias</th><th title="Share of observations inside the 80% band; target 80%">In 80%</th><th title="Error reduction compared with assuming conditions stay as they were">Skill</th><th title="Uncertainty factor learned from the checks">Tuned</th></tr></thead>
      <tbody>${rows.map(b => { const x = o[b], sk = skill(x); return `<tr>
        <td>${esc(ahead(b))}<small>${esc(x.n)}</small></td>
        <td>±${esc(Math.sqrt(x.se).toFixed(d))}<small>${unit}</small></td>
        <td>${esc(sgn(x.bias, d))}</td>
        <td class="${x.in80 == null ? '' : Math.abs(x.in80 - 0.8) <= 0.07 ? 'ok' : 'off'}">${esc(pct(x.in80))}</td>
        <td class="${cls(sk, 0.1, 0)}">${sk == null ? '–' : esc(`${sk >= 0 ? '+' : '−'}${Math.round(Math.abs(sk) * 100)}%`)}</td>
        <td>${tuned(x, cal?.[b] ?? 1)}</td></tr>`; }).join('')}</tbody></table>`;
  };
  // headline: wind about a day ahead when available, else the nearest lead time
  const hb = ['h12-24', 'h0-12', 'h24-48', 'h48-72'].find(b => st.wind?.[b]?.n), hw = st.wind?.[hb];
  // rough-weather warnings, pooled over lead times and wind + waves
  const ev = { ev: 0, tp: 0, fp: 0, n: 0, br: 0 };
  for (const o of [st.wind, st.wave]) for (const b of B) { const x = o?.[b]; if (!x?.n) continue; ev.n += x.n; ev.br += (x.brier ?? 0) * x.n; if (x.ev != null) { ev.ev += x.ev * x.n; ev.tp += x.tp * x.n; ev.fp += x.fp * x.n; } }
  const pod = ev.ev > 0.5 ? ev.tp / ev.ev : null, far = ev.tp + ev.fp > 0.5 ? ev.fp / (ev.tp + ev.fp) : null;
  // waves: one number, the typical miss pooled over all lead times
  const wx = B.map(b => st.wave?.[b]).filter(x => x?.n), wn = wx.reduce((t, x) => t + x.n, 0);
  const waveMiss = wn ? Math.sqrt(wx.reduce((t, x) => t + x.se * x.n, 0) / wn) : null;
  const big = (v, label, sub, c = '') => `<div class="kpi ${c}"><b>${v}</b><span>${label}</span><small>${sub}</small></div>`;
  const total = [st.wind, st.wave].reduce((t, o) => t + B.reduce((a, b) => a + (o?.[b]?.n || 0), 0), 0) ;
  return `<div class="card">
    <div class="wxhead"><h2 class="ch">Forecast accuracy</h2><span>${esc(total)} checks</span></div>
    <div class="kpis">
      ${hw ? big(`±${esc(Math.sqrt(hw.se).toFixed(1))}<i>kn</i>`, 'Wind miss', `${esc(ahead(hb))} ahead`) : ''}
      ${hw?.in80 != null ? big(esc(pct(hw.in80)), 'Inside 80% band', 'target 80%', Math.abs(hw.in80 - 0.8) <= 0.07 ? 'ok' : 'off') : ''}
      ${waveMiss != null ? big(`±${esc(waveMiss.toFixed(2))}<i>m</i>`, 'Wave miss', `0–72 h · ${esc(wn)} checks`) : ''}
      ${pod != null ? big(esc(pct(pod)), 'Rough hours warned', far != null ? `${esc(pct(far))} false alarms` : '') : ev.n ? big(esc((ev.br / ev.n).toFixed(3)), 'Brier score', '0 perfect · 0.25 coin toss') : ''}
    </div>
    <h3 class="ch3">Wind</h3>${table(st.wind, sc.calib?.wind, 'kn', 1)}
  </div>`;
}
$('wx-cond').addEventListener('click', e => { const b = e.target.closest('.tship'); if (b) select(Number(b.dataset.m)); });

// ---------- insights tab: what ships actually do (scripts/behaviour.mjs → data/insights.json) ----------
async function loadInsights() {
  try { const r = await fetch('data/insights.json', FRESH); if (r.ok) S.ins = await r.json(); } catch {}
  if (S.tab === 'ins') renderInsTab();
}
const WIND_VERDICT = { driven: ['Sails on wind', '#3fbf8a'], some: ['Some wind effect', '#c6dd6a'], none: ['No wind signal', '#7d8f96'] };
const PORT_VERDICT = { battery: ['Battery-electric realistic', '#3fbf8a'], plugin: ['Plug-in hybrid', '#c6dd6a'], dropin: ['Drop-in fuel', '#e3a82b'] };
const pctTxt = v => `${Math.round(v * 100)}%`;
const medianOf = a => { const s = a.filter(x => x != null).sort((x, y) => x - y), m = s.length >> 1; return s.length ? (s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : null; };
// two plain lines for the ship detail
function insLines(f) {
  const w = S.ins?.wind?.[f.mmsi], pp = S.ins?.ports?.[f.mmsi], min = S.ins?.minWindN ?? 40, minV = S.ins?.minVisits ?? 4;
  const lines = [];
  if (w?.verdict) lines.push(`<div class="csq" style="--c:${WIND_VERDICT[w.verdict][1]}"><b>${esc(WIND_VERDICT[w.verdict][0])}</b> · wind explains ${esc(pctTxt(w.share))} of its speed<small>${esc(w.n)} samples · ${esc(w.mi.toFixed(2))} bits vs ${esc(w.nullMi.toFixed(2))} by chance${w.prof?.[0] != null && w.prof?.[2] != null ? ` · ${esc(w.prof[0])} kn in light wind, ${esc(w.prof[2])} kn in fresh` : ''}</small></div>`);
  else if (WIND_TECH.has(f.tech) && S.ins) lines.push(`<div class="csq" style="--c:#7d8f96"><b>Wind dependence</b> · collecting ${esc(w?.n ?? 0)}/${esc(min)} samples under way</div>`);
  if (pp?.verdict) lines.push(`<div class="csq" style="--c:${PORT_VERDICT[pp.verdict][1]}"><b>${esc(PORT_VERDICT[pp.verdict][0])}</b> · uses ${esc(pp.perplexity)} effective ports${pp.medLegNm != null ? `, legs ~${esc(pp.medLegNm)} nm` : ''}<small>${esc(pp.visits)} port calls · ${pp.top.map(([n, q]) => `${esc(n)} ${esc(pctTxt(q))}`).join(', ')}</small></div>`);
  else if (S.ins) lines.push(`<div class="csq" style="--c:#7d8f96"><b>Port pattern</b> · ${esc(pp?.visits ?? 0)}/${esc(minV)} port calls recorded</div>`);
  return lines.length ? `<section class="olblock"><h3 class="ch3">What its track shows</h3>${lines.join('')}</section>` : '';
}
function renderInsTab() {
  const el = $('ins'); if (!el || S.tab !== 'ins') return;
  const I = S.ins;
  if (!I) { el.innerHTML = '<div class="card"><h2 class="ch">Insights</h2><p class="fine0">Collecting: each update records the wind every moving ship meets and every port call. Results appear once there is enough history (a few days for busy ships).</p></div>'; return; }
  const ship = m => S.fleet.find(f => String(f.mmsi) === String(m));
  const chip = f => `<span class="tech t-${esc(f.tech)}">${esc(TECH[f.tech] || '')}</span>`;
  const big = (v, label, sub, c = '') => `<div class="kpi" ${c ? `style="--k:${c}"` : ''}><b>${v}</b><span>${label}</span><small>${sub}</small></div>`;
  // ---- 1. wind dependence ----
  const W = Object.entries(I.wind || {}).map(([m, w]) => ({ f: ship(m), w })).filter(x => x.f);
  const scored = W.filter(x => x.w.verdict).sort((a, b) => b.w.share - a.w.share);
  const grp = test => { const v = scored.filter(x => test(x.f)).map(x => x.w.share); return v.length ? `${pctTxt(medianOf(v))}` : '–'; };
  const nOf = test => scored.filter(x => test(x.f)).length;
  const sail = f => f.tech === 'sail', assist = f => f.tech === 'rotor' || f.tech === 'wing', other = f => !WIND_TECH.has(f.tech);
  const shown = [...scored.filter(x => WIND_TECH.has(x.f.tech)), ...scored.filter(x => !WIND_TECH.has(x.f.tech) && x.w.verdict !== 'none')];
  const quiet = scored.length - shown.length, collecting = W.filter(x => !x.w.verdict && !WIND_TECH.has(x.f.tech)).length;
  const windRows = shown.map(({ f, w }) => `<li><button type="button" class="insrow" data-m="${esc(f.mmsi)}">
      <span class="in">${esc(f.name)}${chip(f)}</span>
      <span class="ib"><i style="width:${Math.max(2, Math.min(100, w.share * 100 / 0.6))}%;background:${WIND_VERDICT[w.verdict][1]}"></i></span>
      <span class="iv"><b>${esc(pctTxt(w.share))}</b><small>${esc(WIND_VERDICT[w.verdict][0])}${w.early ? ` · early, ${esc(w.n)} samples` : ''}</small></span></button></li>`).join('');
  // ---- live: wind ships under way right now ----
  const now = S.fleet.filter(f => WIND_TECH.has(f.tech) && S.unc[f.mmsi]?.moving).map(f => ({ f, p: S.pos[f.mmsi], r: S.wx[f.mmsi]?.rows?.[0] }))
    .sort((a, b) => goodSailing(b.r?.kn, b.r?.a) - goodSailing(a.r?.kn, a.r?.a) || (b.p.sog ?? 0) - (a.p.sog ?? 0));
  const nGood = now.filter(x => goodSailing(x.r?.kn, x.r?.a)).length;
  const nowRows = now.map(({ f, p, r }) => { const g = goodSailing(r?.kn, r?.a);
    return `<li><button type="button" class="insrow" data-m="${esc(f.mmsi)}">
      <span class="in">${esc(f.name)}${chip(f)}<small>${r ? `${esc(fmt(r.kn))} kn wind${r.a != null ? `, ${esc(pointOfSail(r.a))}` : ''}` : 'wind loading'}</small></span>
      <span class="iv"><b>${esc(fmt(p.sog, 1))}</b><small>kn</small></span>
      <span class="iv"><b style="color:${g ? '#3fbf8a' : 'var(--mute)'}">${g ? 'Sail' : 'Engine'}</b><small>${esc(g ? 'good wind' : !r || r.kn == null ? 'no wind data' : r.kn < 12 ? 'too little wind' : r.kn > 30 ? 'too much wind' : r.a == null ? 'no heading' : Math.abs(r.a) < 60 ? 'wind ahead' : 'wind astern')}</small></span></button></li>`; }).join('');
  const nowCard = `<details class="card mini-card" ${S.nowOpen ? 'open' : ''}>
      <summary><b>Sailing now</b><span>${esc(nGood)}/${esc(now.length)} under way in sailing wind</span></summary>
      <p class="fine0">Wind-assisted ships under way at the last AIS fix. "Sail": 12–30 kn true wind, 60–150° off the bow.</p>
      ${now.length ? `<ul class="inslist">${nowRows}</ul>` : '<p class="fine0">No wind-assisted ship is under way right now.</p>'}
    </details>`;
  const best = W.filter(x => !x.w.verdict).reduce((m, x) => Math.max(m, x.w.n || 0), 0);
  // why a wind ship has no new samples: only fresh fixes of ships under way count
  const whyWaiting = f => { const p = S.pos[f.mmsi], age = p?.time ? Date.now() - fixTime(p) : Infinity;
    return !p?.time ? 'no AIS fix yet' : age > 6 * 36e5 ? `out of AIS range for ${durTxt(age)}` : S.unc[f.mmsi]?.moving ? 'under way: sampling every hour' : `${!p.navStatus || /under way/i.test(p.navStatus) ? `stopped (${fmt(p.sog ?? 0, 1)} kn)` : p.navStatus.toLowerCase()}: waits until it moves`; };
  const EARLY = I.earlyWindN ?? 15, scoredSet = new Set(scored.map(x => x.f.mmsi));
  const pending = S.fleet.filter(f => WIND_TECH.has(f.tech) && !scoredSet.has(f.mmsi)).map(f => ({ f, n: I.wind?.[f.mmsi]?.n ?? 0 })).sort((a, b) => b.n - a.n);
  const pendRows = pending.map(({ f, n }) => `<li><button type="button" class="insrow pend" data-m="${esc(f.mmsi)}">
      <span class="in">${esc(f.name)}${chip(f)}<small>${esc(whyWaiting(f))}</small></span>
      <span class="ib"><i style="width:${Math.max(2, Math.min(100, n * 100 / EARLY))}%;background:#4b5a61"></i></span>
      <span class="iv"><b>${esc(n)}/${esc(EARLY)}</b><small>samples</small></span></button></li>`).join('');
  const upd = I.updatedAt ? ago(Date.now() - Date.parse(I.updatedAt)) : '';
  // ---- 2. electrification ----
  const P = Object.entries(I.ports || {}).map(([m, p]) => ({ f: ship(m), p })).filter(x => x.f);
  const screened = P.filter(x => x.p.verdict).sort((a, b) => a.p.perplexity - b.p.perplexity);
  const cnt = v => screened.filter(x => x.p.verdict === v).length;
  const portRows = screened.filter(x => x.p.verdict !== 'dropin').map(({ f, p }) => `<li><button type="button" class="insrow" data-m="${esc(f.mmsi)}">
      <span class="in">${esc(f.name)}${chip(f)}<small>${esc(p.top.slice(0, 2).map(t => t[0]).join(' ⇄ '))}</small></span>
      <span class="iv"><b>${esc(p.perplexity)}</b><small>ports</small></span>
      <span class="iv"><b>${p.medLegNm != null ? esc(p.medLegNm) : '–'}</b><small>nm legs</small></span></button></li>`).join('');
  const dropin = screened.filter(x => x.p.verdict === 'dropin');
  const chargers = (I.chargers || []).map(c => `<li><span>${esc(c.name)}</span><b>${esc(c.perWeek)}</b><small>calls / week · ${esc(c.ships.length)} ship${c.ships.length === 1 ? '' : 's'}</small></li>`).join('');
  const since = new Date(I.since).toLocaleDateString([], { day: 'numeric', month: 'short' });
  el.innerHTML = `
    <div class="card">
      <div class="wxhead"><h2 class="ch">Who really sails on wind</h2><span><span class="dot"></span>${esc(scored.length)} scored · ${esc(upd)}</span></div>
      <p class="fine0">How much the wind each ship meets explains its speed: mutual information between AIS speed and wind strength and angle, above what chance gives. Storm hours are left out.</p>
      ${scored.length ? `<div class="kpis k3">
        ${big(grp(sail), 'Sail ships', `${nOf(sail)} scored`)}
        ${big(grp(assist), 'Rotor and wing', `${nOf(assist)} scored`)}
        ${big(grp(other), 'Battery and hybrid', `${nOf(other)} scored`)}
      </div>
      <ul class="inslist">${windRows}</ul>
      ${quiet ? `<p class="fine0">${esc(quiet)} other ship${quiet === 1 ? '' : 's'}: no wind signal, as expected without sails.</p>` : ''}` : ''}
      ${pending.length ? `<h3 class="ch3 insh">Wind ships still collecting</h3><ul class="inslist">${pendRows}</ul>` : ''}
      ${collecting ? `<p class="fine0">${esc(collecting)} other ship${collecting === 1 ? '' : 's'} (battery and hybrid) still collecting: a first result at ${esc(I.earlyWindN ?? 15)} samples under way, a firm one at ${esc(I.minWindN)} (best so far ${esc(best)}; one sample per hour under way).</p>` : ''}
    </div>
    ${nowCard}
    <div class="card">
      <div class="wxhead"><h2 class="ch">Who could go electric</h2><span>${esc(screened.length)} ships</span></div>
      <p class="fine0">From each ship's port calls: the effective number of ports it uses (2<sup>entropy</sup>) and its typical leg. Few ports and short legs mean predictable charging.</p>
      ${screened.length ? `<div class="kpis k3">
        ${big(esc(cnt('battery')), 'Battery-electric', '≤ 3 ports, legs ≤ 40 nm', PORT_VERDICT.battery[1])}
        ${big(esc(cnt('plugin')), 'Plug-in hybrid', '≤ 6 ports, legs ≤ 120 nm', PORT_VERDICT.plugin[1])}
        ${big(esc(cnt('dropin')), 'Drop-in fuel', 'methanol, biofuel, ammonia', PORT_VERDICT.dropin[1])}
      </div>
      <ul class="inslist">${portRows}</ul>
      ${dropin.length ? `<p class="fine0">Drop-in fuel: ${dropin.map(x => `${esc(x.f.name)} (${esc(x.p.perplexity)})`).join(', ')}.</p>` : ''}
      ${chargers ? `<h3 class="ch3">Where chargers pay off</h3><ul class="chg">${chargers}</ul>` : ''}` : ''}
      ${P.length > screened.length ? `<p class="fine0">${esc(P.length - screened.length)} ship${P.length - screened.length === 1 ? '' : 's'} still collecting port calls (${esc(I.minVisits)} needed).</p>` : ''}
    </div>
    <p class="fine0 insnote">Learned from public AIS and Open-Meteo since ${esc(since)}: ${esc(I.totals?.windSamples ?? 0)} wind samples, ${esc(I.totals?.visits ?? 0)} port calls. Grows with every update.</p>`;
}
$('ins').addEventListener('click', e => { const b = e.target.closest('.insrow'); if (b) select(Number(b.dataset.m)); });
$('ins').addEventListener('toggle', e => { if (e.target.matches('details.mini-card')) S.nowOpen = e.target.open; }, true);

// ---------- operators tab ----------
function renderOpsTab() {
  if (S.tab !== 'ops') return;
  const fold = t => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const q = fold($('ops-q').value.trim());
  const ops = Object.values(S.ops).map(o => ({ o, ships: S.fleet.filter(f => f.operatorId === o.id) }))
    .filter(x => x.ships.length && (!q || fold(`${x.o.name} ${x.o.kind} ${x.o.country} ${x.ships.map(f => f.name).join(' ')}`).includes(q)))
    .sort((a, b) => b.ships.length - a.ships.length || a.o.name.localeCompare(b.o.name));
  const link = (u, t) => (u ? `<a class="pill-link" href="${esc(u)}" target="_blank" rel="noopener">${esc(t)}</a>` : '');
  $('ops-list').innerHTML = ops.length ? ops.map(({ o, ships }) => {
    const techs = [...new Set(ships.map(f => f.tech))];
    const worst = ships.map(f => S.risk[f.mmsi]).filter(Boolean).sort((a, b) => b.score - a.score)[0];
    return `<article class="card opcard">
      <div class="oph"><h3>${esc(o.name)}</h3><span class="opn">${esc(ships.length)} ship${ships.length === 1 ? '' : 's'}</span></div>
      <p class="sub">${esc(o.kind || '')}${o.country ? ` · ${esc(o.country)}` : ''}</p>
      <div class="optags">${techs.map(t => `<span class="tech t-${esc(t)}">${esc(TECH[t] || t)}</span>`).join('')}${worst ? `<span class="mute">roughest</span>${badge('risk', worst)}` : ''}</div>
      ${o.note ? `<p class="opnote">${esc(o.note)}</p>` : ''}
      <div class="mates">${ships.map(m => `<button type="button" class="mate" data-m="${esc(m.mmsi)}">${esc(m.name)}</button>`).join('')}</div>
      <div class="links">${link(o.website, 'Website')}${link(o.tracker, 'Live fleet tracker')}${link(o.schedule, 'Schedule')}${o.sources?.length ? `<span class="key">Sources: ${o.sources.map((u, i) => `<a href="${esc(u)}" target="_blank" rel="noopener">[${i + 1}]</a>`).join(' ')}</span>` : ''}</div>
    </article>`;
  }).join('') : '<p class="empty">No operators match.</p>';
}
$('ops-q').addEventListener('input', renderOpsTab);
$('ops-list').addEventListener('click', e => { const b = e.target.closest('.mate'); if (b) select(Number(b.dataset.m)); });

// ---------- boot + refresh loops ----------
function syncHeights() { document.documentElement.style.setProperty('--filters-h', `${document.querySelector('.tabs').offsetHeight + $('filters').offsetHeight + 8}px`); }
const renderAll = () => { checkFollow(); renderStatus(); renderList(); renderDetail(); syncHeights(); };
async function refreshPositions() {
  const before = S.updatedAt;
  try { await loadPositions(); } catch (e) { $('status').textContent = `Could not load positions (${e.message})`; return false; }
  if (before && S.updatedAt === before) { renderStatus(); return true; } // nothing new since the last check: no redraw
  scoreAll(); renderAll(); followCam(); return true;
}
(async () => {
  try { await loadFleet(); } catch { $('status').textContent = 'Could not load fleet list'; return; }
  await loadScores(); await loadInsights();
  if (!(await refreshPositions())) return;
  showTab(S.tab);
  setSide(store.get('wfl.sideOpen', true));
  padMap();
  scheduleGrid();
  await loadWeather(); renderAll();
  let stamp = S.updatedAt;
  setInterval(async () => { if (await refreshPositions() && S.updatedAt !== stamp) { stamp = S.updatedAt; await loadWeather(); renderAll(); } }, POS_REFRESH_MS);
  setInterval(async () => { await loadScores(); await loadInsights(); await loadWeather(); renderAll(); S.grid = null; GRIDS.clear(); loadGrid(); }, WX_REFRESH_MS);
  setInterval(renderStatus, 60e3);
})();
}
