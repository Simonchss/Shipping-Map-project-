// Computes 72 h route weather for every ship (three-model consensus, sea state,
// currents, visibility) and writes site/data/weather.json, so every visitor shares
// one forecast instead of each browser calling Open-Meteo. Runs after fetch-ais.mjs.
//
// Env:
//   PREVIOUS_WEATHER_URL  deployed weather.json; reused while younger than WEATHER_MAX_AGE_MIN
//   WEATHER_MAX_AGE_MIN   default 170 (global models update every 6 h, so ~3 h is plenty)

import { readFile, writeFile } from 'node:fs/promises';

await import(new URL('../site/weather-core.js', import.meta.url));
const WC = globalThis.WeatherCore;
const OUT = 'site/data/weather.json';
const MAX_AGE_MIN = Number(process.env.WEATHER_MAX_AGE_MIN || 170);
const PREV = process.env.PREVIOUS_WEATHER_URL;
const now = Date.now();

const fleet = JSON.parse(await readFile('site/data/fleet.json', 'utf8')).ships;
const positions = JSON.parse(await readFile('site/data/positions.json', 'utf8'));
const shift = positions.demo && positions.updatedAt ? now - Date.parse(positions.updatedAt) : 0;

const items = fleet.flatMap(f => {
  const p = positions.ships?.[f.mmsi];
  if (!p || p.lat == null) return [];
  const ageH = Math.max(0, (now - (Date.parse(p.time) + shift)) / 36e5);
  const e = WC.estimate(p, ageH);
  return [{ mmsi: f.mmsi, start: e.est, moving: e.moving, cog: p.cog, sog: p.sog }];
});

// Reuse the deployed forecast only if it is recent AND was computed for the same ship positions.
if (PREV) {
  try {
    const r = await fetch(`${PREV}?t=${now}`);
    if (r.ok) {
      const j = await r.json();
      const ageMin = (now - Date.parse(j.generatedAt)) / 60e3;
      const moved = items.filter(it => { const r0 = j.ships?.[it.mmsi]?.rows?.[0]; return !r0 || Math.hypot(r0.lat - it.start[0], r0.lon - it.start[1]) > 0.5; });
      if (j.ships && ageMin < MAX_AGE_MIN && moved.length === 0) {
        await writeFile(OUT, JSON.stringify(j));
        console.log(`Weather is ${Math.round(ageMin)} min old and ships are where it was computed: reused.`);
        process.exit(0);
      }
      console.log(`Recomputing weather: ${Math.round(ageMin)} min old, ${moved.length} ship(s) moved or new.`);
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
