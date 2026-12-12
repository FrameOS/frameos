// Color cycling: cozy pixel-art scenes animated the 8-bit way. Each is drawn
// once, a byte a cell, and from then on only its palette moves: ranges of
// colors rotate where the art laid them out in the direction of travel, so
// water falls, waves roll in, rain and snow come down, smoke rises, flames
// lick and stars twinkle. A frame costs the app a palette of 256 colors, and
// the panel rewrites only the cells whose color changed (frameos.pixels, the
// 8-bit palette mode). The footer along the bottom has Previous and Next, the
// scene's name, the frame rate and Hide; hidden, a tap along the bottom edge
// brings it back. A tap or a click anywhere else is the next scene, and so
// are Enter, Space, the right arrow and a swipe left; the left arrow or a
// swipe right is the previous one.
import { setSeed } from './random'
import { Art, BAR, INK, cycled } from './art'
import { countFrame, drawFooter, footerHit, footerIn, footerOut, placeFooter, restartCount } from './footer'
import { makeFalls } from './falls'
import { makeHarbor } from './harbor'
import { makeRain } from './rain'
import { makeSnow } from './snow'
import { makeAurora } from './aurora'
import { makeCampfire } from './campfire'

const SCENES: Record<string, (cols: number, rows: number) => Art> = {
  falls: makeFalls,
  harbor: makeHarbor,
  rain: makeRain,
  snow: makeSnow,
  aurora: makeAurora,
  campfire: makeCampfire,
}
const ORDER = Object.keys(SCENES)
// The footer's names, in the letters its font has.
const NAMES: Record<string, string> = {
  falls: 'WATERFALL',
  harbor: 'HARBOR',
  rain: 'RAINY NIGHT',
  snow: 'SNOWY CABIN',
  aurora: 'NORTHERN LIGHTS',
  campfire: 'CAMPFIRE',
}

// What outlives a render while the interpreter does. An ESP32 short of
// memory drops the interpreter, and the scene is drawn again.
let key = ''
let art: Art | null = null
// Scenes drawn already, by their key: drawing one is the slow part of a
// swipe on an ESP32, a few seconds, and its cells are 26 KB at 160x160.
const drawn: Record<string, Art> = {}
let size = 1
let renders = 0
let counting = false
const palette = new Uint32Array(256)

// The scene's own fields, read from its state: `scene`, `quality` (the pixel
// size, 0 for automatic) and `footer`. The app's two fields (`seed`,
// `msPerRender`) are for a test or a fixed picture: nothing sets them here.
function sceneOf(state: any): string {
  return SCENES[state.scene] ? state.scene : ORDER[0]
}

function footerOn(state: any): boolean {
  return state.footer !== false && state.footer !== 'false'
}

export function get(app, context) {
  footerOut() // the art as it was drawn, under where the footer went
  const config = app.config
  const state = app.state
  const scene = sceneOf(state)
  const width = context.imageWidth || app.frame.width
  const height = context.imageHeight || app.frame.height
  // Automatic: about 240 cells across the short side, 160 on an ESP32, where
  // drawing the scene the first time is the slow part.
  const asked = Math.round(Number(state.quality) || 0)
  const px = asked >= 1 ? Math.min(32, asked) : Math.max(2, Math.round(Math.min(width, height) / (app.frame.embedded ? 160 : 240)))
  const seed = Math.round(Number(config.seed) || 0)
  const next = [scene, px, width, height, seed].join(':')
  if (next !== key || !art) {
    key = next
    art = drawn[next]
    if (!art) {
      setSeed(seed > 0 ? seed : Date.now() ^ (Math.random() * 0x7fffffff))
      art = SCENES[scene](Math.max(8, Math.floor(width / px)), Math.max(8, Math.floor(height / px)))
      drawn[next] = art
    }
    size = px
    renders = 0
    restartCount() // the rate shown becomes this scene's
  }
  // The colors move with the clock, so they keep their pace at any frame rate
  // and are where the time says after a deep sleep; a fixed step a render
  // instead makes every render the same, from the first.
  const step = Number(config.msPerRender) || 0
  cycled(art, step > 0 ? renders++ * step : Date.now(), palette)
  placeFooter(art.cells, art.cols, art.rows, size, width, height, context.round === true)
  if (footerOn(state)) {
    if (!counting) restartCount(true)
    counting = true
    countFrame()
    // A panel that is not fast never animates: no frame rate to show, nor a Hide to press.
    drawFooter(NAMES[scene], BAR, INK, app.frame.fast ?? app.frame.paper !== true)
    footerIn(art.cells)
  } else {
    counting = false
  }
  return frameos.pixels(art.cells, palette, { width: art.cols, height: art.rows, pixelSize: size })
}

// Which way an event moves through the scenes: 1 the next, -1 the previous,
// 0 not at all. A swipe across the screen, or one in from an edge, which a
// touch frame's event map makes `forward` (from the right) or `back` (from
// the left); Enter, Space and the right arrow, or the left arrow (a key held
// down does not run through them); a tap or a click.
function stepOf(event: string, payload: any): number {
  if (event === 'forward') return 1
  if (event === 'back') return -1
  if (event === 'swipe') return payload.direction === 'left' ? 1 : payload.direction === 'right' ? -1 : 0
  if (event === 'keyDown') {
    if (payload.repeat || payload.ctrl || payload.alt || payload.meta) return 0
    const code = payload.code
    if (code === 'ArrowLeft') return -1
    return code === 'ArrowRight' || code === 'Enter' || code === 'NumpadEnter' || code === 'Space' ? 1 : 0
  }
  return event === 'tap' ? 1 : 0
}

export function onEvent(app, context) {
  const payload = context.payload || {}
  let step = 0
  if (context.event === 'tap') {
    // The footer's buttons, or the bottom edge of a hidden one, before
    // anything else; a tap on the bar between the buttons does nothing.
    const hit = footerHit(payload.x / size, payload.y / size, footerOn(app.state))
    if (hit === 'hide' || hit === 'show') {
      frameos.setState('footer', hit === 'show')
      return true
    }
    if (hit === 'bar') return false
    if (hit) step = hit === 'next' ? 1 : -1
  }
  if (!step) step = stepOf(context.event, payload)
  if (!step) return false
  const at = ORDER.indexOf(sceneOf(app.state))
  frameos.setState('scene', ORDER[(at + step + ORDER.length) % ORDER.length])
  return true
}
