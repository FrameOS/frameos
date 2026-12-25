// The flasher's sets of scenes chosen by hand: "Real Applications", "E-paper
// dashboards" and "Best for <board>" (standalone.ts presetPicks), and the
// layouts each set starts with. Samples by folder name, in
// the order they are tried; flasher-standalone.test.ts checks that each is one
// the flasher offers.

/** Apps with something to do in them, that work once the frame is on Wi-Fi. Not
 * here: demos and what only shows something. The first part of "Real
 * Applications", and of each "Best for <board>". */
export const REAL_APPS = [
  'Browser',
  'Books',
  'PDF viewer',
  'Files',
  'Calculator',
  'Writing',
  'Handwriting notes',
  'Sketchbook',
  'Pixel art',
  'To-do',
  'Daily chores',
  'Pomodoro',
  'Voice memos',
  'Medication reminder',
  'Weather',
  'Map',
  'Stocks',
  'Formula 1',
  'Hacker News',
  'Bluesky',
  'Upload to frame',
  'Fonts',
  'Code editor',
  'Terminal app',
]

/** The rest of "Real Applications": what is of use once it has an account, a
 * calendar's address, a hub or a speaker, or is told what to fetch. In no "Best for <board>", which has a list of its own. */
export const CONNECTED_APPS = [
  'Plex',
  'Jellyfin',
  'Spotify remote',
  'Internet radio',
  'Mixtape',
  'Philips Hue',
  'Homey remote',
  'WLED',
  'Tado thermostat',
  'Budget for YNAB',
  'Google Tasks',
  'Notion database',
  'Calendar',
  'Text memos',
  'Strava',
  'Garmin',
  'Garmin running',
  'Electricity prices (Europe)',
  'Download to assets',
]

/** "E-paper dashboards": what looks good on a wall with nobody touching it, and
 * shows something before it is set up (the calendars have sample events). Not
 * here: what wants an account or files of one's own, and what needs a glow or
 * a moving hand to look right (Nixie clock, Ticking clock). */
export const DASHBOARD_SCENES = [
  // Every AI gallery.
  'Abstract Architecture',
  'Cuteness Overload',
  'CyberPunk EU',
  'Low Poly Animals',
  'Made in Space',
  'Masterpieces',
  // Pictures.
  'NASA picture of the day',
  'Wikimedia Commons',
  'XKCD',
  'On this day',
  // Weather.
  'Weather',
  'Mega weather',
  'Weather in words',
  'Weather window',
  'Weather horizon',
  'Weather dial',
  'Weather year',
  // Calendars.
  'Agenda',
  'Day agenda',
  'Calendar',
  'Up next',
  'Week planner',
  'Year at a glance',
  'Countdown',
  'Year progress',
  // Clocks.
  'Analog clock face',
  'Flip clock',
  'Word clock',
  'World clock',
  'Sun and moon',
  // The world outside.
  'Map',
  'Visited World Map',
  'Flights Above Me',
  'Formula 1',
  'Stocks',
  'Electricity prices (Europe)',
]

const TABLE_OF_CONTENTS = 'layout-contents'
const POCKET_APPS = 'layout-reterminal-sticky'
const RETERMINAL = 'layout-reterminal'
const FRONT_PAGE = 'layout-front-page'

/** Layouts made for a device that every board can wear all the same: Pocket
 * apps reads the keys off the frame's own event map and sizes itself. */
export const ANY_BOARD_LAYOUTS = [POCKET_APPS]

/** The layout a set starts with: the first here that is made for the board,
 * else the first it can wear. "Best for <board>" has every layout made for its
 * board, "Everything" every layout, with its row's the default on a board that
 * has none of its own (standalone.ts presetLayoutPicks). */
export const PRESET_LAYOUTS: Record<'apps' | 'starter' | 'interactive' | 'paper' | 'everything' | 'store', string[]> = {
  apps: [POCKET_APPS, RETERMINAL],
  starter: [POCKET_APPS, RETERMINAL],
  interactive: [POCKET_APPS, RETERMINAL],
  // Before Pocket apps, which the Sticky and the X4 Pro fall back on while the
  // release written is too old for Table of Contents.
  paper: [TABLE_OF_CONTENTS, RETERMINAL, FRONT_PAGE, POCKET_APPS],
  everything: [POCKET_APPS],
  // The Scene store alone: a reTerminal keeps its own look.
  store: [RETERMINAL],
}

/** Boards with a round glass, which cuts the ends off a bar along the top: no
 * set starts them on a layout that is not made for them. */
export const ROUND_BOARDS = ['waveshare_esp32_s3_touch_amoled_1_75', 'elecrow_crowpanel_rotary_1in46']

// What suits a small touch e-paper held in the hand, beside the real apps.
const HANDHELD_PAPER_SCENES = [
  // Clocks and the weather.
  'Watch faces',
  'Clock',
  'Word clock',
  'World clock',
  'Year progress',
  'Sun and moon',
  'Mega weather',
  'Weather in words',
  'Weather year',
  // Calendars.
  'Agenda',
  'Day agenda',
  'Calendar',
  'Up next',
  // Pictures and things to read.
  'Book highlights',
  'On this day',
  'XKCD',
  'NASA picture of the day',
  'Wikimedia Commons',
  'Image from URL',
  'SD card image',
  'Abstract Architecture',
  'Low Poly Animals',
  // Sound, notes and files.
  'Internet radio',
  'Mixtape',
  'Text memos',
  'Download to assets',
  // Games that wait for a move.
  'Sudoku',
  'Solitaire',
  'Mahjong',
  'Minesweeper',
  'Nonogram',
  'Word guess',
  'Chess puzzle of the day',
  'Checkers',
  'Reversi',
  'Gomoku',
  'Blackjack',
  '2048',
  'Snake',
  'Life counter',
  // Made for fast screens, and they look good here too.
  'DVD Logo Bounce',
  'Pixel toys',
  'Color cycling',
]

// Played by tipping or shaking the frame.
const MOTION_SCENES = ['Spirit level', 'Marble maze', 'Sand', 'Oracle ball']

// Showing the frame's own temperature and humidity (docs/climate.md).
const CLIMATE_SCENES = ['Room climate', 'Climate clock', 'Desk weather station', 'Comfort zone']

export interface BoardPicks {
  /** What the preset calls the board: "Best for Sticky". */
  shortName: string
  /** What it ticks after the real apps. */
  scenes: string[]
}

/** The boards with a preset of their own, by hardware preset. */
export const BEST_FOR_BOARD: Partial<Record<string, BoardPicks>> = {
  // The Sticky has an accelerometer and a climate sensor, the X4 Pro neither.
  seeed_reterminal_sticky: { shortName: 'Sticky', scenes: [...CLIMATE_SCENES, ...MOTION_SCENES, ...HANDHELD_PAPER_SCENES] },
  xteink_x4_pro: { shortName: 'X4 Pro', scenes: HANDHELD_PAPER_SCENES },
}
