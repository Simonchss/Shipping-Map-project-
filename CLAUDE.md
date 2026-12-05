# MARGos: notes for Claude

Live 3D globe of 83 low-emission ships (16 wind-powered, 67 battery-electric / battery-hybrid) with AIS positions, a 72 h three-model weather forecast along each route, and Bayesian predictions: chance of rough weather, position (± nm, 90 %) and arrival window (80 %).

- Live site: https://simonchss.github.io/Shipping-Map-project-/
- Repo: https://github.com/Simonchss/Shipping-Map-project- (branch `main`, public)
- README.md is the full reference (data sources, prediction method, how destinations work). Read it before changing predictions or data.

## How it runs

- Static site in `site/`, deployed to GitHub Pages by `.github/workflows/update-and-deploy.yml` on every push to `main`, on manual runs, every 10 minutes through a self-starting chain (`next` job), and on a backup cron.
- Each run: `scripts/fetch-ais.mjs` (Open Waters AIS REST, anonymous, max 10 MMSIs per request; Fintraffic only for ships in or near the Baltic) then `scripts/fetch-weather.mjs` (Open-Meteo, ECMWF + GFS + ICON consensus plus marine), then `scripts/score.mjs` (scores past predictions with SE, Dawid–Sebastiani, CRPS / energy score and Brier, and learns the calibration factors that `bayes.js` applies; `continue-on-error`), then `scripts/behaviour.mjs` (Insights: wind dependence by mutual information, electrification screening by port-visit perplexity; samples wind for moving ships at most every hour, early verdict from 15 samples, firm from 40; backfills samples from the AIS track, `BACKFILL_LOCS` 60 Open-Meteo locations per run, progress in `st.bf`; `continue-on-error`).
- Data files `positions.json`, `weather.json`, `scores.json`, `score-state.json`, `insights.json` and `insights-state.json` are NOT committed: each run reads the previously deployed copy (PREVIOUS_URL, PREVIOUS_WEATHER_URL, PREVIOUS_SCORES_URL) and redeploys. Do not commit them.
- Weather budget: full recompute about every 6 h (WEATHER_MAX_AGE_MIN 340); between runs only ships that moved > 0.5° are recomputed; locations are deduplicated to 0.05°; requests are paced with 429 retries and a 4-minute deadline; the weather step is `continue-on-error`. Keep it inside Open-Meteo's free limits (10k calls/day, 600/min).

## Code map

- `site/index.html`: header (title + status), sidebar with tabs Fleet / Weather / Operators / Method, collapsible filters, footer with the ⋯ menu, map.
- Map: MapLibre GL 5 globe with Esri World Imagery; ships, ports and weather arrows are HTML markers, lines and areas are GeoJSON layers (`put(name, features)`).
- `site/app.js`: all UI. Key functions: `loadFleet`, `loadPositions`, `loadWeather` (merges the shared forecast and fetches only missing or moved ships), `renderList`, `renderShips`, `hoverCard`, `renderDetail`, `select`, `showTab`, `setSide` (map-only mode), `setFiltersOpen`, `renderWeatherTab`, `renderOpsTab`, `exportCsv`, and the per-ship outlook: `outlook` (6-hourly rough chance from `Bayes.hourRisk`), `consequence` (plain-language effect by ship role: offshore, ferry, tug, wind, cargo), `strip`. Ship rings follow the forecast-time slider. Map weather layers default off (`wfl.layers2`); grids cached 30 min (`GRIDS`). Data files are fetched with `cache: 'no-cache'` (ETag revalidation, 304s) and an unchanged positions file skips the redraw. Tracks keep only the first and last point of a stay (`addPoint` / `thin` in fetch-ais.mjs). Follow (★): `FOL` in localStorage (`wfl.follow` = ships / tech / ops), `isFol`, `checkFollow` compares a per-ship snapshot (`wfl.seen`) on every refresh and logs departures, arrivals, new destinations, rough-weather band changes and AIS gaps to `wfl.events`; `brief` / `sailed24` / `etaTxt` (per-ship brief: nm in 24 h, conditions, ETA on track; every 6 h as an event for starred ships), `renderFollow` (Following card), `toast`, optional browser alerts, `followCam` (Keep centred).
- `site/bayes.js` (predictions and the Method tab text), `site/scoring.js` (small helpers only), `site/weather-core.js`, `site/voyage-core.js`: shared by the browser and the Node scripts (attach to `globalThis`).
- `site/data/fleet.json` (ships), `operators.json` (operators with source links), `voyages.json` (operator schedules), `ports.json` (port gazetteer + aliases for AIS destinations).

## Conventions

- After changing any file in `site/`, bump the `?v=N` on all asset links in `site/index.html` (currently `v=30`) so browsers load the new version.
- Adding a ship: append to `fleet.json` with a verified MMSI (match name, flag, type and length, plus IMO, via `https://ais.openwaters.io/v1/vessels?q=NAME&max_age=all`), add its operator to `operators.json` with a source URL for the battery or wind installation, and push.
- Unrecognised AIS destinations show as raw text: add the port (UN/LOCODE, name, lat/lon, aliases) to `ports.json`.
- Test locally with `cd site && python3 -m http.server 8000`, then check the live site after the Actions run finishes.
- Open Waters AIS is free for personal use only; Open-Meteo's free tier is non-commercial. Credits must stay visible on the site.

## Open items (as of 3 Dec 2026)

1. Automatic refresh: GitHub ran the 10-minute cron only once in ~15 h (first schedule run 4 Dec 06:48 UTC), so since 4 Dec each run's `next` job starts the following run 10 min after it began (workflow_dispatch with GITHUB_TOKEN; skips if a run is already queued, so there is one chain). The cron stays as a backup restart. Pause with the repository variable `AUTO_REFRESH=off`. GitHub pauses cron schedules after 60 days without commits; the chain does not depend on that.
2. About 24 ships report destinations not in `ports.json` (e.g. NOBVK Brevik, PORT FOURCHON, MC546 offshore block).
3. Renamed to MARGos on 3 Dec 2026 (redesign: dark 3D globe, Bayesian predictions). The repo and URL keep their old names. The prediction limits and error growth in `bayes.js` are starting values; since 3 Dec 2026 `score.mjs` re-sizes the uncertainty automatically from forecast checks (see the Method tab). The scoring-rules reference code is in `~/Desktop/Shipping and work/scoringrules-main`.
4. Only ships heard by free terrestrial AIS are shown; Chinese electric ships (COSCO Green Water 01/02, Ningyuan Dian Kun) are missing for that reason.
