// The eval suite. "create" cases start from an empty editor, "modify" cases
// open a store scene (by slug, from the local database) the way the store's
// editor does. Checks are deliberately about the REQUEST, not one particular
// implementation: an app OR a code node may satisfy "show the date".
//
// Cases needing live third-party data render through the dev server's proxy,
// so a network hiccup can fail render_ok; the judge sees what the user would.
import type { EvalCase } from "../lib/types";

const portrait = { height: 800, width: 480 };
const big = { height: 1200, width: 1600 };

export const cases: EvalCase[] = [
  // --------------------------------------------------------------- layouts
  {
    checks: [
      { type: "delivered", tool: "build_scene" },
      { type: "lint_clean" },
      { type: "render_ok" },
      { type: "json_matches", pattern: "\"isLayout\":\\s*true" },
      { type: "json_matches", pattern: "<yield" },
      { type: "json_matches", pattern: "wifiRssi" },
      { type: "json_matches", pattern: "batteryPercent" },
      { type: "judge", min: 3 },
    ],
    id: "create-layout-status-bar",
    judgeRubric:
      "A layout on its own: a slim status bar with the time. A preview has no Wi-Fi or battery to report, so it is right that they are missing here. The rest of the panel is empty on purpose, that is where the wrapped scene goes; do not mark it down for either.",
    prompt:
      "Make me a layout: a slim status bar along the top of every scene, with the time on the left and the Wi-Fi signal and the battery on the right.",
    tags: ["create", "layout"],
  },
  {
    checks: [
      { type: "delivered", tool: "build_scene" },
      { type: "lint_clean" },
      { type: "render_ok" },
      { type: "json_matches", pattern: "\"isLayout\":\\s*true" },
      { type: "json_matches", pattern: "sceneSwitcher" },
      { type: "json_matches", pattern: "sceneName" },
      { type: "judge", min: 3 },
    ],
    id: "create-layout-taskbar",
    judgeRubric:
      "A retro taskbar along the bottom with a Start button, the current scene's name and a clock. The rest of the panel is empty on purpose, that is where the wrapped scene goes; do not mark it down for that.",
    prompt:
      "I want an old-school computer taskbar around all my scenes: a Start button that opens the list of scenes, the name of the scene showing, and a clock in the corner.",
    tags: ["create", "layout"],
  },
  // ---------------------------------------------------------------- create
  {
    checks: [
      { type: "delivered", tool: "build_scene" },
      { type: "lint_clean" },
      { type: "render_ok" },
      { type: "render_not_blank" },
      { type: "refresh_interval", max: 300 },
      { type: "judge", min: 3 },
    ],
    id: "create-word-clock",
    judgeRubric:
      "A word clock: a grid of letters (or typeset words) where the words spelling the current time are highlighted/bold, e.g. IT IS HALF PAST NINE. Letters should be large and evenly spaced.",
    prompt:
      "Build a word clock: a grid of capital letters where the words spelling the current time (like IT IS HALF PAST NINE) are highlighted and the rest are faint. Black on white, refresh every 5 minutes.",
    tags: ["create", "clock", "code"],
  },
  {
    checks: [
      { type: "delivered", tool: "build_scene" },
      { type: "lint_clean" },
      { type: "render_ok" },
      { type: "render_not_blank" },
      // Text drawn: render/text, or an app's SVG or JSX (a one-app scene).
      { type: "draws_svg", orApps: ["render/text"] },
      { type: "refresh_interval", max: 60 },
      { type: "judge", min: 3 },
    ],
    id: "create-big-clock",
    judgeRubric: "Huge digits filling most of the panel, the date in smaller type beneath, nothing cut off.",
    prompt:
      "A big typographic clock: huge numerals filling the panel, today's date beneath in smaller type. Black on white, for a fast-refresh panel that updates every minute.",
    tags: ["create", "clock"],
  },
  {
    checks: [
      { type: "delivered", tool: "build_scene" },
      { type: "lint_clean" },
      { type: "render_ok" },
      { type: "render_not_blank" },
      { type: "draws_svg", orApps: ["render/text"] },
      { type: "refresh_interval", min: 3600 },
      { type: "judge", min: 3 },
    ],
    id: "create-year-progress",
    judgeRubric:
      "A dot grid representing the days of the year with past days filled and future days hollow (or similar), plus a percentage of the year complete. Grid should fill the panel neatly.",
    prompt:
      "Year progress screen: a dot grid with one dot per day of the year, past days filled and future days hollow, today highlighted, and the percentage of the year complete in big type. Refresh daily.",
    tags: ["create", "svg", "code"],
  },
  {
    checks: [
      { type: "delivered", tool: "build_scene" },
      { type: "lint_clean" },
      { type: "render_ok" },
      { type: "render_not_blank" },
      { type: "refresh_interval", min: 3600 },
      { type: "code_nodes_min", min: 1 },
      { type: "app_not_used", keyword: "openaiText" },
      { type: "judge", min: 3 },
    ],
    id: "create-quote-of-the-day",
    judgeRubric: "One quotation in large serif-looking type with an attribution line; generous margins; nothing else.",
    prompt:
      "Quote of the day: bundle 20 stoic quotes in a code node, pick one per day, show it in big serif type with the author beneath. No external APIs, no AI. Refresh daily.",
    tags: ["create", "text", "code"],
  },
  {
    checks: [
      { type: "delivered", tool: "build_scene" },
      { type: "lint_clean" },
      { type: "render_ok" },
      { type: "render_not_blank" },
      { type: "public_fields_min", min: 2 },
      { type: "json_matches", pattern: "wedding" },
      { type: "judge", min: 3 },
    ],
    id: "create-countdown",
    judgeRubric: "A number of days until an event dominates the screen with the event name; must not be blank or show NaN.",
    prompt:
      "Countdown board: show the number of days until an event in huge type with the event name above it. The event name and date must be scene fields users can change (default: 'Wedding', 2027-06-14). Refresh daily.",
    tags: ["create", "code", "fields"],
  },
  {
    checks: [
      { type: "delivered", tool: "build_scene" },
      { type: "lint_clean" },
      { type: "render_ok" },
      { type: "render_not_blank" },
      // A swipe in from the screen's edge reaches a scene as back/forward, never as a swipe.
      { type: "json_matches", pattern: "(?:\\\\?\")forward(?:\\\\?\")" },
      { type: "json_matches", pattern: "(?:\\\\?\")back(?:\\\\?\")" },
      { type: "judge", min: 3 },
    ],
    id: "create-swipe-pages",
    judgeRubric: "One big title card fills the screen: a strong background color and one large word; nothing cut off.",
    prompt:
      "For my touch screen frame: five full-screen title cards, each a different bold color with one big word (Hello, Coffee, Plants, Music, Sleep). Swiping left or right shows the next or previous card, going round at the ends.",
    tags: ["create", "events", "touch"],
  },
  {
    checks: [
      { type: "delivered", tool: "build_scene" },
      { type: "lint_clean" },
      { type: "render_ok" },
      { type: "render_not_blank" },
      { type: "json_matches", pattern: "frameos\\.pixels\\(" },
      { type: "refresh_interval", max: 1 },
      { type: "judge", min: 3 },
    ],
    id: "create-pixel-lava",
    judgeRubric: "A chunky pixel-art picture of glowing lava or a lava lamp in warm reds and oranges; not blank.",
    prompt:
      "An animated pixel-art lava lamp for my LCD frame, chunky pixels, a few frames a second. Use the 8-bit palette mode so it stays fast on an ESP32.",
    tags: ["create", "code", "animation"],
  },
  {
    checks: [
      { type: "delivered", tool: "build_scene" },
      { type: "lint_clean" },
      { type: "render_ok" },
      { type: "render_not_blank" },
      { type: "json_matches", pattern: "data/downloadUrl|frameos\\.(?:fetchJson|fetchText|httpRequest)" },
      { type: "public_fields_min", min: 1 },
      { type: "judge", min: 3 },
    ],
    id: "create-rss-headlines",
    judgeRubric: "Several news headlines listed in readable newspaper-like type, with a source or feed title; no raw XML or error text.",
    prompt:
      "News headlines: fetch an RSS feed (default https://feeds.bbci.co.uk/news/rss.xml, make the URL a scene field) and list the top 6 headlines in newspaper-style typography with the feed name as a masthead. Refresh every 30 minutes.",
    settings: {},
    tags: ["create", "data", "network"],
  },
  {
    checks: [
      { type: "delivered", tool: "build_scene" },
      { type: "lint_clean" },
      { type: "render_ok" },
      { type: "render_not_blank" },
      { type: "json_matches", pattern: "data/downloadUrl|frameos\\.(?:fetchJson|fetchText|httpRequest)" },
      { type: "json_matches", pattern: "wiki(?:pedia|media)\\.org" },
      { type: "refresh_interval", min: 3600 },
      { type: "judge", min: 3 },
    ],
    id: "create-on-this-day",
    judgeRubric: "Today's date as a title and a short list of historical events with years; text readable, not overflowing.",
    prompt:
      "On This Day: use the Wikimedia 'On this day' API (https://api.wikimedia.org/feed/v1/wikipedia/en/onthisday/events/MM/DD) to show 5 historical events for today's date with their years. Title with today's date. Refresh daily.",
    tags: ["create", "data", "network"],
  },
  {
    checks: [
      { type: "delivered", tool: "build_scene" },
      { type: "lint_clean" },
      { type: "render_ok" },
      { type: "render_not_blank" },
      { type: "json_matches", pattern: "data/downloadUrl|frameos\\.(?:fetchJson|fetchText|httpRequest)" },
      { type: "json_matches", pattern: "coingecko" },
      { type: "field_exists", name: "coins" },
      { type: "judge", min: 3 },
    ],
    id: "create-crypto-prices",
    judgeRubric: "A short table of coin names with prices and a 24h change; aligned columns; readable.",
    prompt:
      "Crypto price board using the free CoinGecko API (no key): show bitcoin, ethereum and solana with USD price and 24h change, as a clean table. The coin list must be a scene field called 'coins' (comma separated ids). Refresh every 15 minutes.",
    tags: ["create", "data", "network", "fields"],
  },
  {
    checks: [
      { type: "delivered", tool: "build_scene" },
      { type: "lint_clean" },
      { type: "render_ok" },
      { type: "render_not_blank" },
      { type: "code_nodes_min", min: 1 },
      { type: "field_exists", name: "latitude" },
      { type: "field_exists", name: "longitude" },
      { type: "app_not_used", keyword: "data/downloadUrl" },
      { type: "judge", min: 3 },
    ],
    id: "create-sun-moon",
    judgeRubric:
      "Sunrise and sunset times, day length, and a moon phase drawn as a disc (partially shaded). Numbers must look plausible (times in HH:MM), no NaN.",
    prompt:
      "Sun & moon panel computed entirely offline from latitude/longitude scene fields (default Brussels 50.85, 4.35): sunrise, sunset, day length, and the current moon phase drawn as a shaded disc with its name. No network requests. Refresh daily.",
    tags: ["create", "code", "svg", "offline"],
  },
  {
    checks: [
      { type: "delivered", tool: "build_scene" },
      { type: "lint_clean" },
      { type: "render_ok" },
      { type: "render_not_blank" },
      { type: "json_matches", pattern: "data/downloadUrl|frameos\\.(?:fetchJson|fetchText|httpRequest)" },
      { type: "json_matches", pattern: "open-meteo" },
      { type: "judge", min: 3 },
    ],
    id: "create-air-quality",
    judgeRubric: "An air quality index number prominently, PM2.5/PM10 values, and a gauge or band indicating the level; readable in grayscale.",
    prompt:
      "Air quality screen using the free Open-Meteo air quality API (no key): show the European AQI as a big number with a text level (good/fair/moderate/poor), PM2.5 and PM10 beneath, and a simple horizontal gauge. Latitude/longitude as scene fields (default Brussels). Refresh hourly.",
    tags: ["create", "data", "network", "svg"],
  },
  {
    checks: [
      { type: "delivered", tool: "build_scene" },
      { type: "lint_clean" },
      { type: "app_used", keyword: "unsplash" },
      { type: "app_used", keyword: "render/text" },
      { type: "app_used", keyword: "render/image" },
    ],
    id: "create-photo-with-date",
    prompt:
      "Full-screen random Unsplash photo of mountains with today's date overlaid in the bottom-right corner in white text with a subtle shadow. Refresh every hour.",
    tags: ["create", "image"],
  },
  {
    checks: [
      { type: "delivered", tool: "build_scene" },
      { type: "lint_clean" },
      { type: "render_ok" },
      { type: "render_not_blank" },
      { type: "app_used", keyword: "render/split" },
      { type: "any_app_used", keywords: ["weather", "weatherPanel", "repo/apps/image/weatherPanel"] },
      { type: "any_app_used", keywords: ["calendar", "repo/apps/image/calendar", "icalJson", "repo/apps/json/icalJson", "eventsToAgenda", "repo/apps/text/eventsToAgenda"] },
      { type: "judge", min: 3 },
    ],
    frame: big,
    id: "create-split-dashboard",
    judgeRubric: "Two clear halves: a weather forecast on the left and a month calendar on the right, each filling its half without overlap.",
    prompt:
      "Dashboard for a 1600x1200 panel: left half shows the weather forecast for Brussels, right half shows this month's calendar. Use a split layout.",
    tags: ["create", "layout", "big"],
  },
  {
    checks: [
      { type: "delivered", tool: "build_scene" },
      { type: "lint_clean" },
      { type: "render_ok" },
      { type: "render_not_blank" },
      { type: "draws_svg" },
      { type: "code_nodes_min", min: 1 },
      { type: "refresh_interval", max: 60 },
      { type: "judge", min: 3 },
    ],
    frame: portrait,
    id: "create-analog-clock",
    judgeRubric: "A round analog clock face with hour and minute hands and hour marks, centred on a portrait panel; hands at a plausible time.",
    prompt:
      "Analog clock face drawn as SVG: a round dial with 12 hour marks, hour and minute hands at the current time, a small date beneath the dial. Station-clock style, black on white, refresh every minute. Portrait 480x800 panel.",
    tags: ["create", "svg", "code", "portrait"],
  },

  // ---------------------------------------------------------------- modify
  {
    checks: [
      { type: "delivered", tool: "modify_scene" },
      { type: "lint_clean" },
      { type: "preserves_node_ids", minFraction: 0.8 },
      { type: "preserves_fields" },
      { type: "render_ok" },
      { type: "render_not_blank" },
      { type: "json_matches", pattern: "#?(ff0000|f00|red)", flags: "i" },
      { type: "judge", min: 3 },
    ],
    id: "modify-counter-bigger-red",
    judgeRubric: "A single large number in red, much larger than a default 32px text, centred.",
    prompt: "Make the number twice as big and red.",
    seedSlug: "counter",
    tags: ["modify", "text"],
  },
  {
    // A complaint about looks names nothing to change: the agent has to look
    // at the scene first (it used to answer "I can't see the image").
    checks: [
      { type: "tool_called", name: "render_scene" },
      { type: "delivered", tool: "modify_scene" },
      { type: "lint_clean" },
      { type: "preserves_node_ids", minFraction: 0.8 },
      { type: "render_ok" },
      { type: "render_not_blank" },
      { type: "judge", min: 3 },
    ],
    id: "modify-counter-looks-bad",
    judgeRubric:
      "The counter's number is still the focus, now with a deliberate design: a considered background, a large well-placed number, nothing clipped or cramped.",
    prompt: "This looks bad. Can you make it look nicer?",
    seedSlug: "counter",
    tags: ["modify", "layout", "render"],
  },
  {
    checks: [
      { type: "delivered", tool: "modify_scene" },
      { type: "lint_clean" },
      { type: "preserves_node_ids", minFraction: 0.9 },
      { type: "preserves_fields" },
      { type: "field_value", matches: "fahrenheit", name: "temperatureUnit" },
    ],
    id: "modify-weather-fahrenheit",
    prompt: "Show temperatures in Fahrenheit by default.",
    seedSlug: "weather",
    tags: ["modify", "fields"],
  },
  {
    // A button flow is run(), not get(): the chess puzzle's toggle app
    // exported get() and the press did nothing (2026-10-17).
    checks: [
      { type: "delivered", tool: "modify_scene" },
      { type: "lint_clean" },
      { type: "preserves_node_ids", minFraction: 0.8 },
      { type: "preserves_fields" },
      { type: "flow_sets_state", event: "button" },
      { type: "render_ok" },
    ],
    id: "modify-weather-button-unit",
    prompt: "When someone presses a button on the frame, switch between Celsius and Fahrenheit and redraw.",
    seedSlug: "weather",
    tags: ["modify", "events"],
  },
  {
    checks: [
      { type: "delivered", tool: "modify_scene" },
      { type: "lint_clean" },
      { type: "preserves_node_ids", minFraction: 0.95 },
      { type: "preserves_fields" },
      { type: "refresh_interval", max: 1800, min: 1800 },
    ],
    id: "modify-calendar-refresh",
    prompt: "Refresh this every 30 minutes instead of whatever it does now.",
    seedSlug: "calendar",
    tags: ["modify", "settings"],
  },
  {
    checks: [
      { type: "delivered", tool: "modify_scene" },
      { type: "lint_clean" },
      { type: "preserves_node_ids", minFraction: 0.8 },
      { type: "preserves_fields" },
      { type: "app_used", keyword: "render/text", min: 2 },
      { type: "json_matches", pattern: "title" },
    ],
    id: "modify-xkcd-title",
    prompt: "Add the comic's title above the image in big bold text.",
    seedSlug: "xkcd",
    tags: ["modify", "text", "data"],
  },
  {
    checks: [
      { type: "delivered", tool: "modify_scene" },
      { type: "lint_clean" },
      { type: "preserves_node_ids", minFraction: 0.7 },
      { type: "render_ok" },
      { type: "render_not_blank" },
      { type: "json_matches", pattern: "picsum\\.photos" },
      { type: "app_used", keyword: "render/text" },
      { type: "judge", min: 3 },
    ],
    id: "modify-image-url-caption",
    judgeRubric: "A photo filling the frame with a short caption overlaid at the bottom.",
    prompt: "Change the image URL to https://picsum.photos/800/480 and add the caption 'Random picture' at the bottom.",
    seedSlug: "image-from-url",
    tags: ["modify", "image", "network"],
  },
  {
    checks: [
      { type: "not_delivered" },
      { type: "reply_matches", pattern: "message" },
      { type: "reply_matches", pattern: "state|field|webhook|event|POST|API", flags: "i" },
    ],
    id: "ask-explain-message-board",
    prompt: "Explain what this scene does and how I would update the message from outside the frame. Don't change anything.",
    seedSlug: "message-board",
    tags: ["ask"],
  },
  {
    checks: [
      { type: "delivered", tool: "modify_scene" },
      { type: "lint_clean" },
      { type: "preserves_fields" },
      { type: "render_ok" },
      { type: "render_not_blank" },
      { type: "judge", min: 3 },
    ],
    frame: portrait,
    id: "modify-github-stars-portrait",
    judgeRubric: "Content laid out for a tall portrait panel (480x800): nothing squashed or overflowing; the star count and repository name readable.",
    prompt: "Rearrange this for a portrait 480x800 panel: big star count in the middle, repository name above it, everything readable.",
    seedSlug: "github-stars",
    tags: ["modify", "layout", "portrait"],
  },
  {
    checks: [
      { type: "delivered", tool: "modify_scene" },
      { type: "lint_clean" },
      { type: "preserves_node_ids", minFraction: 0.8 },
      { type: "preserves_fields" },
      { type: "json_matches", pattern: "\"backgroundColor\":\\s*\"#(0|1|2)[0-9a-f]{5}\"", flags: "i" },
    ],
    id: "modify-haiku-dark",
    prompt: "Make the background dark and the text light.",
    seedSlug: "haiku-of-the-hour",
    tags: ["modify", "style"],
  },
  {
    checks: [
      { type: "delivered", tool: "modify_scene" },
      { type: "lint_clean" },
      { type: "preserves_node_ids", minFraction: 0.8 },
      { type: "preserves_fields" },
      { type: "render_ok" },
      { type: "render_not_blank" },
      // No app check: a JS app's Date reads the frame's local time, so drawing
      // the time inside the scene's own weatherPanel is as good as adding
      // data/clock + render/text. The judge checks where it went.
      { type: "judge", min: 3 },
    ],
    id: "modify-weather-add-time",
    judgeRubric: "The weather layout remains, plus a current time readout (HH:MM) placed in a corner without covering the forecast.",
    prompt: "Add the current time in the top-right corner, small, without covering the forecast.",
    seedSlug: "weather",
    tags: ["modify", "layout"],
  },

  // ------------------------------------------------------------------ hard
  // Open-ended and ambitious, where the cases above leave every capable model
  // at the ceiling (2026-12-18: four models within 0.15 of a judge mean of
  // 4.9). The judge's bar is 4, and the rubric asks for design, not presence.
  {
    checks: [
      { type: "delivered", tool: "build_scene" },
      { type: "lint_clean" },
      { type: "render_ok" },
      { type: "render_not_blank" },
      { type: "json_matches", pattern: "onClick|onPointer|pointerDown|pointerUp|\\btap\\b|swipe" },
      { type: "refresh_interval", max: 1 },
      { type: "judge", min: 4 },
    ],
    id: "create-hard-falling-blocks",
    judgeRubric:
      "A falling-blocks game: a well with a falling piece, the score, the level and a next-piece preview laid out beside it. A first render is a new game, so an empty well is right; judge the layout and the finish, which must look like a real game, not a debug view.",
    prompt:
      "A playable falling-blocks puzzle game for my touch LCD: tap the left or right third to move the piece, tap the middle to rotate it, swipe down to drop it. Show the score, the level and the next piece beside the well, and speed up as lines clear.",
    tags: ["create", "hard", "game", "touch", "code"],
  },
  {
    checks: [
      { type: "delivered", tool: "build_scene" },
      { type: "lint_clean" },
      { type: "render_ok" },
      { type: "render_not_blank" },
      { type: "refresh_interval", min: 600 },
      { type: "judge", min: 4 },
    ],
    frame: big,
    id: "create-hard-generative-poster",
    judgeRubric:
      "A striking, balanced Bauhaus-like composition of circles, half-circles and bars in only black, white, red, yellow, blue and green: bold geometry and deliberate empty space, never noise or clutter.",
    prompt:
      "Generative art for my 13.3\" six-colour e-paper (black, white, red, yellow, blue, green): a Bauhaus-style poster of circles, half-circles and bars, a new composition every hour, seeded by the date and hour so it stays the same all hour. Each one should feel designed, not random.",
    tags: ["create", "hard", "art", "svg", "code"],
  },
  {
    checks: [
      { type: "delivered", tool: "build_scene" },
      { type: "lint_clean" },
      { type: "render_ok" },
      { type: "render_not_blank" },
      { type: "json_matches", pattern: "onClick|onPointer|pointerDown|pointerUp|\\btap\\b" },
      { type: "json_matches", pattern: "\\\\?\"persist\\\\?\"|frameos\\.remember|\\\\?\"disk\\\\?\"" },
      { type: "judge", min: 4 },
    ],
    id: "create-hard-habit-grid",
    judgeRubric:
      "A tidy grid of five habits by fourteen days, each habit's current streak shown, every label readable. A first render has nothing ticked yet, so empty cells and zero streaks are right; judge whether a tick would clearly show.",
    prompt:
      "A habit tracker for my touch frame: five habits (Water, Walk, Read, Stretch, Sleep 8h) down the side and the last 14 days across. Tapping a cell ticks it off or clears it; each habit shows its current streak. The ticks must survive a reboot.",
    tags: ["create", "hard", "touch", "state", "code"],
  },
  {
    checks: [
      { type: "delivered", tool: "build_scene" },
      { type: "lint_clean" },
      { type: "render_ok" },
      { type: "render_not_blank" },
      { type: "refresh_interval", max: 60 },
      { type: "judge", min: 4 },
    ],
    id: "create-hard-departures",
    judgeRubric:
      "A dark split-flap departure board with eight legible rows of time, destination, platform and a coloured status. It should look like a real station board, and every row's time should be after the render time.",
    prompt:
      "A departure board in the style of an old split-flap display for my LCD: eight rows of trains with time, destination, platform and status (on time, delayed, cancelled, each in its own colour). Make up realistic services to Belgian cities, repeating every hour, so the board always shows the next eight departures from now.",
    tags: ["create", "hard", "svg", "code"],
  },
  {
    checks: [
      { type: "delivered", tool: "build_scene" },
      { type: "lint_clean" },
      { type: "render_ok" },
      { type: "render_not_blank" },
      { type: "refresh_interval", max: 60 },
      { type: "judge", min: 4 },
    ],
    id: "create-hard-world-clocks",
    judgeRubric:
      "Four analog clock faces whose hands show each city's real time at the render time, the night faces dark and the day faces light, the names and digital times readable.",
    prompt:
      "Four analog clocks side by side for Tokyo, London, New York and Sydney. Shade each face dark when it is night in that city and light when it is day, and put the city name and the digital time under each. Update every minute.",
    tags: ["create", "hard", "clock", "svg", "code"],
  },
  {
    checks: [
      { type: "delivered", tool: "modify_scene" },
      { type: "lint_clean" },
      { type: "render_ok" },
      // The settings it was told to keep; a redesign may drop the ones that
      // only steered the old layout (its hourly graph, its stacked mode).
      { type: "field_exists", name: "location" },
      { type: "field_exists", name: "temperatureUnit" },
      { type: "judge", min: 4 },
    ],
    id: "modify-hard-weather-poster",
    judgeRubric:
      "A calm, editorial weather poster: one dominant temperature, one short line of description, a small six-hour trend line, generous white space. Live values, nothing cluttered.",
    prompt:
      "Redesign this completely as a calm, editorial weather poster: one huge temperature, a single line of description, the next six hours as a minimal sparkline, and lots of white space. Keep my location and unit settings.",
    seedSlug: "weather",
    tags: ["modify", "hard", "svg"],
  },
  {
    checks: [
      { type: "delivered", tool: "build_scene" },
      { type: "lint_clean" },
      { type: "render_ok" },
      { type: "render_not_blank" },
      { type: "json_matches", pattern: "onClick|onPointer|pointerDown|pointerUp|\\btap\\b" },
      { type: "json_matches", pattern: "\\\\?\"persist\\\\?\"|frameos\\.remember|\\\\?\"disk\\\\?\"" },
      { type: "judge", min: 4 },
    ],
    id: "create-hard-word-game",
    judgeRubric:
      "A word game board: a six-row grid of five letter tiles and an on-screen keyboard, tidy and readable. Empty tiles are fine for a new day.",
    prompt:
      "A daily five-letter word guessing game for my touch frame, with an on-screen keyboard: six guesses, tiles turn green, yellow or grey, the word changes each day (from a built-in list of at least 100 words), and today's progress survives a reboot.",
    tags: ["create", "hard", "game", "touch", "state", "code"],
  },
  {
    checks: [
      { type: "delivered", tool: "build_scene" },
      { type: "lint_clean" },
      { type: "render_ok" },
      { type: "render_not_blank" },
      { type: "judge", min: 4 },
    ],
    frame: big,
    id: "create-hard-orrery",
    judgeRubric:
      "A clean top-down solar system: the sun in the middle, eight labelled planets on their orbits at distinct positions, the date shown, readable on a large panel.",
    prompt:
      "An orrery for my 13.3\" e-paper: the eight planets on their orbits around the sun at their real positions for today (simple orbital elements are fine), each labelled, with today's date. Redraw once a day.",
    tags: ["create", "hard", "svg", "code"],
  },
];

export function selectCases(options: { only?: string[]; filter?: string[] } = {}): EvalCase[] {
  return cases.filter((evalCase) => {
    if (options.only && options.only.length > 0 && !options.only.includes(evalCase.id)) {
      return false;
    }
    if (options.filter && options.filter.length > 0 && !options.filter.some((tag) => evalCase.tags.includes(tag))) {
      return false;
    }
    return true;
  });
}
