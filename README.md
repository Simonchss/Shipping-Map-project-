# MARGos

**Live site:** https://simonchss.github.io/Shipping-Map-project-/

A public, live map of 83 low-emission ships: 16 wind-powered merchant ships (sailing cargo ships, wing-sail and rotor-sail vessels) plus 67 battery-electric and battery-hybrid cargo ships and service vessels (tugs, offshore supply vessels). It shows the fleet on a 3D satellite globe with AIS positions, a 72-hour three-model weather forecast along each ship's route, wind, wave and current layers, and three plain-language **Bayesian predictions** for every vessel: the chance of rough weather, where it is now (± nm) and when it will arrive.

Free to run: GitHub Pages hosts it, GitHub Actions updates it, Open Waters AIS and Fintraffic Digitraffic supply AIS (no keys needed), and Open-Meteo supplies weather. There's no server to maintain.

## How it works

```
GitHub Actions (every ~10 min)                          Visitor's browser
 ├─ scripts/fetch-ais.mjs                                ├─ data/fleet.json, positions.json, weather.json
 │   Open Waters stream (120 s) + Fintraffic REST         ├─ Bayesian predictions (bayes.js)       
 │   merges with the last deployed positions.json        ├─ map layers for the visible area: wind,
 ├─ scripts/fetch-weather.mjs                            │   waves, currents (Open-Meteo, 0–72 h scrubber)
 │   72 h route forecast per ship: ECMWF + GFS + ICON     └─ fetches weather itself for any ship missing
 │   consensus; full ~6 h, moved ships every run            from weather.json or moved > 1.5° since
 └─ deploys site/ to GitHub Pages
```

- **Secrets stay secret.** The aisstream API key lives in a repository secret and never reaches the browser.
- **No data commits.** Positions and weather carry over between runs by reading the currently deployed files, so the repo history isn't flooded.
- **One shared forecast.** Route weather is computed in full about every 6 h (the global models only update that often) and shared by all visitors. In between, only ships that have moved are recomputed, and ships in the same port share one forecast point. That keeps 83 ships inside Open-Meteo's free limits.

## Set up

Already done for this repo. To set up a copy:

1. Push this folder to the `main` branch of a public GitHub repository.
2. Repo → *Settings → Pages → Build and deployment → Source: GitHub Actions*.
3. *Actions → Update AIS positions and deploy → Run workflow*.

No API keys are needed. Optional secrets (repo → *Settings → Secrets and variables → Actions*):

| Secret | What it does |
|---|---|
| `OPENWATERS_TOKEN` | Free personal token from <https://openwaters.io/ais/> (no account or email) for higher limits than anonymous use |
| `AISSTREAM_API_KEY` | Adds aisstream.io as an extra source, if you have a key |

The site shows labelled sample positions until the first real position arrives.

## AIS sources

| Source | Coverage | Access |
|---|---|---|
| [Open Waters AIS](https://openwaters.io/ais/) | Aggregates Kystverket, BarentsWatch, Fintraffic, volunteer receivers, AISHub and aisstream.io; strongest in the Nordics | Free for personal use, anonymous or with a free token; commercial use needs their agreement |
| [Fintraffic Digitraffic](https://www.digitraffic.fi/en/marine-traffic/) | Finnish and Baltic waters | Open data, CC BY 4.0, no key |
| aisstream.io (optional) | Global terrestrial | Only if you add a key |

The newest fix from any source wins, and the ship's detail panel says which source it came from. Required credits are shown on the site: "Contains information from the Open Waters AIS volunteer database" and "Source: Fintraffic / digitraffic.fi, license CC 4.0 BY".

## The fleet, operators and voyages

Four data files in `site/data/` drive everything; edit them and push.

| File | What it holds |
|---|---|
| `fleet.json` | Each ship: `mmsi`, `name`, `operatorId`, `loa`, `tech` (`sail`/`wing`/`rotor`/`electric`/`hybrid`), `propulsion`, `cargo`, `serviceSpeed` (kn, used for ETAs when a ship reports no speed) |
| `operators.json` | Each operator: website, live tracker and schedule links, the lines it runs (as port codes), status notes, and the sources those facts came from |
| `voyages.json` | Crossings published by operators (from, to, departure, arrival, link). A crossing under way overrides the AIS destination; the next one is shown as "Next scheduled". Currently seeded from the NEWTOWT schedule at <https://my.towt.eu/routes> |
| `ports.json` | Port gazetteer for decoding AIS destinations: UN/LOCODE, name, country, position and the aliases ships actually type |

Current fleet: 83 ships from 40 operators.

**Wind-powered (16)**
- **NEWTOWT (TOWT):** Anemos, Artemis, Atlantis, Atlas
- **Grain de Sail:** Grain de Sail and Grain de Sail II
- **Neoline:** Neoliner Origin
- **Alizés:** Canopée
- **Enercon:** E-Ship 1
- **Scandlines:** Copenhagen
- **Viking Line:** Viking Grace and Viking Glory
- **Sea-Cargo:** SC Connector
- **Oldendorff:** Chinook Oldendorff
- **Pan Ocean / Vale:** Sea Zhoushan
- **Berge Bulk:** Berge Neblina

**Battery-electric and battery-hybrid (67).** Every ship's battery installation is backed by an operator or trade-press source (listed per operator in `operators.json`), and every MMSI was matched by name, flag, type and length (IMO where available) against Open Waters AIS.
- **Battery-electric cargo:** Yara Birkeland; ASKO's Marit and Therese; inland container barges Alphenaar and Den Bosch Max Groen (ZES swappable batteries); Asahi bunker tanker
- **Battery-hybrid cargo:** UECC Auto Advance, Auto Achieve, Auto Aspire; AtoB@C's 12 Green Coasters (Electramar class); Baltic Iron and Baltic Timber; wellboat Ro Vision
- **Battery-electric tugs and harbour craft:** eWolf, Sparky, HaiSea Wamis, HaiSea Wee'git, HaiSea Brave, Volta 1, Bu Tinah, Shen Gang Dian Tuo 1, supply vessel Voltai
- **Battery-hybrid tugs:** Svitzer Ingrid, Balder, Boodie, Euro, Perentie; Foss's Carolyn Dorothy
- **Battery-hybrid offshore vessels (28):** Eidesvik (8), Harvey Gulf (6), Siem (3), Havila (2), Island Offshore (2), Simon Møkster (2), Ugland, Rem, Skansi, Solstad, Olympic

Not on the map yet: ships that Open Waters has never heard (mostly in China, such as COSCO's Green Water 01/02 and Ningyuan Dian Kun), and ships whose battery fit couldn't be confirmed from a public source. To add a ship, append it to `fleet.json` (and its operator to `operators.json`) and push.

### How destinations work

Ships broadcast their destination as free text, such as `FR SML`, `ES LPA > BR SSO`, `SESTO-FIMHQ-FITKU` or `SAINT LOUIS`. `site/voyage-core.js` decodes it:
1. **Pick the right part.** In `A > B`, the part after `>` is the destination. `A <> B` is treated as a round trip, not a direction.
2. **Match ports.** Port codes are matched with or without the space (and when truncated), then port names and aliases.
3. **Choose among several matches.** A ship under way gets the next port ahead of it on its course. A ship that has stopped gets the nearest match, which tells apart, for example, Saint-Louis on Marie-Galante and Saint-Louis in Senegal.

If a destination isn't recognised, the ship's panel shows the raw text. Add the port to `ports.json`.

### What the destination is used for

- **Map:** a dotted line from each ship to its destination port.
- **Voyage panel:** distance to go, the reported ETA (AIS or operator schedule), and the ETA at the ship's current speed, with the difference between the two.
- **Ships far from any receiver:** when the destination lies roughly ahead (within 60° of the last course), the position estimate follows the great circle toward it, and so does the 72 h weather and risk forecast. Otherwise the last course is used, because a straight great circle can cross land. A ship that should have arrived is shown as "probably at …" with an "estimate" tag.

### Keeping operator data current

Operator schedules change. Check each operator's schedule link (in `operators.json`) every week or two, update `voyages.json`, and set `asOf`.

## Using the site

- **Sidebar tabs:** *Fleet* (ship list and details), *Weather* (forecast bar, map layers, legends and fleet conditions), *Operators* (directory of all operators with their ships, links and sources) and *Method* (how the predictions work, data credits, CSV export). The ⋯ menu sits in the sidebar's footer. The panel icon at the end of the tab bar hides the whole sidebar for a map-only view; *Show panel* (top left of the map) brings it back, and the choice is remembered.
- **Weather tab:** the forecast bar (play, or drag through the next 72 h; it moves the map layers, the selected ship's marker and the conditions below), layer switches (wind field, wave height, ocean currents, destinations, ship tracks, position uncertainty; wind, waves and currents start off, choices are remembered between visits; map weather grids are cached for 30 min so panning back costs no new Open-Meteo calls), colour legends, and conditions across the ships in view at the forecast bar's hour: ships in gale or stronger winds, rough seas, poor visibility or a falling barometer; how wind is spread across the fleet; and the eight ships facing the toughest weather in the next 72 h (click one to open it).
- **Fleet tab:** search stays at the top; the *Filters* button folds the filters away (folded by default on phones) and shows how many are active, with removable pills while folded. Filter by rough-weather level, propulsion type (sails, wing, rotor, battery-electric, battery-hybrid) and status (under way / in port), and sort by rough-weather chance, wind, last fix, arrival, operator or name.
- **Follow (★):** star a ship in the list or on its pinned card, or in its details follow *all ships of that type* (e.g. all rotor-sail ships) or *all of that operator's ships*. Followed ships are listed first, marked with a gold edge, always labelled on the map, and the ★ button next to *Filters* shows only them. The *Following* card at the top of the Fleet tab lists what changed since you last looked (left port, arrived, new destination, rough-weather chance rising to High or Severe or easing, AIS signal back after 6 h or more), with a toast when something changes while the page is open and optional browser alerts (*Alerts on*, asked only when you click). Above the changes, a one-line brief per followed ship says how far it sailed in the last 24 h (and its average speed), the wind and sea now with the 3-day outlook, and whether it will keep its ETA (on track, likely late or early by how much, compared with the 80 % arrival window, and a warning when rough weather starts before arrival); individually starred ships also get this brief as an update in the feed every 6 h. *Keep centred* in a ship's details keeps it in the middle of the map on every update until you drag the map. Everything is stored in this browser only (localStorage); nothing is sent anywhere.
- **Ship labels:** when more than 25 ships are shown, names appear from zoom level 6; hover any marker for its card.
- **Hover card:** point at a ship to see a quick summary: operator, speed, destination and ETA window, rough-weather chance and position (± nm), wind, sea and wind angle, and the age of the last fix.
- **Quick-view card:** click a ship (on the map or in the list) to pin that summary above it. The map centres so the ship and card are both visible while the full detail opens in the sidebar. Close with ×, the detail close button, or by clicking the ship again.
- **Ship detail:** conditions now, the rough-weather chance (with when and why), where the ship is now (± nm and its learned speed), the predicted arrival window, and the 72 h forecast table along the route.
- **More menu (⋯, sidebar footer):** CSV export of the whole fleet with every prediction and its inputs, the method, the operator directory and data credits.

## Weather data

| What | Source | Used for |
|---|---|---|
| Wind speed, direction, gusts, visibility, pressure | Open-Meteo, **median of ECMWF IFS 0.25°, NOAA GFS and DWD ICON** | rough-weather chance, forecast table |
| Model spread (largest gap between the three) | same | widens the forecast uncertainty |
| Significant wave height, period, direction; swell and wind-wave split | Open-Meteo Marine | rough-weather chance (size-scaled limits), steep-sea tag |
| Ocean currents | Open-Meteo Marine | shown; map layer |
| Pressure fall over 12 h | from the model consensus | deepening-low warning (shown, not scored) |

If the multi-model request fails, the engine falls back to Open-Meteo's single best-match model and says so in the status line.

## Prediction method

All numbers and assumptions are in `site/bayes.js`. The site's Method tab is generated from that file. Each prediction is a best guess plus how sure we are, using small Bayesian models.

**1. Chance of rough weather (next 72 h).** For each forecast hour along the route, the true wind and wave height are treated as uncertain: Normal(model consensus, σ).
- Wind σ grows with lead time (1.5 kn now to about 4.7 kn at 72 h, typical of global models) and with model disagreement (half the gap between ECMWF, GFS and ICON).
- Wave σ = 0.1 m + 12 % of the height + 0.003 m per hour of lead time.
- "Rough" for a ship means effective wind (max of sustained and 0.75 × gust) of **28+ kn**, or waves above its size limit: **3.5 m** under 60 m, **4.5 m** 60–120 m, **5.5 m** over 120 m. Ships alongside or at anchor only count gales (34+ kn), not waves.
- Hours within each 12 h block count as one event (forecast errors are correlated); blocks are combined as independent. Shown as 1–99 %.
- Bands used by the filters and colours: under 10 % Low · 10 % Moderate · 30 % High · 60 % Severe.

**2. Position now (90 % circle).** Speed is a normal–normal (conjugate) update: the prior is the ship's service speed ± 3 kn, updated with the AIS speed over ground (± 0.7 kn) and speeds measured between recent track points (± 1.5 kn). The circle grows with time since the last fix from the speed uncertainty along track, a course uncertainty across track (8° when heading for a known port, 15° otherwise) and a small drift. Ships not moving: 0.3 nm + 0.02 nm per hour. Bands: under 5 nm Low · 5 Medium · 25 High · 100+ Very high.

**3. Arrival window (80 %).** Distance to go divided by the learned speed, using its 10th and 90th percentiles for the early and late ends.

### Forecast checks and self-calibration

`scripts/score.mjs` runs after the weather step on every update. It scores earlier predictions against what happened, using proper scoring rules as recommended in *Evaluating Probabilistic Forecasts for Maritime Engineering Operations* (TIDE-ITRH/scoringrules). All are "lower is better":

| Score | What it checks | Used for |
|---|---|---|
| Squared error (SE) | the forecast mean | positions, wind, waves |
| Dawid–Sebastiani (DSS) | the spread and tails | positions, wind, waves |
| CRPS (1-D, closed form) / energy score (2-D, Monte Carlo) | the whole distribution | wind and waves / positions |
| Brier | the yes/no "rough" probability per forecast hour | wind and waves |
| Coverage | share of fixes inside the 90 % circle | positions |

- **Positions:** the forecast from a ship's earlier fix (at least 1 h earlier, at most 48 h, moving ships only) is compared with its next AIS fix.
- **Weather:** forecasts are kept for 72 h (one every ~6 h per ship) and each forecast hour is compared with the fresh model analysis (lead time 0) at the same time and place, in lead-time buckets 0–12, 12–24, 24–48 and 48–72 h. The analysis is itself a model estimate, not an instrument reading.
- **Self-calibration:** for a correctly sized normal forecast the standardized squared error averages 1 per dimension. From exponentially weighted averages (about the last 50 checks), each σ gets a factor k = √(mean z²), clamped to 0.5–4 and applied once 20 checks exist. The site loads `data/scores.json`, applies the factors to every prediction, and shows the results on the Method tab under "How good are the predictions?".
- **Plain numbers (Weather tab, "Forecast accuracy"):** alongside the scores each check also records the bias (observed − forecast, + means the forecast ran low), the absolute error, whether the value fell inside the 80 % band, the error of persistence ("conditions stay as at issue time") for a skill score (1 − RMSE / RMSE of persistence), and the rough-weather warning outcome (warned = chance ≥ 50 %: hits, misses, false alarms). Positions add the miss distance, the share inside the 50 % circle and the forecast gap. These are for reading only; calibration uses z² alone.
- **Files:** `data/scores.json` (small, for visitors) and `data/score-state.json` (scores plus pending forecasts, read by the next run through `PREVIOUS_SCORES_URL`). Like positions and weather they are deployed, not committed.

Shown but not part of the predictions: a pressure fall of 8+ hPa within 12 h (deepening low), steep seas, ocean currents and visibility. `site/scoring.js` still holds small helpers (forecast horizon, wave steepness, pressure-drop threshold).

### Insights: what ships actually do

`scripts/behaviour.mjs` runs after scoring on every update and learns from public data only. Results show on the **Insights** tab and in each ship's detail ("What its track shows").

- **Wind dependence.** Every moving ship is sampled at most once an hour: AIS speed over ground and the wind it met (Open-Meteo at the same place and hour, as strength and true wind angle from its course). The mutual information I(speed ; wind) says in bits how much the wind tells you about its speed. Speed is binned by the ship's own quartiles, wind into 4 strengths × 3 angles (upwind, reaching, downwind); storm hours above 34 kn are dropped because they slow every ship. Small samples overstate mutual information, so each value is compared with 300 shuffles of the same speeds against the same winds: the excess over chance, divided by the speed entropy, is the share of speed explained by wind. Verdicts: *sails on wind* (p < 0.05 and share ≥ 15 %), *some wind effect* (p < 0.05), *no wind signal*. A first result, marked *early*, from 15 samples; a firm one from 40. To build history faster, each run also backfills from the AIS track already on the map: stretches of 1–3 h between fixes give a speed and course, matched with Open-Meteo's wind there and then (past days), at most 60 snapped locations per run. Wind ships still collecting are listed with their progress and why they are waiting (moored, out of AIS range). *Sailing now* is a small collapsed row under this card. A rotor ship with no signal is either not using its rotors or getting little from them.
- **Sailing now** (collapsed row in the Insights tab, live): every sail, wing or rotor ship under way at its last fix, its speed, the wind it meets now and its point of sail, and whether that is sailing wind (12–30 kn true, 60–150° off the bow) or why not (too little, too much, wind ahead, wind astern).
- **Electrification screening.** A port call is a stop of at least 1 h within 6 nm of a port in `ports.json`, or a stop where AIS says *moored*. The entropy H of a ship's port distribution gives its perplexity 2^H, the effective number of ports it uses, and consecutive calls give its typical leg. ≤ 3 ports and legs ≤ 40 nm: battery-electric realistic; ≤ 6 ports and legs ≤ 120 nm: plug-in hybrid; otherwise a drop-in fuel (methanol, biofuel, ammonia). Ports with the most calls by battery-suited ships are listed as charger sites. Needs 4 calls.
- **Files:** `data/insights.json` (summary) and `data/insights-state.json` (samples and calls, read by the next run through `PREVIOUS_INSIGHTS_URL`). Deployed, not committed. History builds only while the workflow runs, so results need days of regular updates.

### Limits, stated plainly

- **Terrestrial AIS only:** the free sources rely on shore receivers, so ships mid-ocean show their last coastal fix. The position circle exists for exactly this reason. Satellite AIS (paid: VesselFinder, Kpler/MarineTraffic, Datalastic) fixes it; only `scripts/fetch-ais.mjs` would change.
- **Projected route:** the route ahead is projected from current course and speed, not the voyage plan.
- **Typical cargo:** cargo classes describe each operator's typical trade, not voyage manifests.
- **Free-tier weather:** Open-Meteo's free tier is for non-commercial use. A commercial project needs a paid Open-Meteo plan; the API is identical.
- **Refresh every 10 minutes:** GitHub runs frequent cron schedules only now and then (once in ~15 h here), so each run's `next` job starts the following run 10 minutes after it began, using `workflow_dispatch` with the built-in token. It skips if a run is already queued, so pushes don't start parallel chains. The cron remains as a backup restart. To pause, set the repository variable `AUTO_REFRESH` to `off`; to resume, delete it and run the workflow once.
- **Screening tool:** this doesn't replace weather routing or the master's judgement.

## Run locally

```
cd site && python3 -m http.server 8000                   # open http://localhost:8000
node scripts/fetch-ais.mjs                                # refresh positions (Node 22+)
node scripts/fetch-weather.mjs                            # refresh route weather
node scripts/score.mjs                                    # score past predictions, update calibration
```

Data: AIS: Open Waters AIS (contains information from the Open Waters AIS volunteer database), Fintraffic / digitraffic.fi (CC BY 4.0) · Weather © Open-Meteo (CC BY 4.0; ECMWF, NOAA, DWD models) · Globe imagery © Esri, Maxar, Earthstar Geographics; drawn with MapLibre GL.
