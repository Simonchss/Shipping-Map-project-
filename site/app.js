// MARGos: AIS positions (data/positions.json, from GitHub Actions)
// + route weather (data/weather.json, three-model consensus; browser fallback)
// + map weather layers from Open-Meteo + risk / uncertainty scores (scoring.js).
{
const WC = globalThis.WeatherCore, SC = globalThis.Scoring, VC = globalThis.VoyageCore, BY = globalThis.Bayes;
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
  layers: Object.assign({ wind: true, waves: true, currents: false, tracks: true, unc: true, dest: true }, store.get('wfl.layers', {})),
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

$('wind-scale').innerHTML = WIND.map(([t, c]) => `<span style="background:${c}">${t}</span>`).join('');
$('wave-scale').innerHTML = WAVE.map(([t, c], i) => `<span style="background:${c};color:${i > 3 ? '#fff' : '#0b2a36'}">${t}</span>`).join('');
$('method').innerHTML = BY.methodHtml(null);
// Forecast checks from scripts/score.mjs: their calibration factors re-size every uncertainty.
async function loadScores() {
  try { const r = await fetch(`data/scores.json?t=${Date.now()}`); if (r.ok) { S.scores = await r.json(); BY.setCalibration(S.scores.calib); } } catch {}
  $('method').innerHTML = BY.methodHtml(S.scores);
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
  const r = await fetch(`data/positions.json?t=${Date.now()}`);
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
    const r = await fetch(`data/weather.json?t=${Date.now()}`);
    if (r.ok) {
      const j = await r.json();
      if (j.ships && Date.now() - Date.parse(j.generatedAt) < WX_FILE_MAX_AGE_H * 36e5) data = j;
    }
  } catch {}
  // Ships missing from the shared forecast, or that moved away from where it was computed, are fetched here.
  const stale = fixed().filter(f => { const r0 = data?.ships?.[f.mmsi]?.rows?.[0], e = S.unc[f.mmsi].est; return !r0 || Math.hypot(r0.lat - e[0], r0.lon - e[1]) >= 1.5; });
  if (stale.length) {
    const items = stale.map(f => { const p = S.pos[f.mmsi], u = S.unc[f.mmsi], v = S.voy[f.mmsi]; return { mmsi: f.mmsi, start: u.est, moving: u.moving, cog: p.cog, sog: p.sog, dest: u.toDest && v?.to ? [v.to.lat, v.to.lon] : null }; });
    try {
      const part = await WC.shipWeather(items);
      if (data) { data = { ...data, ships: { ...data.ships, ...part.ships } }; source = 'shared+browser'; }
      else { data = part; source = 'browser'; }
    } catch (e) { console.warn('Weather failed', e); if (!data) return; }
  }
  S.wx = data.ships || {};
  S.wxMeta = { generatedAt: Date.parse(data.generatedAt), multiModel: data.multiModel, source };
  scoreAll();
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
  const wx = S.wxMeta ? ` · weather ${S.wxMeta.multiModel ? '3-model' : '1-model'}, ${ago(Date.now() - S.wxMeta.generatedAt)}` : '';
  el.innerHTML = `<span class="dot${age > 40 * 60e3 ? ' old' : ''}"></span>${esc(fixed().length)}/${esc(S.fleet.length)} ships · AIS ${esc(ago(age))}${esc(wx)}`;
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
    (S.f.status === 'all' || statusOf(f) === S.f.status));
  const key = {
    risk: f => -(S.risk[f.mmsi]?.score ?? -1),
    wind: f => -(S.wx[f.mmsi]?.rows?.[0]?.kn ?? -1),
    fix: f => (S.pos[f.mmsi]?.time ? -Date.parse(S.pos[f.mmsi].time) : Infinity),
    name: f => f.name.toLowerCase(),
    arrival: f => { const v = S.voy[f.mmsi]; return v?.arrived ? Infinity : (v?.calcEtaMs ?? v?.etaMs ?? Infinity); },
    operator: f => `${opOf(f).name} ${f.name}`.toLowerCase(),
  }[S.f.sort];
  return list.sort((a, b) => { const x = key(a), y = key(b); return x < y ? -1 : x > y ? 1 : 0; });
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

// ---------- fleet list ----------
const nmTxt = r => fmt(r, r < 10 ? 1 : 0);
const dayTxt = ms => new Date(ms).toLocaleDateString([], { day: 'numeric', month: 'short' });
const winTxt = w => { const a = dayTxt(w.early), b = dayTxt(w.late); return a === b ? a : `${a} – ${b}`; };
const badge = (name, sc) => !sc ? '' : name === 'risk'
  ? `<span class="badge" style="--b:${sc.color}" title="${esc(sc.score)}% chance of rough weather in the next 3 days"><b>${esc(sc.score)}%</b>rough weather</span>`
  : `<span class="badge" style="--b:${sc.color}" title="Where the ship is now, 90% sure"><b>±${esc(nmTxt(sc.radiusNm))}</b>nm position</span>`;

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
    return `<li class="ship nofix${sel ? ' sel' : ''}" tabindex="0" data-m="${esc(f.mmsi)}"><div class="hd"><span class="nm">${esc(f.name)}</span><span class="tech t-${esc(f.tech)}">${esc(TECH[f.tech] || '')}</span></div><div class="op">${esc(opOf(f).name)} · no AIS fix yet</div></li>`;
  }
  const u = S.unc[f.mmsi], d = S.wx[f.mmsi], n = d?.rows?.[0];
  const moving = u.moving;
  return `<li class="ship${sel ? ' sel' : ''}" tabindex="0" data-m="${esc(f.mmsi)}">
    <div class="hd"><span class="nm">${esc(f.name)}</span><span class="tech t-${esc(f.tech)}">${esc(TECH[f.tech] || '')}</span><span class="ago">${esc(ago(Date.now() - fixTime(p)))}</span></div>
    <div class="op">${esc(opOf(f).name)} · ${moving ? `${esc(fmt(p.sog, 1))} kn ${esc(compass(p.cog))}` : esc(p.navStatus || 'Stationary')}</div>
    ${voyLine(S.voy[f.mmsi])}
    <div class="scores">${badge('risk', S.risk[f.mmsi])}${badge('uncertainty', u)}</div>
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
  renderChips();
  const list = visibleShips();
  $('fleet').innerHTML = list.map(shipCard).join('');
  $('empty').hidden = list.length > 0;
  $('t-fleet-n').textContent = list.length === S.fleet.length ? S.fleet.length : `${list.length}/${S.fleet.length}`;
  renderFilterSummary();
  renderShips(list);
  if (S.tab === 'weather') renderWeatherTab(list);
  if (S.tab === 'ops') renderOpsTab();
}

// ---------- map: ships, tracks, uncertainty ----------
function shipIcon(f, p) {
  const sel = S.selected === f.mmsi, stale = Date.now() - fixTime(p) > 12 * 36e5;
  const col = sel ? SEL : stale ? '#7d8a90' : '#f4f7f8';
  const ring = S.risk[f.mmsi]?.color || 'rgba(255,255,255,.55)';
  const h = headingOf(p);
  const body = h == null || !S.unc[f.mmsi]?.moving
    ? `<circle cx="14" cy="14" r="5.5" fill="${col}" stroke="#05080b" stroke-width="1.5"/>`
    : `<path d="M14 4.5 L19.5 21.5 L14 17.5 L8.5 21.5 Z" fill="${col}" stroke="#05080b" stroke-width="1.3" transform="rotate(${h} 14 14)"/>`;
  return `<div class="mk${sel ? ' sel' : ''}"><svg width="28" height="28" viewBox="0 0 28 28"><circle cx="14" cy="14" r="12" fill="rgba(5,8,11,.35)" stroke="${ring}" stroke-width="2.5"/>${body}</svg><span class="lbl">${esc(f.name)}</span></div>`;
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
    <div class="hc-h"><b>${esc(f.name)}</b><span class="tech t-${esc(f.tech)}">${esc(TECH[f.tech] || '')}</span>${pinned ? '<button type="button" class="hc-x" aria-label="Close quick view">×</button>' : ''}</div>
    <div class="hc-op">${esc(opOf(f).name)} · ${esc(status)}</div>
    ${voyLine(S.voy[f.mmsi])}
    <div class="scores">${badge('risk', S.risk[f.mmsi])}${badge('uncertainty', u)}</div>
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
    addMk('ships', [p.lat, p.lon], shipIcon(f, p), { z: sel ? 10 : 5, onClick: () => select(f.mmsi), tip: sel ? null : 'card', tipHtml: () => hoverCard(f) });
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
  const v = S.voy[f.mmsi];
  const head = `<div class="dhead"><div><h2>${esc(f.name)}</h2><p class="sub"><button type="button" class="oplink" data-op="${esc(f.operatorId)}">${esc(opOf(f).name)}</button> · ${esc(f.rig)} · ${esc(f.loa)} m · MMSI ${esc(f.mmsi)}${p.source ? ` · AIS via ${esc(p.source)}` : ''}</p></div><button class="icon close" type="button" aria-label="Close details"><svg><use href="#i-close"/></svg></button></div>`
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
$('map').addEventListener('click', e => { if (e.target.closest('.hc-x')) { e.stopPropagation(); select(S.selected); } });
$('fleet').addEventListener('click', e => { const li = e.target.closest('.ship'); if (li) select(Number(li.dataset.m)); });
$('fleet').addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { const li = e.target.closest('.ship'); if (li) { e.preventDefault(); select(Number(li.dataset.m)); } } });
$('detail').addEventListener('click', e => {
  if (e.target.closest('.close')) return select(S.selected);
  const m = e.target.closest('.mate'); if (m && Number(m.dataset.m) !== S.selected) return select(Number(m.dataset.m));
  const o = e.target.closest('.oplink'); if (o) document.getElementById(`op-${o.dataset.op}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
});
$('op-select').addEventListener('change', e => { S.f.op = e.target.value; renderList(); });

// ---------- map weather layers (visible area, single best-match model) ----------
let gridTimer = null, gridSeq = 0;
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
  const dx = (e - w) / nx, dy = (n - s) / ny, pts = [];
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) pts.push([s + dy * (j + .5), w + dx * (i + .5)]);
  const seq = ++gridSeq;
  try {
    const [wx, sea] = await Promise.all([
      WC.om(WC.FC, pts, 'hourly=wind_speed_10m,wind_direction_10m&wind_speed_unit=kn&forecast_days=4'),
      WC.om(WC.MA, pts, 'hourly=wave_height,ocean_current_velocity,ocean_current_direction&forecast_days=4').catch(() => []),
    ]);
    if (seq !== gridSeq) return;
    S.grid = { key, pts, dx, dy, wx, sea, cellPx: Math.round(Math.max(size.x / nx, size.y / ny) * 0.85) };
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
    S.layers[input.dataset.layer] = input.checked; store.set('wfl.layers', S.layers);
    if (['tracks', 'unc', 'dest'].includes(input.dataset.layer)) renderShips(); else loadGrid(); // redraws from cache or fetches
  });
}
// close any open menu on outside click or Escape
document.addEventListener('click', e => { for (const m of document.querySelectorAll('details.menu[open]')) if (!m.contains(e.target)) m.open = false; });
document.addEventListener('keydown', e => { if (e.key === 'Escape') for (const m of document.querySelectorAll('details.menu[open]')) m.open = false; });

function setHour(h) {
  S.hour = h; $('hour').value = h;
  $('hour-out').textContent = h ? `${when(Date.now() / 1000 + h * 3600)} · +${h} h` : 'Now';
  drawGrid(); drawCursor();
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
const TABS = ['fleet', 'weather', 'ops', 'method'];
S.tab = TABS.includes(store.get('wfl.tab', 'fleet')) ? store.get('wfl.tab', 'fleet') : 'fleet';
// ---------- collapsible panel (map only) ----------
function setSide(open, focus = false) {
  S.sideOpen = open; store.set('wfl.sideOpen', open);
  document.querySelector('.layout').classList.toggle('side-off', !open);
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
const BANDS = [[0, 'Light', '0–10'], [11, 'Moderate', '11–16'], [17, 'Fresh', '17–21'], [22, 'Strong', '22–27'], [28, 'Near gale', '28–33'], [34, 'Gale', '34–40'], [41, 'Storm', '41+']];
const effWind = r => (r?.kn == null ? null : Math.max(r.kn, 0.75 * (r.gust ?? 0)));
const rowAt = (rows, h) => rows?.reduce((b, r) => (b == null || Math.abs(r.h - h) < Math.abs(b.h - h) ? r : b), null);
function renderWeatherTab(list = visibleShips()) {
  const el = $('wx-cond'); if (!el || S.tab !== 'weather') return;
  const ships = list.filter(f => S.wx[f.mmsi]?.rows?.length);
  if (!ships.length) { el.innerHTML = `<div class="card"><p class="mute">${S.wxMeta ? 'No weather for the ships in view.' : 'Weather loading…'}</p></div>`; return; }
  const h = S.hour, at = ships.map(f => ({ f, r: rowAt(S.wx[f.mmsi].rows, h), d: S.wx[f.mmsi] }));
  const when = h ? `+${h} h` : 'now';
  const under = a => a.d.moving;
  const tiles = [
    ['Gale or stronger', at.filter(a => effWind(a.r) >= 34).length, '≥ 34 kn effective wind', '#a8326e'],
    ['Rough seas', at.filter(a => under(a) && a.r.wave >= 2.5).length, '≥ 2.5 m waves, under way', '#4a7fbf'],
    ['Poor visibility', at.filter(a => under(a) && a.r.vis != null && a.r.vis < 1852).length, '< 1 nm, under way', '#7d8f96'],
    ['Pressure falling', at.filter(a => a.d.pressureDrop12h >= 5).length, '≥ 5 hPa in 12 h', '#c98a1b'],
  ];
  const counts = BANDS.map((b, i) => at.filter(a => { const w = effWind(a.r); return w != null && w >= b[0] && (i === BANDS.length - 1 || w < BANDS[i + 1][0]); }).length);
  const total = counts.reduce((a, b) => a + b, 0) || 1;
  const peak = ships.map(f => {
    const rows = S.wx[f.mmsi].rows;
    const w = rows.reduce((m, r) => (effWind(r) != null && (!m || effWind(r) > effWind(m)) ? r : m), null);
    const wave = rows.reduce((m, r) => (r.wave != null && (!m || r.wave > m.wave) ? r : m), null);
    return { f, w, wave };
  }).filter(x => x.w).sort((a, b) => effWind(b.w) - effWind(a.w)).slice(0, 8);
  const dt = r => (r.h ? `+${r.h} h` : 'now');
  el.innerHTML = `
    <div class="card">
      <h2 class="ch">Conditions ${esc(when)} <span class="mute">· ${esc(ships.length)} ship${ships.length === 1 ? '' : 's'}${list.length < S.fleet.length ? ' matching filters' : ''}</span></h2>
      <p class="fine0">Follows the forecast bar above.</p>
      <div class="tiles">${tiles.map(([t, n, sub, c]) => `<div class="tile${n ? ' on' : ''}" style="--b:${c}"><b>${esc(n)}</b><span>${esc(t)}</span><small>${esc(sub)}</small></div>`).join('')}</div>
      <h3 class="ch3">Wind across the fleet</h3>
      <div class="dist" role="img" aria-label="${esc(BANDS.map((b, i) => `${b[1]} ${counts[i]}`).join(', '))}">${BANDS.map((b, i) => counts[i] ? `<span style="flex:${counts[i] / total};background:${stepColor(WIND, b[0])}" title="${esc(b[1])} (${esc(b[2])} kn): ${esc(counts[i])}"></span>` : '').join('')}</div>
      <ul class="dkey">${BANDS.map((b, i) => `<li><i style="background:${stepColor(WIND, b[0])}"></i>${esc(b[1])} <span>${esc(b[2])} kn</span><b>${esc(counts[i])}</b></li>`).join('')}</ul>
    </div>
    <div class="card">
      <h2 class="ch">Toughest weather, next 72 h</h2>
      <ol class="tough">${peak.map(({ f, w, wave }) => `<li><button type="button" class="tship" data-m="${esc(f.mmsi)}">
        <span class="tn">${esc(f.name)}<span class="tech t-${esc(f.tech)}">${esc(TECH[f.tech] || '')}</span></span>
        <span class="tv">${arrowSvg(w.dir, stepColor(WIND, w.kn ?? 0), 12)}<b>${esc(fmt(w.kn))}</b> kn${w.gust != null ? `, gust ${esc(fmt(w.gust))}` : ''} <i>${esc(dt(w))}</i>${wave ? ` · sea <b>${esc(fmt(wave.wave, 1))}</b> m <i>${esc(dt(wave))}</i>` : ''}</span>
        ${S.risk[f.mmsi] ? badge('risk', S.risk[f.mmsi]) : ''}</button></li>`).join('')}</ol>
    </div>`;
}
$('wx-cond').addEventListener('click', e => { const b = e.target.closest('.tship'); if (b) select(Number(b.dataset.m)); });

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
const renderAll = () => { renderStatus(); renderList(); renderDetail(); syncHeights(); };
async function refreshPositions() {
  try { await loadPositions(); } catch (e) { $('status').textContent = `Could not load positions (${e.message})`; return false; }
  scoreAll(); renderAll(); return true;
}
(async () => {
  try { await loadFleet(); } catch { $('status').textContent = 'Could not load fleet list'; return; }
  await loadScores();
  if (!(await refreshPositions())) return;
  showTab(S.tab);
  setSide(store.get('wfl.sideOpen', true));
  padMap();
  scheduleGrid();
  await loadWeather(); renderAll();
  let stamp = S.updatedAt;
  setInterval(async () => { if (await refreshPositions() && S.updatedAt !== stamp) { stamp = S.updatedAt; await loadWeather(); renderAll(); } }, POS_REFRESH_MS);
  setInterval(async () => { await loadScores(); await loadWeather(); renderAll(); S.grid = null; loadGrid(); }, WX_REFRESH_MS);
  setInterval(renderStatus, 60e3);
})();
}
