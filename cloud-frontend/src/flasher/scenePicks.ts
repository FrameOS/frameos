// Two of the flasher's sets of scenes, chosen by hand: "Real Applications" and
// "Best for <board>" (standalone.ts presetPicks). Samples by folder name, in
// the order they are tried; flasher-standalone.test.ts checks that each is one
// the flasher offers.

/** Apps with something to do in them, that work once the frame is on Wi-Fi. Not
 * here: demos, what only shows something, what does nothing before it is given
 * an account or a hub (Todoist, Philips Hue), and the players that need a
 * speaker, which most boards do not have. */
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
