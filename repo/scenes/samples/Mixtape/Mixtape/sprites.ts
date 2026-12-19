// The classic skin format (Winamp 2.x .wsz): which bitmaps a skin has, where
// each sprite is in them, and where each element sits in the three windows.
// The numbers are the format's own, as skins are drawn for it (Webamp's
// documentation and its sprite list were the reference; the code is ours).

// A sheet is one bitmap of a skin. `slot` is where it is kept in the atlas
// (one canvas holding every sheet of the skin in use), `w` x `h` its size in
// the format. A skin's own bitmap may be smaller: what it lacks is not drawn.
export type Sheet = { file: string; slot: [number, number]; w: number; h: number }

export const ATLAS_W = 700
export const ATLAS_H = 520

export const SHEETS: Record<string, Sheet> = {
  volume: { file: 'volume', slot: [0, 0], w: 68, h: 433 },
  balance: { file: 'balance', slot: [68, 0], w: 68, h: 433 },
  eqmain: { file: 'eqmain', slot: [136, 0], w: 275, h: 315 },
  main: { file: 'main', slot: [136, 315], w: 275, h: 116 },
  pledit: { file: 'pledit', slot: [411, 0], w: 280, h: 186 },
  shufrep: { file: 'shufrep', slot: [411, 186], w: 92, h: 85 },
  cbuttons: { file: 'cbuttons', slot: [503, 186], w: 136, h: 36 },
  monoster: { file: 'monoster', slot: [639, 186], w: 58, h: 24 },
  text: { file: 'text', slot: [503, 222], w: 155, h: 18 },
  numbers: { file: 'numbers', slot: [503, 240], w: 108, h: 13 },
  playpaus: { file: 'playpaus', slot: [611, 240], w: 42, h: 9 },
  titlebar: { file: 'titlebar', slot: [0, 433], w: 344, h: 87 },
  posbar: { file: 'posbar', slot: [344, 433], w: 307, h: 10 },
}

// Made from viscolor.txt when a skin is put in the atlas: the visualizer's
// background with its dots, the bars' rows, the scope's five colors, the peak.
export const VIS_BG: [number, number] = [503, 253]
export const VIS_BARS: [number, number] = [579, 253]
export const VIS_SCOPE: [number, number] = [581, 253]
export const VIS_PEAK: [number, number] = [583, 253]

// name: [sheet, x, y, w, h]
export type Sprite = [string, number, number, number, number]

export const SPRITES: Record<string, Sprite> = {
  MAIN: ['main', 0, 0, 275, 116],

  TITLE: ['titlebar', 27, 15, 275, 14],
  TITLE_ON: ['titlebar', 27, 0, 275, 14],
  OPTIONS: ['titlebar', 0, 0, 9, 9],
  OPTIONS_DOWN: ['titlebar', 0, 9, 9, 9],
  MINIMIZE: ['titlebar', 9, 0, 9, 9],
  MINIMIZE_DOWN: ['titlebar', 9, 9, 9, 9],
  CLOSE: ['titlebar', 18, 0, 9, 9],
  CLOSE_DOWN: ['titlebar', 18, 9, 9, 9],
  SHADE: ['titlebar', 0, 18, 9, 9],
  SHADE_DOWN: ['titlebar', 9, 18, 9, 9],
  CLUTTER: ['titlebar', 304, 0, 8, 43],

  PREV: ['cbuttons', 0, 0, 23, 18],
  PREV_DOWN: ['cbuttons', 0, 18, 23, 18],
  PLAY: ['cbuttons', 23, 0, 23, 18],
  PLAY_DOWN: ['cbuttons', 23, 18, 23, 18],
  PAUSE: ['cbuttons', 46, 0, 23, 18],
  PAUSE_DOWN: ['cbuttons', 46, 18, 23, 18],
  STOP: ['cbuttons', 69, 0, 23, 18],
  STOP_DOWN: ['cbuttons', 69, 18, 23, 18],
  NEXT: ['cbuttons', 92, 0, 22, 18],
  NEXT_DOWN: ['cbuttons', 92, 18, 22, 18],
  EJECT: ['cbuttons', 114, 0, 22, 16],
  EJECT_DOWN: ['cbuttons', 114, 16, 22, 16],

  STEREO: ['monoster', 0, 12, 29, 12],
  STEREO_ON: ['monoster', 0, 0, 29, 12],
  MONO: ['monoster', 29, 12, 27, 12],
  MONO_ON: ['monoster', 29, 0, 27, 12],

  PLAYING: ['playpaus', 0, 0, 9, 9],
  PAUSED: ['playpaus', 9, 0, 9, 9],
  STOPPED: ['playpaus', 18, 0, 9, 9],
  NOT_WORKING: ['playpaus', 36, 0, 3, 9],
  WORKING: ['playpaus', 39, 0, 3, 9],

  POS_BG: ['posbar', 0, 0, 248, 10],
  POS_THUMB: ['posbar', 248, 0, 29, 10],
  POS_THUMB_DOWN: ['posbar', 278, 0, 29, 10],

  VOL_THUMB: ['volume', 15, 422, 14, 11],
  VOL_THUMB_DOWN: ['volume', 0, 422, 14, 11],
  BAL_THUMB: ['balance', 15, 422, 14, 11],
  BAL_THUMB_DOWN: ['balance', 0, 422, 14, 11],

  REPEAT: ['shufrep', 0, 0, 28, 15],
  REPEAT_DOWN: ['shufrep', 0, 15, 28, 15],
  REPEAT_ON: ['shufrep', 0, 30, 28, 15],
  REPEAT_ON_DOWN: ['shufrep', 0, 45, 28, 15],
  SHUFFLE: ['shufrep', 28, 0, 47, 15],
  SHUFFLE_DOWN: ['shufrep', 28, 15, 47, 15],
  SHUFFLE_ON: ['shufrep', 28, 30, 47, 15],
  SHUFFLE_ON_DOWN: ['shufrep', 28, 45, 47, 15],
  EQ_BTN: ['shufrep', 0, 61, 23, 12],
  EQ_BTN_ON: ['shufrep', 0, 73, 23, 12],
  EQ_BTN_DOWN: ['shufrep', 46, 61, 23, 12],
  EQ_BTN_ON_DOWN: ['shufrep', 46, 73, 23, 12],
  PL_BTN: ['shufrep', 23, 61, 23, 12],
  PL_BTN_ON: ['shufrep', 23, 73, 23, 12],
  PL_BTN_DOWN: ['shufrep', 69, 61, 23, 12],
  PL_BTN_ON_DOWN: ['shufrep', 69, 73, 23, 12],

  EQ_BG: ['eqmain', 0, 0, 275, 116],
  EQ_TITLE: ['eqmain', 0, 149, 275, 14],
  EQ_TITLE_ON: ['eqmain', 0, 134, 275, 14],
  EQ_CLOSE: ['eqmain', 0, 116, 9, 9],
  EQ_CLOSE_DOWN: ['eqmain', 0, 125, 9, 9],
  EQ_ON: ['eqmain', 10, 119, 26, 12],
  EQ_ON_DOWN: ['eqmain', 128, 119, 26, 12],
  EQ_ON_ON: ['eqmain', 69, 119, 26, 12],
  EQ_ON_ON_DOWN: ['eqmain', 187, 119, 26, 12],
  EQ_AUTO: ['eqmain', 36, 119, 32, 12],
  EQ_AUTO_DOWN: ['eqmain', 154, 119, 32, 12],
  EQ_AUTO_ON: ['eqmain', 95, 119, 32, 12],
  EQ_AUTO_ON_DOWN: ['eqmain', 213, 119, 32, 12],
  EQ_THUMB: ['eqmain', 0, 164, 11, 11],
  EQ_THUMB_DOWN: ['eqmain', 0, 176, 11, 11],
  EQ_PRESETS: ['eqmain', 224, 164, 44, 12],
  EQ_PRESETS_DOWN: ['eqmain', 224, 176, 44, 12],
  EQ_GRAPH: ['eqmain', 0, 294, 113, 19],
  EQ_LINE_COLORS: ['eqmain', 115, 294, 1, 19],
  EQ_PREAMP_LINE: ['eqmain', 0, 314, 113, 1],

  PL_TOP_LEFT: ['pledit', 0, 21, 25, 20],
  PL_TOP_LEFT_ON: ['pledit', 0, 0, 25, 20],
  PL_TITLE: ['pledit', 26, 21, 100, 20],
  PL_TITLE_ON: ['pledit', 26, 0, 100, 20],
  PL_TOP_TILE: ['pledit', 127, 21, 25, 20],
  PL_TOP_TILE_ON: ['pledit', 127, 0, 25, 20],
  PL_TOP_RIGHT: ['pledit', 153, 21, 25, 20],
  PL_TOP_RIGHT_ON: ['pledit', 153, 0, 25, 20],
  PL_LEFT: ['pledit', 0, 42, 12, 29],
  PL_RIGHT: ['pledit', 31, 42, 20, 29],
  PL_BOTTOM_TILE: ['pledit', 179, 0, 25, 38],
  PL_BOTTOM_LEFT: ['pledit', 0, 72, 125, 38],
  PL_BOTTOM_RIGHT: ['pledit', 126, 72, 150, 38],
  PL_VIS: ['pledit', 205, 0, 75, 38],
  PL_HANDLE: ['pledit', 52, 53, 8, 18],
  PL_HANDLE_DOWN: ['pledit', 61, 53, 8, 18],
}

// The equalizer slider's background: 28 frames, 14 a row, 15 x 65 apart,
// from (13, 164) in eqmain; the volume's and balance's: 28 frames 15 apart.
export const EQ_SLIDER_FRAMES: [number, number] = [13, 164]

// The text font: 5 x 6 cells, [row, column] in text.bmp. Lower case reads
// as upper case; anything else is a space.
const FONT_ROWS = [
  'ABCDEFGHIJKLMNOPQRSTUVWXYZ"@  ',
  '0123456789\u2026.:()-\'!_+\\/[]^&%,=$#',
  '\u00c5\u00d6\u00c4?*',
]
export const FONT: Record<string, [number, number]> = (() => {
  const out: Record<string, [number, number]> = {}
  FONT_ROWS.forEach((row, r) => {
    for (let c = 0; c < row.length; c++) if (row[c] !== ' ') out[row[c]] = [r, c]
  })
  out[' '] = [0, 30]
  out['<'] = out['[']
  out['>'] = out[']']
  out['{'] = out['[']
  out['}'] = out[']']
  return out
})()
export const CHAR_W = 5
export const CHAR_H = 6

export function glyphCell(ch: string): [number, number] {
  const up = ch.toUpperCase()
  return FONT[up] || FONT[ch] || FONT[' ']
}

// Where each element of the main window sits: [x, y, w, h].
export const MAIN_AT = {
  title: [0, 0, 275, 14],
  options: [6, 3, 9, 9],
  minimize: [244, 3, 9, 9],
  shade: [254, 3, 9, 9],
  close: [264, 3, 9, 9],
  clutter: [10, 22, 8, 43],
  playpaus: [26, 28, 9, 9],
  work: [24, 28, 3, 9],
  time: [36, 26, 63, 13],
  vis: [24, 43, 76, 16],
  marquee: [111, 27, 154, 6],
  kbps: [111, 43, 15, 6],
  khz: [156, 43, 10, 6],
  mono: [212, 41, 27, 12],
  stereo: [239, 41, 29, 12],
  volume: [107, 57, 68, 13],
  balance: [177, 57, 38, 13],
  eqButton: [219, 58, 23, 12],
  plButton: [242, 58, 23, 12],
  position: [16, 72, 248, 10],
  prev: [16, 88, 23, 18],
  play: [39, 88, 23, 18],
  pause: [62, 88, 23, 18],
  stop: [85, 88, 23, 18],
  next: [108, 88, 22, 18],
  eject: [136, 89, 22, 16],
  shuffle: [164, 89, 47, 15],
  repeat: [210, 89, 28, 15],
  about: [253, 91, 13, 15],
} as Record<string, number[]>

// The time's four digits (minutes, minutes, seconds, seconds) and its minus.
export const TIME_DIGITS = [48, 60, 78, 90]
export const TIME_Y = 26

export const EQ_AT = {
  title: [0, 0, 275, 14],
  close: [264, 3, 9, 9],
  on: [14, 18, 26, 12],
  auto: [40, 18, 32, 12],
  presets: [217, 18, 44, 12],
  graph: [86, 17, 113, 19],
  preamp: [21, 38, 14, 63],
} as Record<string, number[]>
export const EQ_BAND_X = [78, 96, 114, 132, 150, 168, 186, 204, 222, 240]
export const EQ_BAND_Y = 38
export const EQ_SLIDER_W = 14
export const EQ_SLIDER_H = 63
export const BANDS_HZ = [60, 170, 310, 600, 1000, 3000, 6000, 12000, 14000, 16000]

// The playlist window grows in steps of 25 x 29 from 275 x 116.
export const PL_MIN_W = 275
export const PL_MIN_H = 116
export const PL_STEP_W = 25
export const PL_STEP_H = 29
export const PL_TOP = 20
export const PL_BOTTOM = 38
export const PL_LEFT_W = 12
export const PL_RIGHT_W = 20
export const PL_ROW = 13

export const WIN_W = 275
export const WIN_H = 116
