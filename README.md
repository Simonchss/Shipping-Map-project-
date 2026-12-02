# Wind Fleet Live

**Live site:** https://simonchss.github.io/Shipping-Map-project-/

A public, live map of 14 wind-powered merchant ships (sailing cargo ships, wing-sail and rotor-sail vessels). It shows AIS positions, a 72-hour three-model weather forecast along each ship's route, wind, wave and current layers on the map, and a transparent **risk** and **position-uncertainty** score for every vessel.

Free to run: GitHub Pages hosts it, GitHub Actions updates it, Open Waters AIS and Fintraffic Digitraffic supply AIS (no keys needed), and Open-Meteo supplies weather. There's no server to maintain.

## How it works

```
GitHub Actions (every ~10 min)                          Visitor's browser
 ├─ scripts/fetch-ais.mjs                                ├─ data/fleet.json, positions.json, weather.json
 │   Open Waters stream (120 s) + Fintraffic REST         ├─ scores risk + uncertainty (scoring.js)
 │   merges with the last deployed positions.json        ├─ map layers for the visible area: wind,
 ├─ scripts/fetch-weather.mjs (every ~3 h)               │   waves, currents (Open-Meteo, 0–72 h scrubber)
 │   72 h route forecast per ship: ECMWF + GFS + ICON     └─ falls back to computing route weather itself
 │   consensus, sea state, currents, visibility             if weather.json is missing or > 6 h old
 └─ deploys site/ to GitHub Pages
```

- **Secrets stay secret.** The aisstream API key lives in a repository secret and never reaches the browser.
- **No data commits.** Positions and weather carry over between runs by reading the currently deployed files, so the repo history isn't flooded.
- **One shared forecast.** Route weather is computed once every 3 h and shared by all visitors. That keeps the site well inside Open-Meteo's free limits. The global models only update every 6 h anyway.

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

## The fleet

Edit `site/data/fleet.json` to change it. Each ship needs:

| Field | Values |
|---|---|
| `mmsi`, `name`, `operator`, `loa` (metres) | identity and size |
| `tech` | `sail`, `wing` or `rotor` (drives the rig filter) |
| `propulsion` | `sail-primary`, `hybrid` or `wind-assisted` |
| `cargo` | `general`, `roro`, `project`, `bulk`, `passenger` or `deck` |

The current list:
- **Sail:** TOWT's Anemos and Artemis, Grain de Sail I and II, Neoline's Neoliner Origin
- **Wing sail:** Canopée
- **Rotor sail (Flettner):** E-Ship 1, Scandlines Copenhagen, Viking Grace, Viking Glory, SC Connector, Chinook Oldendorff, Sea Zhoushan, Berge Neblina

## Using the site

- **Layers menu:** wind field, wave height, ocean currents, ship tracks and position-uncertainty circles, plus the colour legends. Your choices are remembered.
- **Time scrubber / play:** steps the map layers through the next 72 h. For the selected ship, a red marker shows where it will be at that time.
- **Fleet rail:** search, filter by risk level, rig type and status (under way / in port), and sort by risk, wind, last fix or name.
- **Ship detail:** conditions now, the risk and uncertainty breakdowns, and the 72 h forecast table along the route.
- **More menu (⋯):** CSV export of the whole fleet with every score input, and the scoring method.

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
| Visibility | minimum along the route | below 2 nm / 1 nm / 0.5 nm / 200 m |
| Sailing conditions | share of hours with head wind (< 45° off the bow, ≥ 15 kn) or calm (< 6 kn) | 15 / 30 / 50 / 75 %; capped at 5 sail-primary, 3 hybrid, 2 wind-assisted |

**Ship vulnerability** is a weighted mean:

| Factor | Weight | Scores |
|---|---|---|
| Size (LOA) | 40 % | < 30 m = 5 · 30–60 = 4 · 60–100 = 3 · 100–150 = 2 · ≥ 150 = 1 |
| Propulsion | 30 % | sail-primary = 4 · hybrid = 3 · wind-assisted (incl. rotor and wing ships) = 2 |
| Cargo | 30 % | bulk = 2 · palletised general = 2 · ro-ro = 3 · passengers = 4 · high-value project = 5 · deck = 5 |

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
