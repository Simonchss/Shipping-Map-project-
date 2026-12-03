# Wind Fleet Live

**Live site:** https://simonchss.github.io/Shipping-Map-project-/

A public, live map of 83 low-emission ships: 16 wind-powered merchant ships (sailing cargo ships, wing-sail and rotor-sail vessels) plus 67 battery-electric and battery-hybrid cargo ships and service vessels (tugs, offshore supply vessels). It shows AIS positions, a 72-hour three-model weather forecast along each ship's route, wind, wave and current layers on the map, and a transparent **risk** and **position-uncertainty** score for every vessel.

Free to run: GitHub Pages hosts it, GitHub Actions updates it, Open Waters AIS and Fintraffic Digitraffic supply AIS (no keys needed), and Open-Meteo supplies weather. There's no server to maintain.

## How it works

```
GitHub Actions (every ~10 min)                          Visitor's browser
 ├─ scripts/fetch-ais.mjs                                ├─ data/fleet.json, positions.json, weather.json
 │   Open Waters stream (120 s) + Fintraffic REST         ├─ scores risk + uncertainty (scoring.js)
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

- **Sidebar tabs:** *Fleet* (ship list and details), *Weather* (forecast bar, map layers, legends and fleet conditions), *Operators* (directory of all operators with their ships, links and sources) and *Method* (how scores work, data credits, CSV export). The ⋯ menu sits in the sidebar's footer. The panel icon at the end of the tab bar hides the whole sidebar for a map-only view; *Show panel* (top left of the map) brings it back, and the choice is remembered.
- **Weather tab:** the forecast bar (play, or drag through the next 72 h; it moves the map layers, the selected ship's marker and the conditions below), layer switches (wind field, wave height, ocean currents, destinations, ship tracks, position uncertainty; remembered between visits), colour legends, and conditions across the ships in view at the forecast bar's hour: ships in gale or stronger winds, rough seas, poor visibility or a falling barometer; how wind is spread across the fleet; and the eight ships facing the toughest weather in the next 72 h (click one to open it).
- **Fleet tab:** search stays at the top; the *Filters* button folds the filters away (folded by default on phones) and shows how many are active, with removable pills while folded. Filter by risk level, propulsion type (sails, wing, rotor, battery-electric, battery-hybrid) and status (under way / in port), and sort by risk, wind, last fix or name.
- **Ship labels:** when more than 25 ships are shown, names appear from zoom level 6; hover any marker for its card.
- **Hover card:** point at a ship to see a quick summary: operator, speed, destination and ETA, risk and uncertainty, wind, sea and wind angle, and the age of the last fix.
- **Quick-view card:** click a ship (on the map or in the list) to pin that summary above it. The map centres so the ship and card are both visible while the full detail opens in the sidebar. Close with ×, the detail close button, or by clicking the ship again.
- **Ship detail:** conditions now, the risk and uncertainty breakdowns, and the 72 h forecast table along the route.
- **More menu (⋯, sidebar footer):** CSV export of the whole fleet with every score input, the scoring method, the operator directory and data credits.

## Weather data

| What | Source | Used for |
|---|---|---|
| Wind speed, direction, gusts, visibility, pressure | Open-Meteo, **median of ECMWF IFS 0.25°, NOAA GFS and DWD ICON** | hazard score, forecast table |
| Model spread (largest gap between the three) | same | "model agreement" and risk confidence |
| Significant wave height, period, direction; swell and wind-wave split | Open-Meteo Marine | sea-state score (size-scaled, steepness-aware) |
| Ocean currents | Open-Meteo Marine | shown; map layer |
| Pressure fall over 12 h | from the model consensus | deepening-low warning (shown, not scored) |

If the multi-model request fails, the engine falls back to Open-Meteo's single best-match model and says so in the status line.

## Scoring method

All thresholds and weights are in `site/scoring.js`. The site's "How scores work" panel is generated from that file, so the method shown always matches the numbers.

**Risk = Weather hazard (1–5) × Ship vulnerability (1–5) → 1–25**, read on a 5×5 risk matrix:
1–4 Low · 5–9 Moderate · 10–14 High · 15–25 Severe.

**Weather hazard** is the *worst* of these sub-scores over the next 72 h along the projected route. Each sub-score is 1 + the number of thresholds reached.

| Sub-score | Measure | Thresholds for 2 / 3 / 4 / 5 |
|---|---|---|
| Wind | max(sustained, 0.75 × gust), kn; one step lower when berthed | 17 / 22 / 28 / 41 (Beaufort 5, 6, 7, 9) |
| Sea state | significant wave height scaled to hull length; **+1 when seas are steep** (height ÷ wavelength ≥ 1/25); not scored when berthed | small (< 60 m) 1.5 / 2.5 / 3.5 / 5 m · medium (60–120 m) 2 / 3 / 4.5 / 6 m · large (> 120 m) 2.5 / 4 / 5.5 / 7 m |
| Visibility | minimum along the route; not scored when berthed | below 2 nm / 1 nm / 0.5 nm / 200 m |
| Sailing conditions | share of hours with head wind (< 45° off the bow, ≥ 15 kn) or calm (< 6 kn) | 15 / 30 / 50 / 75 %; capped at 5 sail-primary, 3 sail + engine hybrid, 2 wind-assisted; not scored for battery ships |

**Ship vulnerability** is a weighted mean:

| Factor | Weight | Scores |
|---|---|---|
| Size (LOA) | 40 % | < 30 m = 5 · 30–60 = 4 · 60–100 = 3 · 100–150 = 2 · ≥ 150 = 1 |
| Propulsion | 30 % | sail-primary = 4 · sail + engine hybrid = 3 · battery-electric = 3 · wind-assisted (incl. rotor and wing ships) = 2 · battery-hybrid = 2 |
| Cargo | 30 % | no cargo (tugs) = 1 · bulk = 2 · palletised general = 2 · ro-ro = 3 · containers = 3 · liquid (tanker) = 3 · live fish = 3 · passengers = 4 · offshore supply = 4 · high-value project = 5 · deck = 5 |

**Position uncertainty (1–5)** is a weighted mean of:
- **Fix age (60 %):** thresholds 1 / 6 / 24 / 72 h, capped at 2 when berthed.
- **Data completeness (25 %):** 1 + the number missing among course/speed, heading, destination and ETA.
- **Data source (15 %):** live AIS = 1, sample = 5.

Bands: 1 Low · 2 Medium · 3 High · 4+ Very high.

A risk score is flagged **low confidence** when uncertainty is 3 or more, or when the models disagree on wind by 12 kn or more.

### Limits, stated plainly

- **Terrestrial AIS only:** the free sources rely on shore receivers, so ships mid-ocean show their last coastal fix. The uncertainty score and error circle exist for exactly this reason. Satellite AIS (paid: VesselFinder, Kpler/MarineTraffic, Datalastic) fixes it; only `scripts/fetch-ais.mjs` would change.
- **Projected route:** the route ahead is projected from current course and speed, not the voyage plan.
- **Typical cargo:** cargo classes describe each operator's typical trade, not voyage manifests.
- **Free-tier weather:** Open-Meteo's free tier is for non-commercial use. A commercial project needs a paid Open-Meteo plan; the API is identical.
- **Best-effort scheduling:** GitHub runs scheduled workflows best-effort (often every 10–20 min) and pauses them after 60 days without repo activity. A push or a manual run re-enables them.
- **Screening tool:** this doesn't replace weather routing or the master's judgement.

## Run locally

```
cd site && python3 -m http.server 8000                   # open http://localhost:8000
node scripts/fetch-ais.mjs                                # refresh positions (Node 22+)
node scripts/fetch-weather.mjs                            # refresh route weather
```

Data: AIS: Open Waters AIS (contains information from the Open Waters AIS volunteer database), Fintraffic / digitraffic.fi (CC BY 4.0) · Weather © Open-Meteo (CC BY 4.0; ECMWF, NOAA, DWD models) · Base map © Esri, GEBCO, NOAA, National Geographic, Garmin, HERE.
