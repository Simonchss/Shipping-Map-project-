// Collects live AIS messages for the fleet from aisstream.io and merges them
// into site/data/positions.json. Runs in GitHub Actions on a schedule.
// Needs Node 22+ (global WebSocket and fetch). No dependencies.
//
// Env:
//   AISSTREAM_API_KEY  required for live data (repo secret)
//   LISTEN_SECONDS     how long to listen per run (default 120)
//   PREVIOUS_URL       URL of the currently deployed positions.json, used to keep
//                      last-known positions between runs without committing data

import { readFile, writeFile, mkdir } from 'node:fs/promises';

const KEY = process.env.AISSTREAM_API_KEY;
const LISTEN = Number(process.env.LISTEN_SECONDS || 120);
const PREV_URL = process.env.PREVIOUS_URL;
const OUT = 'site/data/positions.json';
const MAX_TRACK = 400;
const TRACK_DAYS = 30;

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
  // aisstream format: "2024-05-31 17:36:53.37382049 +0000 UTC"
  if (typeof s === 'string' && s.length >= 19) {
    const d = new Date(s.slice(0, 19).replace(' ', 'T') + 'Z');
    if (!isNaN(d)) return d.toISOString();
  }
  return new Date().toISOString();
}

const prev = await loadPrevious();
const ships = prev.demo ? {} : (prev.ships || {});
let received = 0;

function applyMessage(m) {
  const md = m.MetaData || {};
  const mmsi = String(md.MMSI ?? '');
  if (!wanted.has(mmsi)) return;
  const type = m.MessageType;
  const body = m.Message?.[type];
  if (!body) return;
  const isPos = type === 'PositionReport' || type === 'StandardClassBPositionReport';
  if (isPos) {
    const { Latitude: la, Longitude: lo } = body;
    if (typeof la !== 'number' || typeof lo !== 'number' || Math.abs(la) > 90 || Math.abs(lo) > 180) return; // 91/181 = not available
  }
  const s = ships[mmsi] ||= { mmsi: Number(mmsi), track: [] };
  if (md.ShipName && md.ShipName.trim()) s.aisName = md.ShipName.trim();

  if (isPos) {
    const lat = body.Latitude, lon = body.Longitude;
    const time = parseTime(md.time_utc);
    if (s.time && time < s.time) return; // older than what we have
    Object.assign(s, {
      lat: +lat.toFixed(5), lon: +lon.toFixed(5), time,
      cog: body.Cog >= 0 && body.Cog < 360 ? body.Cog : null,
      sog: body.Sog >= 0 && body.Sog < 102.2 ? body.Sog : null,
      heading: body.TrueHeading >= 0 && body.TrueHeading < 360 ? body.TrueHeading : null,
      navStatus: type === 'PositionReport' ? (NAV[body.NavigationalStatus] ?? null) : s.navStatus ?? null,
    });
    const last = s.track[s.track.length - 1];
    const t = Date.parse(time);
    if (!last || Math.hypot(last[1] - s.lat, last[2] - s.lon) > 0.02 || t - last[0] > 30 * 60e3) {
      s.track.push([t, s.lat, s.lon]);
    }
    received++;
  } else if (type === 'ShipStaticData') {
    if (body.Destination) s.destination = body.Destination.replace(/@+/g, '').trim() || null;
    const e = body.Eta;
    if (e && e.Month && e.Day) {
      s.eta = `${String(e.Month).padStart(2, '0')}-${String(e.Day).padStart(2, '0')} ${String(e.Hour ?? 0).padStart(2, '0')}:${String(e.Minute ?? 0).padStart(2, '0')} UTC`;
    }
  }
}

async function listen() {
  if (!KEY) { console.log('AISSTREAM_API_KEY not set: keeping existing data.'); return false; }
  return new Promise(resolve => {
    const ws = new WebSocket('wss://stream.aisstream.io/v0/stream');
    ws.binaryType = 'arraybuffer';
    const stop = setTimeout(() => { ws.close(); }, LISTEN * 1000);
    ws.onopen = () => {
      ws.send(JSON.stringify({
        APIKey: KEY,
        BoundingBoxes: [[[-90, -180], [90, 180]]],
        FiltersShipMMSI: [...wanted],
        FilterMessageTypes: ['PositionReport', 'StandardClassBPositionReport', 'ShipStaticData'],
      }));
      console.log(`Connected; listening ${LISTEN}s for ${wanted.size} vessels`);
    };
    ws.onmessage = ev => {
      try {
        const txt = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8');
        const m = JSON.parse(txt);
        if (m.error) { console.log(`aisstream error: ${m.error}`); return; }
        applyMessage(m);
      } catch (e) { console.log(`Bad message: ${e.message}`); }
    };
    ws.onerror = e => console.log(`WebSocket error: ${e.message || 'unknown'}`);
    ws.onclose = () => { clearTimeout(stop); resolve(true); };
  });
}

const live = await listen();
const cutoff = Date.now() - TRACK_DAYS * 864e5;
for (const s of Object.values(ships)) s.track = (s.track || []).filter(p => p[0] >= cutoff).slice(-MAX_TRACK);

const out = live || !prev.demo
  ? { updatedAt: new Date().toISOString(), lastRunMessages: received, source: 'aisstream.io (terrestrial AIS)', demo: false, ships }
  : prev; // no key yet: keep the demo file as-is

await mkdir('site/data', { recursive: true });
await writeFile(OUT, JSON.stringify(out));
console.log(`Wrote ${OUT}: ${Object.keys(out.ships).length} vessels with fixes, ${received} position reports this run`);
