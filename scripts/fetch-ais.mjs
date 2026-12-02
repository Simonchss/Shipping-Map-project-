// Collects live AIS positions for the fleet and merges them into
// site/data/positions.json. Runs in GitHub Actions on a schedule.
// Needs Node 22+ (global WebSocket and fetch). No dependencies.
//
// Sources (all free; each is used when reachable, newest fix wins):
//   1. Open Waters AIS  wss://ais.openwaters.io/v0/stream  (aisstream-compatible; anonymous
//      or with a free personal token). Aggregates Kystverket, BarentsWatch, Fintraffic,
//      volunteer receivers, AISHub and aisstream.io.
//   2. Fintraffic Digitraffic REST (Finnish/Baltic waters, open data, no key).
//   3. aisstream.io, only if an AISSTREAM_API_KEY secret exists.
//
// Env:
//   OPENWATERS_TOKEN   optional free token for higher Open Waters limits (repo secret)
//   AISSTREAM_API_KEY  optional, enables aisstream.io as an extra source
//   LISTEN_SECONDS     how long to listen to the streams per run (default 120)
//   PREVIOUS_URL       deployed positions.json, to keep last-known positions between runs

import { readFile, writeFile, mkdir } from 'node:fs/promises';

const LISTEN = Number(process.env.LISTEN_SECONDS || 120);
const PREV_URL = process.env.PREVIOUS_URL;
const OUT = 'site/data/positions.json';
const MAX_TRACK = 400;
const TRACK_DAYS = 30;
const UA = 'wind-fleet-live (github.com/Simonchss/Shipping-Map-project-)';

const fleet = JSON.parse(await readFile('site/data/fleet.json', 'utf8')).ships;
const wanted = new Set(fleet.map(s => String(s.mmsi)));

async function loadPrevious() {
  if (PREV_URL) {
    try {
      const r = await fetch(`${PREV_URL}?t=${Date.now()}`);
      if (r.ok) { const j = await r.json(); if (j && j.ships) return j; }
      console.log(`Previous data: HTTP ${r.status} from ${PREV_URL}`);
    } catch (e) { console.log(`Previous data unavailable: ${e.message}`); }
  }
  try { return JSON.parse(await readFile(OUT, 'utf8')); } catch { return { ships: {} }; }
}

const NAV = ['Under way using engine', 'At anchor', 'Not under command', 'Restricted manoeuvrability',
  'Constrained by draught', 'Moored', 'Aground', 'Engaged in fishing', 'Under way sailing',
  'Reserved', 'Reserved', 'Towing astern', 'Pushing ahead', 'Reserved', 'AIS-SART', 'Not defined'];

function parseTime(s) {
  // aisstream-style: "2024-05-31 17:36:53.37382049 +0000 UTC"; also accepts ISO strings
  if (typeof s === 'string' && s.length >= 19) {
    const d = new Date(s.includes('T') ? s : s.slice(0, 19).replace(' ', 'T') + 'Z');
    if (!isNaN(d)) return d.toISOString();
  }
  return new Date().toISOString();
}

const prev = await loadPrevious();
let ships = prev.demo ? {} : (prev.ships || {});
const counts = {};

// One place where every source's position lands; older fixes than what we hold are ignored.
function applyPosition({ mmsi, lat, lon, time, cog, sog, heading, nav, name, source }) {
  mmsi = String(mmsi);
  if (!wanted.has(mmsi)) return;
  if (typeof lat !== 'number' || typeof lon !== 'number' || Math.abs(lat) > 90 || Math.abs(lon) > 180) return; // 91/181 = n/a
  const s = ships[mmsi] ||= { mmsi: Number(mmsi), track: [] };
  if (s.time && time <= s.time) return;
  if (name) s.aisName = name;
  Object.assign(s, {
    lat: +lat.toFixed(5), lon: +lon.toFixed(5), time, source,
    cog: cog >= 0 && cog < 360 ? cog : null,
    sog: sog >= 0 && sog < 102.2 ? sog : null,
    heading: heading >= 0 && heading < 360 ? heading : null,
    navStatus: nav != null ? (NAV[nav] ?? null) : s.navStatus ?? null,
  });
  const last = s.track[s.track.length - 1], t = Date.parse(time);
  if (!last || Math.hypot(last[1] - s.lat, last[2] - s.lon) > 0.02 || t - last[0] > 30 * 60e3) s.track.push([t, s.lat, s.lon]);
  counts[source] = (counts[source] || 0) + 1;
}
function applyStatic(mmsi, { destination, eta }) {
  mmsi = String(mmsi);
  if (!wanted.has(mmsi)) return;
  const s = ships[mmsi] ||= { mmsi: Number(mmsi), track: [] };
  if (destination) s.destination = destination.replace(/@+/g, '').trim() || s.destination || null;
  if (eta) s.eta = eta;
}
const fmtEta = e => (e && e.Month && e.Day
  ? `${String(e.Month).padStart(2, '0')}-${String(e.Day).padStart(2, '0')} ${String(e.Hour ?? 0).padStart(2, '0')}:${String(e.Minute ?? 0).padStart(2, '0')} UTC` : null);

// ---------- aisstream-format WebSocket (Open Waters, aisstream.io) ----------
function listenStream(source, url, key) {
  return new Promise(resolve => {
    let ws;
    try { ws = new WebSocket(url); } catch (e) { console.log(`${source}: ${e.message}`); return resolve(); }
    ws.binaryType = 'arraybuffer';
    const stop = setTimeout(() => ws.close(), LISTEN * 1000);
    ws.onopen = () => {
      ws.send(JSON.stringify({
        APIKey: key || '',
        BoundingBoxes: [[[-90, -180], [90, 180]]],
        FiltersShipMMSI: [...wanted],
        FilterMessageTypes: ['PositionReport', 'StandardClassBPositionReport', 'ShipStaticData'],
      }));
      console.log(`${source}: connected${key ? ' with token' : ' anonymously'}; listening ${LISTEN}s`);
    };
    ws.onmessage = ev => {
      try {
        const m = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
        if (m.error) { console.log(`${source} error: ${m.error}`); return; }
        const md = m.MetaData || {}, type = m.MessageType, body = m.Message?.[type];
        if (!body) return;
        if (type === 'PositionReport' || type === 'StandardClassBPositionReport') {
          applyPosition({ mmsi: md.MMSI, lat: body.Latitude, lon: body.Longitude, time: parseTime(md.time_utc), cog: body.Cog, sog: body.Sog,
            heading: body.TrueHeading, nav: type === 'PositionReport' ? body.NavigationalStatus : null, name: md.ShipName?.trim(), source });
        } else if (type === 'ShipStaticData') {
          applyStatic(md.MMSI, { destination: body.Destination, eta: fmtEta(body.Eta) });
        }
      } catch (e) { console.log(`${source}: bad message (${e.message})`); }
    };
    ws.onerror = e => console.log(`${source}: WebSocket error ${e.message || ''}`);
    ws.onclose = ev => { clearTimeout(stop); if (ev?.code && ev.code !== 1000 && ev.code !== 1005) console.log(`${source}: closed (${ev.code} ${ev.reason || ''})`); resolve(); };
  });
}

// ---------- Fintraffic Digitraffic (REST, Finnish/Baltic waters) ----------
async function digitraffic() {
  const base = 'https://meri.digitraffic.fi/api/ais/v1';
  const headers = { 'Digitraffic-User': UA, 'Accept-Encoding': 'gzip' };
  for (const f of fleet) {
    try {
      const r = await fetch(`${base}/locations?mmsi=${f.mmsi}`, { headers });
      if (!r.ok) continue;
      for (const feat of (await r.json()).features || []) {
        const p = feat.properties || {}, [lon, lat] = feat.geometry?.coordinates || [];
        const ts = p.timestampExternal ?? p.timestamp;
        applyPosition({ mmsi: feat.mmsi ?? p.mmsi ?? f.mmsi, lat, lon, time: new Date(typeof ts === 'number' && ts < 1e12 ? ts * 1000 : ts).toISOString(),
          cog: p.cog, sog: p.sog, heading: p.heading, nav: p.navStat, source: 'Fintraffic' });
      }
      const v = await fetch(`${base}/vessels/${f.mmsi}`, { headers });
      if (v.ok) { const m = await v.json(); if (m?.destination) applyStatic(f.mmsi, { destination: m.destination }); }
    } catch (e) { console.log(`Fintraffic ${f.mmsi}: ${e.message}`); }
  }
}

await Promise.all([
  listenStream('Open Waters', process.env.OPENWATERS_URL || 'wss://ais.openwaters.io/v0/stream', process.env.OPENWATERS_TOKEN),
  process.env.AISSTREAM_API_KEY ? listenStream('aisstream.io', 'wss://stream.aisstream.io/v0/stream', process.env.AISSTREAM_API_KEY) : null,
  digitraffic(),
]);

const received = Object.values(counts).reduce((a, b) => a + b, 0);
const cutoff = Date.now() - TRACK_DAYS * 864e5;
for (const s of Object.values(ships)) s.track = (s.track || []).filter(p => p[0] >= cutoff).slice(-MAX_TRACK);

// Stay on the labelled sample data until the first real position arrives.
const out = !prev.demo || received > 0
  ? { updatedAt: new Date().toISOString(), lastRun: counts, sources: ['Open Waters AIS', 'Fintraffic Digitraffic', ...(process.env.AISSTREAM_API_KEY ? ['aisstream.io'] : [])], demo: false, ships }
  : prev;

await mkdir('site/data', { recursive: true });
await writeFile(OUT, JSON.stringify(out));
console.log(`Wrote ${OUT}: ${Object.values(out.ships).filter(s => s.lat != null).length} vessels with fixes; this run: ${JSON.stringify(counts)}${out.demo ? ' (still sample data)' : ''}`);
