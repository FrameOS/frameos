// Reading a classic skin (.wsz, a ZIP of bitmaps and three text files) and
// putting it in the atlas, the one canvas every window is drawn from.
//
// The runtime reads a member of a ZIP (readAsset / loadAssetImage `entry`)
// and decodes BMP and PNG on every frame; this file finds the members (the
// ZIP's central directory, read at its end), says which sheet each is, reads
// each bitmap's size from its header so it is decoded at its own size, and
// copies it into its slot one pixel for one pixel.
import { SHEETS, VIS_BARS, VIS_BG, VIS_PEAK, VIS_SCOPE } from './sprites'
import { DARK, defaultSkinSvg, visSvg } from './skinart'
import type { Palette } from './skinart'

export type PlaylistColors = { normal: string; current: string; normalbg: string; selectedbg: string; font: string }
export type Skin = {
  // '' for Mixtape's own look, else the .wsz's path in the assets.
  id: string
  name: string
  // sheet -> the member it is in
  files: Record<string, string>
  numsEx: boolean
  vis: string[]
  pl: PlaylistColors
  // Each window's shape where region.txt gives one: polygons of [x, y, ...].
  regions: Record<string, number[][]>
  error?: string
}

// ------------------------------------------------------------ the ZIP

const u16 = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8)
const u32 = (b: Uint8Array, i: number) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16)) + b[i + 3] * 16777216

// The end of central directory record: where the list of members is.
export function findEnd(tail: Uint8Array): { count: number; size: number; offset: number } | null {
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail[i] === 0x50 && tail[i + 1] === 0x4b && tail[i + 2] === 0x05 && tail[i + 3] === 0x06) {
      return { count: u16(tail, i + 10), size: u32(tail, i + 12), offset: u32(tail, i + 16) }
    }
  }
  return null
}

function latin(b: Uint8Array, from: number, to: number) {
  let s = ''
  for (let i = from; i < to; i++) s += String.fromCharCode(b[i])
  try {
    return decodeURIComponent(escape(s))
  } catch (e) {
    return s
  }
}

// The members' names, in the order the ZIP lists them.
export function readDirectory(cd: Uint8Array): string[] {
  const names: string[] = []
  let i = 0
  while (i + 46 <= cd.length && u32(cd, i) === 0x02014b50) {
    const nameLen = u16(cd, i + 28)
    const extra = u16(cd, i + 30)
    const comment = u16(cd, i + 32)
    names.push(latin(cd, i + 46, i + 46 + nameLen))
    i += 46 + nameLen + extra + comment
  }
  return names
}

export function zipMembers(path: string): string[] | null {
  const size = frameos.assetSize(path)
  if (!(size > 22)) return null
  const tailLen = Math.min(size, 65557)
  const tail = frameos.readAsset(path, { offset: size - tailLen, length: tailLen, bytes: true })
  if (!tail) return null
  const end = findEnd(tail)
  if (!end || end.size <= 0 || end.offset + end.size > size) return null
  const cd = frameos.readAsset(path, { offset: end.offset, length: end.size, bytes: true })
  return cd ? readDirectory(cd) : null
}

// ------------------------------------------------------------ the members

const baseName = (member: string) => member.split('/').pop()!.toLowerCase()

// Which member is which sheet: by name, any case, in any folder of the ZIP, a
// BMP or a PNG; the last of two with one name, as Winamp took it.
export function sheetFiles(members: string[]) {
  const files: Record<string, string> = {}
  const texts: Record<string, string> = {}
  for (const m of members) {
    if (m.endsWith('/') || /(^|\/)__MACOSX\//.test(m)) continue
    const b = baseName(m)
    const dot = b.lastIndexOf('.')
    const stem = dot > 0 ? b.slice(0, dot) : b
    const ext = dot > 0 ? b.slice(dot + 1) : ''
    if (ext === 'bmp' || ext === 'png') files[stem] = m
    else if (ext === 'txt') texts[stem] = m
  }
  const out: Record<string, string> = {}
  for (const key of Object.keys(SHEETS)) if (files[SHEETS[key].file]) out[key] = files[SHEETS[key].file]
  // nums_ex.bmp has a minus of its own and wins over numbers.bmp.
  const numsEx = !!files['nums_ex']
  if (numsEx) out.numbers = files['nums_ex']
  // A skin without a balance uses its volume's.
  if (!out.balance && out.volume) out.balance = out.volume
  return { files: out, texts, numsEx }
}

// A skin is a classic one when it has its main window.
export const isClassicSkin = (members: string[] | null) => !!members && !!sheetFiles(members).files.main

// The size a BMP or PNG says in its header.
export function imageSize(head: Uint8Array | null): [number, number] | null {
  if (!head || head.length < 26) return null
  if (head[0] === 0x42 && head[1] === 0x4d) {
    const w = u32(head, 18) | 0
    const h = u32(head, 22) | 0
    return w > 0 && w < 4096 && h !== 0 && Math.abs(h) < 4096 ? [w, Math.abs(h)] : null
  }
  if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) {
    const be = (i: number) => head[i] * 16777216 + (head[i + 1] << 16) + (head[i + 2] << 8) + head[i + 3]
    const w = be(16)
    const h = be(20)
    return w > 0 && w < 4096 && h > 0 && h < 4096 ? [w, h] : null
  }
  return null
}

// ------------------------------------------------------------ the text files

const hex = (c: string) => {
  const s = String(c || '').trim().replace(/^#/, '')
  if (/^[0-9a-f]{6}$/i.test(s)) return '#' + s.toLowerCase()
  if (/^[0-9a-f]{3}$/i.test(s)) return '#' + s.split('').map((x) => x + x).join('').toLowerCase()
  return ''
}

// viscolor.txt: 24 lines of "r,g,b", anything after them a comment.
export function parseViscolor(text: string, fallback: string[] = DARK.vis): string[] {
  const out = fallback.slice()
  const lines = String(text || '').split(/\r?\n/)
  let n = 0
  for (const line of lines) {
    if (n >= 24) break
    const m = /^\s*(\d+)\s*,?\s*(\d+)\s*,?\s*(\d+)/.exec(line)
    if (!m) continue
    out[n++] = '#' + [m[1], m[2], m[3]].map((v) => Math.min(255, Number(v)).toString(16).padStart(2, '0')).join('')
  }
  return out
}

export function parseIni(text: string): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {}
  let section = ''
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.replace(/;.*$/, '').trim()
    if (!line) continue
    const s = /^\[(.+)\]$/.exec(line)
    if (s) {
      section = s[1].trim().toLowerCase()
      out[section] ||= {}
      continue
    }
    const eq = line.indexOf('=')
    if (eq > 0 && section) out[section][line.slice(0, eq).trim().toLowerCase()] = line.slice(eq + 1).trim()
  }
  return out
}

export function parsePledit(text: string, fallback: PlaylistColors): PlaylistColors {
  const t = parseIni(text)['text'] || {}
  return {
    normal: hex(t.normal) || fallback.normal,
    current: hex(t.current) || fallback.current,
    normalbg: hex(t.normalbg) || fallback.normalbg,
    selectedbg: hex(t.selectedbg) || fallback.selectedbg,
    font: (t.font || fallback.font || '').slice(0, 64),
  }
}

// region.txt: each window's outline as polygons, NumPoints their sizes and
// PointList their corners.
export function parseRegion(text: string): Record<string, number[][]> {
  const ini = parseIni(text)
  const out: Record<string, number[][]> = {}
  for (const [section, key] of [['normal', 'main'], ['equalizer', 'eq']]) {
    const s = ini[section]
    if (!s || !s.numpoints || !s.pointlist) continue
    const counts = s.numpoints.split(/[\s,]+/).filter(Boolean).map(Number)
    const nums = s.pointlist.split(/[\s,]+/).filter(Boolean).map(Number)
    const polys: number[][] = []
    let at = 0
    for (const c of counts) {
      if (!(c >= 3) || at + c * 2 > nums.length) break
      polys.push(nums.slice(at, at + c * 2))
      at += c * 2
    }
    if (polys.length) out[key] = polys
  }
  return out
}

// ------------------------------------------------------------ loading

export const builtinSkin = (p: Palette): Skin => ({
  id: '',
  name: 'Mixtape',
  files: {},
  numsEx: true,
  vis: p.vis.slice(),
  pl: { ...p.pl, font: '' },
  regions: {},
})

export const skinName = (path: string) =>
  (path.split('/').pop() || path).replace(/\.(wsz|zip)$/i, '').replace(/_/g, ' ').trim() || path

// What a .wsz holds, read without drawing anything: its sheets, its colors.
export function readSkin(path: string, p: Palette): Skin {
  const base = builtinSkin(p)
  const members = zipMembers(path)
  if (!members) return { ...base, id: path, name: skinName(path), error: 'Not a skin: the file is not a ZIP' }
  const { files, texts, numsEx } = sheetFiles(members)
  if (!files.main) return { ...base, id: path, name: skinName(path), error: 'Not a classic skin: it has no main.bmp' }
  const text = (stem: string) => (texts[stem] ? frameos.readAsset(path, { entry: texts[stem], text: true }) || '' : '')
  return {
    id: path,
    name: skinName(path),
    files,
    numsEx,
    vis: parseViscolor(text('viscolor'), base.vis),
    pl: parsePledit(text('pledit'), base.pl),
    regions: parseRegion(text('region')),
  }
}

// Draws the skin into the atlas: Mixtape's own sheets first, so a sheet the
// skin does not have is ours, then each of the skin's at its own size.
export function paintSkin(atlas: any, skin: Skin, p: Palette) {
  frameos.draw(atlas, defaultSkinSvg(p))
  let drawn = 0
  for (const key of Object.keys(skin.files)) {
    const sheet = SHEETS[key]
    const entry = skin.files[key]
    const size = imageSize(frameos.readAsset(skin.id, { entry, length: 32, bytes: true }))
    if (!size) continue
    const img = frameos.loadAssetImage(skin.id, { entry, width: size[0], height: size[1] })
    if (!img || !img.width) continue
    const w = Math.min(size[0], sheet.w)
    const h = Math.min(size[1], sheet.h)
    frameos.placeImage(atlas, img, { part: [0, 0, w, h], box: [sheet.slot[0], sheet.slot[1], w, h], autoFit: false })
    drawn++
  }
  frameos.draw(atlas, visSvg(skin.vis, { bg: VIS_BG, bars: VIS_BARS, scope: VIS_SCOPE, peak: VIS_PEAK }))
  return drawn
}
