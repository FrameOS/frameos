// Where the reader is, kept between renders: the views opened over a list,
// what a tap or a key asked for (done by the next render, which has the
// network), and how far each list was scrolled. All of it is the frame's
// memory (frameos.remember); the fields on its disk are written through
// writeJson, which the same render reads back.

// What this render wrote: frameos.setState shows in app.state by the next
// render, so within one the newest is read from here.
let wrote: Record<string, any> = {}
export function startRender() {
  wrote = {}
}
export function readJson<T>(app, key: string): T {
  let value = key in wrote ? wrote[key] : app.state[key]
  if (typeof value === 'string') {
    try {
      value = value ? JSON.parse(value) : null
    } catch (error) {
      value = null
    }
  }
  return (value && typeof value === 'object' ? value : {}) as T
}
export function writeJson(key: string, value: any) {
  wrote[key] = value
  frameos.setState(key, value)
}
export const fieldOf = (app, key: string) => (key in wrote ? wrote[key] : app.state[key])

// The views opened over a list, newest last; `n` counts the moves and
// `back` says the last was one back.
export type View =
  | { k: 'thread'; u: string }
  | { k: 'profile'; a: string }
  | { k: 'feed'; kind: string; ref: string; label: string }
  | { k: 'compose' }
  | { k: 'convo'; id: string; name: string }
  | { k: 'signin' }
export type Nav = { stack: View[]; n: number; back: boolean }
export const navNow = (): Nav => {
  const kept = frameos.recall('nav') as any
  return kept && Array.isArray(kept.stack) ? kept : { stack: [], n: 0, back: false }
}
export const touch = () => frameos.remember('touched', Date.now())
export function push(view: View) {
  const nav = navNow()
  const top = nav.stack[nav.stack.length - 1]
  if (top && JSON.stringify(top) === JSON.stringify(view)) return touch()
  frameos.remember('nav', { stack: [...nav.stack, view].slice(-12), n: nav.n + 1, back: false })
  touch()
}
export function pop() {
  const nav = navNow()
  frameos.remember('nav', { stack: nav.stack.slice(0, -1), n: nav.n + 1, back: true })
  touch()
}
export const openThread = (uri: string) => uri && push({ k: 'thread', u: uri })
export const openProfile = (actor: string) => actor && push({ k: 'profile', a: actor })

// What needs the render (the network, the settings): asked here, done there,
// in the order asked. An ask is a word ("refresh", "tab:2") or an object
// with its `a` (a like, a post to send).
export function ask(what: any) {
  const asks = (frameos.recall('asks') as any[]) || []
  frameos.remember('asks', [...asks, what].slice(-24))
  touch()
}
export function takeAsks(): any[] {
  const asks = (frameos.recall('asks') as any[]) || []
  if (asks.length) frameos.remember('asks', null)
  return asks
}

// Something typed into a field, kept as it is typed: the sign-in's account
// and app password, a post, a search, a message.
export function typed(): Record<string, string> {
  return (frameos.recall('typed') as Record<string, string>) || {}
}
export function type(key: string, value: string) {
  frameos.remember('typed', { ...typed(), [key]: String(value ?? '') })
  touch()
}
