// The files written here: plain text in the frame's own storage, through the
// asset calls (the app's "assets" and "assets-write" permissions). A file is
// { storage, path }: the assets folder ("assets", where everything is
// written) or, on an ESP32 with a TF card, its internal storage, which is
// read only to an app.

export type Ref = { storage: string; path: string }

// The kinds of file listed and opened: Markdown and plain text.
export const KINDS = ['md', 'txt', 'markdown', 'text']

export const baseName = (path: string): string => String(path || '').replace(/\/+$/, '').split('/').pop() || ''
export const extOf = (path: string): string => {
  const name = baseName(path)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}
export const isProse = (path: string): boolean => KINDS.includes(extOf(path))
export const isMarkdown = (path: string): boolean => extOf(path) === 'md' || extOf(path) === 'markdown'
// The name without .md, as a title; other kinds keep theirs.
export const titleOf = (path: string): string => {
  const name = baseName(path)
  return isMarkdown(name) ? name.replace(/\.(md|markdown)$/i, '') : name
}
export const keyOf = (ref: Ref | null): string => (ref ? `${ref.storage || 'assets'}:${ref.path}` : '')
export const sameRef = (a: Ref | null, b: Ref | null): boolean => keyOf(a) === keyOf(b)
export const writable = (ref: Ref | null): boolean => !ref || (ref.storage || 'assets') === 'assets'
export const joinPath = (dir: string, name: string): string => (dir ? `${dir.replace(/\/+$/, '')}/${name}` : name)

// The folder from the scene's setting: no leading or trailing slashes, no
// "..", nothing hidden; "Writing" when it says nothing.
export function folderOf(setting: unknown): string {
  const parts = String(setting ?? '')
    .split('/')
    .map((part) => part.replace(/[\\:*?"<>|\u0000-\u001f]/g, ' ').trim())
    .filter((part) => part && part !== '..' && !part.startsWith('.'))
  return parts.length ? parts.join('/') : 'Writing'
}

// What is wrong with a name typed for a file, or '' when it will do.
export function nameProblem(name: string): string {
  const n = String(name || '').trim()
  if (!n) return 'Give it a name.'
  if (/[\/\\:*?"<>|\u0000-\u001f]/.test(n)) return 'A name cannot have / \\ : * ? " < > or |.'
  if (n.startsWith('.')) return 'A name cannot start with a dot.'
  if (n.length > 80) return 'That name is too long.'
  return ''
}
// The name as a file's: .md added when it says no kind of its own.
export const fileName = (name: string): string => {
  const n = String(name || '').trim()
  return isProse(n) ? n : `${n}.md`
}

// The prose files of a folder, as paths, kept half a minute (a listing is a
// walk of a card on an ESP32) or until something here changes it.
let listed: { folder: string; at: number; paths: string[] } | null = null
export const forgetList = () => {
  listed = null
}
export function filesIn(folder: string): string[] {
  const age = listed ? Date.now() - listed.at : -1
  if (listed && listed.folder === folder && age >= 0 && age < 30000) return listed.paths
  let found: string[] = []
  try {
    found = frameos.listAssets(folder, { shallow: true }) || []
  } catch (e) {
    found = []
  }
  const prefix = folder ? folder + '/' : ''
  const paths = found.filter((p) => typeof p === 'string' && p.startsWith(prefix) && !p.endsWith('/') && !p.slice(prefix.length).includes('/') && isProse(p))
  paths.sort((a, b) => (baseName(a).toLowerCase() < baseName(b).toLowerCase() ? -1 : 1))
  listed = { folder, at: Date.now(), paths }
  return paths
}

const exists = (path: string): boolean => {
  try {
    return frameos.assetExists(path) === true
  } catch (e) {
    return false
  }
}

// A name for a new file nobody has yet: Untitled.md, Untitled 2.md, ...
export function freshPath(folder: string, taken: string[]): string {
  const lower = new Set(taken.map((p) => baseName(p).toLowerCase()))
  for (let n = 1; n < 1000; n++) {
    const name = n === 1 ? 'Untitled.md' : `Untitled ${n}.md`
    if (!lower.has(name.toLowerCase()) && !exists(joinPath(folder, name))) return joinPath(folder, name)
  }
  return joinPath(folder, `Untitled ${Date.now()}.md`)
}

// How much one file may be, held whole while it is open.
export const sizeLimit = (embedded: boolean): number => (embedded ? 256 * 1024 : 2 * 1024 * 1024)
const kb = (bytes: number) => (bytes < 1024 ? `${bytes} bytes` : `${Math.round(bytes / 1024)} KB`)

// The file's text, or why not.
export function readText(ref: Ref, embedded: boolean): { text?: string; error?: string } {
  const name = baseName(ref.path)
  const storage = ref.storage || 'assets'
  let size = -1
  try {
    size = frameos.assetSize(ref.path, { storage })
  } catch (e) {
    size = -1
  }
  const limit = sizeLimit(embedded)
  if (size > limit) return { error: `${name} is ${kb(size)}, more than this frame opens (${kb(limit)}).` }
  if (size < 0) {
    let there = false
    try {
      there = frameos.assetExists(ref.path, { storage }) === true
    } catch (e) {
      there = false
    }
    if (!there) return { error: `${name} is not there any more.` }
  }
  let text: string | null = null
  try {
    text = frameos.readAsset(ref.path, { text: true, storage })
  } catch (e) {
    return { error: `${name} could not be read.` }
  }
  if (text === null && size <= 0) text = ''
  if (typeof text !== 'string') return { error: `${name} could not be read.` }
  if (text.indexOf('\u0000') >= 0) return { error: `${name} is not a text file.` }
  // Windows line ends read as one; a byte order mark is no text.
  return { text: text.replace(/^﻿/, '').replace(/\r\n?/g, '\n') }
}

export function writeText(path: string, text: string): boolean {
  try {
    return frameos.writeAsset(path, text, { text: true }) === true
  } catch (e) {
    return false
  }
}

export function removeFile(ref: Ref): boolean {
  try {
    return frameos.deleteAsset(ref.path, { storage: ref.storage || 'assets' }) === true
  } catch (e) {
    return false
  }
}

// The file under a new name in its folder: written anew, then the old one
// deleted. { path } when it is done, else { error }.
export function renameFile(ref: Ref, name: string, text: string): { path?: string; error?: string } {
  const why = nameProblem(name)
  if (why) return { error: why }
  const dir = ref.path.includes('/') ? ref.path.slice(0, ref.path.lastIndexOf('/')) : ''
  const path = joinPath(dir, fileName(name))
  if (path === ref.path) return { path }
  if (path.toLowerCase() !== ref.path.toLowerCase() && exists(path)) return { error: `${baseName(path)} is there already.` }
  if (!writeText(path, text)) return { error: `Could not write ${baseName(path)}.` }
  if (!removeFile(ref)) return { error: `Saved as ${baseName(path)}, but could not delete the old file.`, path }
  forgetList()
  return { path }
}
