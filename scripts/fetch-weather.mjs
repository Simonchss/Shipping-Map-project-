// Computes 72 h route weather for every ship (three-model consensus, sea state,
// currents, visibility) and writes site/data/weather.json, so every visitor shares
// one forecast instead of each browser calling Open-Meteo. Runs after fetch-ais.mjs.
//
// Env:
//   PREVIOUS_WEATHER_URL  deployed weather.json; reused while younger than WEATHER_MAX_AGE_MIN
//   WEATHER_MAX_AGE_MIN   default 340 (global models update every 6 h); ships that move are refreshed in between

import { readFile, writeFile } from 'node:fs/promises';

await import(new URL('../site/voyage-core.js', import.meta.url));
await import(new URL('../site/weather-core.js', import.meta.url));
const WC = globalThis.WeatherCore, VC = globalThis.VoyageCore;
const OUT = 'site/data/weather.json';
// Pace Open-Meteo requests: one at a time, and on HTTP 429 wait a minute or more before retrying.
// Stops retrying after ~4 min so the deploy is never held up; the site fills any gaps in the browser.
globalThis.WX_PACE = { concurrency: 1, retryWaitMs: 65e3, retries: 3, deadline: Date.now() + 4 * 60e3 };
const MAX_AGE_MIN = Number(process.env.WEATHER_MAX_AGE_MIN || 340);
const PREV = process.env.PREVIOUS_WEATHER_URL;
const now = Date.now();

const fleet = JSON.parse(await readFile('site/data/fleet.json', 'utf8')).ships;
const positions = JSON.parse(await readFile('site/data/positions.json', 'utf8'));
const ports = JSON.parse(await readFile('site/data/ports.json', 'utf8')).ports;
const voyages = JSON.parse(await readFile('site/data/voyages.json', 'utf8')).voyages;
const shift = positions.demo && positions.updatedAt ? now - Date.parse(positions.updatedAt) : 0;

const items = fleet.flatMap(f => {
  const p = positions.ships?.[f.mmsi];
  if (!p || p.lat == null) return [];
  const ageH = Math.max(0, (now - (Date.parse(p.time) + shift)) / 36e5);
  const v = VC.voyage(f, p, { ports, voyages }, now);
  const destPt = v.to && !v.arrived ? [v.to.lat, v.to.lon] : null;
  const e = WC.estimate(p, ageH, destPt);
  return [{ mmsi: f.mmsi, start: e.est, moving: e.moving, cog: p.cog, sog: p.sog, dest: e.toDest ? destPt : null }];
});

// Reuse the deployed forecast while it is recent; only ships that moved (or are new) are recomputed and merged in.
// A full recompute happens once the forecast is older than WEATHER_MAX_AGE_MIN.
if (PREV) {
  try {
    const r = await fetch(`${PREV}?t=${now}`);
    if (r.ok) {
      const j = await r.json();
      await writeFile(OUT, JSON.stringify(j)); // keep the last forecast deployed even if this run fails
      const ageMin = (now - Date.parse(j.generatedAt)) / 60e3;
      const moved = items.filter(it => { const r0 = j.ships?.[it.mmsi]?.rows?.[0]; return !r0 || Math.hypot(r0.lat - it.start[0], r0.lon - it.start[1]) > 0.5; });
      if (j.ships && ageMin < MAX_AGE_MIN) {
        if (moved.length) {
          try {
            const part = await WC.shipWeather(moved, { t0: now / 1000 });
            Object.assign(j.ships, part.ships);
          } catch (e) { console.log(`Partial update failed (${e.message}); keeping previous rows.`); }
        }
        const keep = new Set(items.map(it => String(it.mmsi)));
        for (const k of Object.keys(j.ships)) if (!keep.has(k)) delete j.ships[k];
        await writeFile(OUT, JSON.stringify(j));
        console.log(`Weather ${Math.round(ageMin)} min old: reused, ${moved.length} moved or new ship(s) recomputed.`);
        process.exit(0);
      }
      console.log(`Recomputing all weather: ${Math.round(ageMin)} min old.`);
    }
  } catch (e) { console.log(`No previous weather: ${e.message}`); }
}

try {
  const out = await WC.shipWeather(items, { t0: now / 1000 });
  await writeFile(OUT, JSON.stringify(out));
  console.log(`Wrote ${OUT}: ${items.length} ships, models: ${out.models.join(', ')}`);
} catch (e) {
  // Weather is optional: the site computes it in the browser if this file is missing.
  console.log(`Weather fetch failed (${e.message}); the site will fall back to browser-side weather.`);
}
