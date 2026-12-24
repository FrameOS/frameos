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
 * hub or a speaker. In no "Best for <board>", which ticks what works at once. */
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
  'Text memos',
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

/** Layout scene ids, the made-for-a-device ones first. */
const TABLE_OF_CONTENTS = 'layout-contents'
const POCKET_APPS = 'layout-reterminal-sticky'
const RETERMINAL = 'layout-reterminal'
const TOP_BAR = 'layout-top-bar'
const FRONT_PAGE = 'layout-front-page'

/** The layout a set starts with: the first here the board can wear. "Best for
 * <board>" has every layout made for its board, "Everything" every layout
 * (standalone.ts presetLayoutPicks). */
export const PRESET_LAYOUTS: Record<'apps' | 'starter' | 'interactive' | 'paper' | 'store', string[]> = {
  apps: [POCKET_APPS, RETERMINAL, TOP_BAR],
  starter: [POCKET_APPS, RETERMINAL],
  interactive: [POCKET_APPS, RETERMINAL, TOP_BAR],
  paper: [TABLE_OF_CONTENTS, POCKET_APPS, RETERMINAL, FRONT_PAGE],
  // The Scene store alone: a reTerminal keeps its own look.
  store: [RETERMINAL],
}

/** Boards whose glass is round or too small to give a strip of it to a bar:
 * no set starts them on a layout that is not made for them. */
export const NO_BAR_BOARDS = [
  'waveshare_esp32_s3_touch_amoled_1_75',
  'waveshare_esp32_s3_touch_amoled_2_06',
  'elecrow_crowpanel_watch_2in01',
  'elecrow_crowpanel_rotary_1in46',
  'elecrow_crowpanel_advance_2in8',
]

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

export interface BoardPicks {
  /** What the preset calls the board: "Best for Sticky". */
  shortName: string
  /** What it ticks after the real apps. */
  scenes: string[]
}

/** The boards with a preset of their own, by hardware preset. */
export const BEST_FOR_BOARD: Partial<Record<string, BoardPicks>> = {
  // The Sticky has an accelerometer, the X4 Pro none.
  seeed_reterminal_sticky: { shortName: 'Sticky', scenes: [...MOTION_SCENES, ...HANDHELD_PAPER_SCENES] },
  xteink_x4_pro: { shortName: 'X4 Pro', scenes: HANDHELD_PAPER_SCENES },
}
