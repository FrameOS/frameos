# Scene store TODO — scenes the store does not have

Ideas for practical scenes the store at [scenes.frameos.net](https://scenes.frameos.net) doesn't have yet.
Priority: lower than the platform work, not parked.
Focus: glanceable, high-contrast, low-refresh content that plays to e-ink strengths (always-on, no glow, readable in sunlight). Cadence notes assume typical e-ink refresh budgets (Spectra 6 ≈ minutes, faster B/W panels ≈ seconds).

Already covered (don't duplicate): photo slideshows (Google Photos, Immich, PhotoPrism, SD card, Unsplash, Wikimedia, URL), curated art galleries, monthly calendar, iCal agenda, weather, chart, GitHub stars, XKCD, counter, message board, Ken Burns, RTSP webcam, MiniGPT, OpenAI image, haiku of the hour, bird field journal, visited world map, DVD logo bounce, word clock, big typographic clock, analog clock face, year progress / memento mori, chess puzzle of the day, touch test, Spotify (the Spotify remote sample: what plays, with controls), countdowns and birthdays, a week planner, on this day, word of the day, sun and moon, to-do lists (its own, Todoist, Google Tasks), daily chores, Home Assistant and Homey remotes, the frame's own room climate, electricity prices (Europe), transit departures (Boston, London, Norway, any GTFS-Realtime feed), flights above, stocks with crypto and currencies, sudoku, Formula 1, Strava, Hacker News. `repo/scenes/samples` is the whole list: look there first. Photo albums are not a store scene: the Photos library builds one per album (`docs/photo-album-scene.json`).

Legend: **S** = simple (one HTTP source + layout), **M** = medium (auth / multiple sources / state), **L** = larger (protocol work, new app, or heavy layout).

## Clocks & time


## Daily briefing

- [ ] **Morning dashboard** — one curated screen: date, weather now + today, next 3 calendar events, a todo list, sunrise/sunset. The single most-requested e-ink use case; a designed layout rather than a DIY split-screen assembly. **M**
- [ ] **News headlines (RSS)** — top N headlines from any RSS/Atom feeds, newspaper-style typography. Refresh every 30–60 min. **S**
- [ ] **Front page, retro newspaper** — aggregated feeds typeset like a broadsheet: masthead, columns, one dithered lead image. E-ink looks *exactly* like newsprint; lean into it. Refresh a few times a day. **L**
- [ ] **Quote of the day** — curated quote, big serif type, attribution. Optional themes (stoic, literary, humorous). Refresh daily. **S**
- [ ] **Poem of the day** — from PoetryDB or a bundled anthology; typography-first layout. Refresh daily. **S**

## Nature & sky

- [ ] **Tonight's sky** — visible planets, ISS passes, meteor showers, moon phase (Open-Notify + computed ephemeris). Refresh daily. **M**
- [ ] **Tide table** — next high/low tides as a smooth curve with "now" marker (NOAA / WorldTides / Stormglass). Essential for coastal homes; nothing like it in the store. Refresh hourly. **M**
- [ ] **Air quality** — AQI, PM2.5, pollen where available (Open-Meteo air quality API, no key needed). Color-banded gauge that degrades gracefully to grayscale. Refresh hourly. **S**
- [ ] **Pollen & allergy forecast** — per-allergen levels for the week (Open-Meteo / Ambee). Refresh daily. **S**
- [ ] **Garden almanac** — what to sow/plant/harvest this month for your hardiness zone, plus frost warning from the forecast. Refresh daily. **M**
- [ ] **Surf / snow report** — wave height & period or snow depth & fresh cm for a chosen spot (Open-Meteo marine / resort APIs). Refresh a few times a day. **M**
- [ ] **Earthquakes nearby** — recent quakes from the USGS GeoJSON feed on a simple map, magnitude-scaled markers. Refresh hourly. **M**

## Home & family

- [ ] **Family status board** — shared message of the day + today's events per family member + whose-turn chore rotation. Editable from the cloud or a webhook. **L**
- [ ] **Grocery list** — shared shopping list (webhook / cloud state / Bring-style), grouped by aisle. Glance on the way out the door. **M**
- [ ] **Chore wheel** — rotating assignment of household chores by day/week, per person. Pure local state. Refresh daily. **S**
- [ ] **Habit tracker** — streak grid (GitHub-contribution style) per habit; tick via GPIO button, webhook, or cloud. **M**
- [ ] **Meal plan** — this week's dinners from a simple editable list or an .ics feed; tonight's meal large, rest small. Refresh daily. **S**
- [ ] **Recipe of the day** — one recipe with ingredients and steps (TheMealDB or bundled collection); kitchen-friendly big type. Refresh daily. **S**
- [ ] **Package tracker** — status of inbound parcels (AfterShip / 17track / carrier APIs), one line each with progress bar. Refresh hourly. **M**

## Smart home & homelab

- [ ] **Indoor climate** — temperature / humidity / CO₂ per room from MQTT or HA, with 24 h sparklines (the frame's own room is the Room climate sample). Refresh every few minutes. **M**
- [ ] **Solar & battery** — PV production today, battery %, grid import/export as a flow diagram (HA / SolarEdge / Fronius APIs). Refresh every 5–15 min. **M**
- [ ] **Network status** — WAN up/down, ping/jitter, last speedtest, Pi-hole blocked-today. Refresh every 5 min. **M**
- [ ] **Homelab monitor** — Uptime Kuma / Prometheus summary: services up, disk fill, last backup age. A "wall of green" you glance at. Refresh every 5 min. **M**
- [ ] **3D printer status** — job name, progress %, ETA, nozzle/bed temps from OctoPrint or Moonraker; layer-cam thumbnail optional. Refresh per minute while printing. **M**

## Transport & out-the-door

- [ ] **Commute ETA** — current drive time to work/school with traffic (OSRM + traffic provider, or Google/HERE), colored vs. baseline. Refresh every 5 min in the morning window. **M**
- [ ] **Fuel prices nearby** — cheapest stations around you (Tankerkönig DE, fuel APIs elsewhere). Refresh a few times a day. **M**

## Learning & play

- [ ] **Language flashcard** — word or phrase of the hour in the target language with translation and example; spaced-repetition-ish rotation from a bundled deck or CSV URL. **M**
- [ ] **Trivia / fact of the day** — Numbers API / Open Trivia DB; question at breakfast, answer at dinner (two-phase daily refresh). **S**
- [ ] **Element of the day** — periodic table cell blown up large: symbol, properties, one fun fact. Nerdy, gorgeous in type. Refresh daily. **S**

## Sports & leisure

- [ ] **My team's fixtures & scores** — last result + next match + league position for a chosen club (football-data.org, TheSportsDB). Refresh hourly, per-minute on match day. **M**
- [ ] **Now playing** — current Sonos / last.fm track with heavily dithered album art (Spotify: the Spotify remote sample). Only sensible on fast-refresh panels; document that constraint. **M**
- [ ] **Reading tracker** — current book cover, % progress, pace vs. goal (Hardcover API / manual state). Refresh daily. **M**

## Notes for implementation

- When a scene ships to the store, delete its line here and add it to "Already covered" above. `cloud/apps/auth-web/evals/build-todo-scenes.ts` builds scenes straight from this list.
- Anything marked **S** is a good "community first PR" candidate — one data app + one layout.
- Prefer keyless public APIs (Open-Meteo family, USGS, Wikipedia, CoinGecko, Lichess, PoetryDB) so scenes work out of the box.
- Scenes with per-minute cadence (transit, now playing, big clock) should state panel expectations in their description — Spectra 6 owners shouldn't install them expecting minute refreshes.
- Several ideas (family board, grocery list, habit tracker) want shared writable state → good drivers for cloud scene-state / webhook features.
