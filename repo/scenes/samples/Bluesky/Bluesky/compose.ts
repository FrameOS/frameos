// Writing to Bluesky: a post's length as Bluesky counts it, its links,
// mentions and tags as facets, and the records the account makes (a post, a
// like, a repost, a follow) in its own repository.
import { makeRecord, resolveHandle } from './bluesky'
import type { Post, Ref } from './bluesky'

// A post may be 300 graphemes long: what a person counts as one character,
// an emoji with its skin tone or a flag included. Code points are counted,
// less the ones that join the one before (combining marks, variation
// selectors, skin tones, a joiner and what it joins, tag characters, the
// second half of a flag).
export const MAX_GRAPHEMES = 300
export function graphemes(text: string): number {
  let n = 0
  let joined = false
  let flag = false
  for (const ch of String(text || '')) {
    const c = ch.codePointAt(0) || 0
    if (joined) {
      joined = false
      continue
    }
    if (c === 0x200d) {
      joined = true
      continue
    }
    if ((c >= 0x300 && c <= 0x36f) || (c >= 0xfe00 && c <= 0xfe0f) || (c >= 0x1f3fb && c <= 0x1f3ff) || (c >= 0xe0020 && c <= 0xe007f) || c === 0x20e3) continue
    if (/\p{M}/u.test(ch)) continue
    if (c >= 0x1f1e6 && c <= 0x1f1ff) {
      flag = !flag
      if (!flag) continue
    } else flag = false
    n++
  }
  return n
}

// How many UTF-8 bytes a text is (a facet counts in bytes).
export function bytesOf(text: string): number {
  let n = 0
  for (const ch of text) {
    const c = ch.codePointAt(0) || 0
    n += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4
  }
  return n
}

// Links (with their https://, or a bare domain of a common kind), @mentions
// and #tags, as Bluesky's app finds them in what is typed. A mention is a
// facet only when its handle is someone's; a bare domain links to https.
const TLDS = 'com|org|net|app|dev|io|social|co|uk|de|fr|nl|be|eu|ca|au|jp|me|info|blog|news|tv|xyz|art|edu|gov'
export type Found = { from: number; to: number; kind: 'link' | 'mention' | 'tag'; value: string }
export function findFacets(text: string): Found[] {
  const found: Found[] = []
  const take = (re: RegExp, make: (m: RegExpExecArray) => Found | null) => {
    re.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(text))) {
      const one = make(m)
      if (one && !found.some((f) => one.from < f.to && f.from < one.to)) found.push(one)
    }
  }
  const trim = (s: string) => s.replace(/[.,;:!?'")\]]+$/, '')
  take(/(^|[\s(])(https?:\/\/[^\s]+)/gi, (m) => {
    const url = trim(m[2])
    const from = m.index + m[1].length
    return url.length > 8 ? { from, to: from + url.length, kind: 'link', value: url } : null
  })
  take(new RegExp(`(^|[\\s(])((?:[a-z0-9][a-z0-9-]*\\.)+(?:${TLDS})(?:\\/[^\\s]*)?)`, 'gi'), (m) => {
    const url = trim(m[2])
    const from = m.index + m[1].length
    return { from, to: from + url.length, kind: 'link', value: `https://${url}` }
  })
  take(/(^|[\s(])@([a-z0-9][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)+)/gi, (m) => {
    const handle = trim(m[2])
    const from = m.index + m[1].length
    return { from, to: from + 1 + handle.length, kind: 'mention', value: handle.toLowerCase() }
  })
  take(/(^|\s)[#＃]([^\s#＃]*[^\d\s\p{P}][^\s#＃]*)/gu, (m) => {
    const tag = trim(m[2]).slice(0, 64)
    const from = m.index + m[1].length
    return tag && !/^\d+$/.test(tag) ? { from, to: from + 1 + tag.length, kind: 'tag', value: tag } : null
  })
  return found.sort((a, b) => a.from - b.from)
}

// The facets of a text, mentions resolved to DIDs (one lookup a handle,
// kept in `dids` by the caller).
export function facetsOf(text: string, dids: Record<string, string> = {}): any[] {
  const facets: any[] = []
  for (const one of findFacets(text)) {
    let feature: any
    if (one.kind === 'link') feature = { $type: 'app.bsky.richtext.facet#link', uri: one.value }
    else if (one.kind === 'tag') feature = { $type: 'app.bsky.richtext.facet#tag', tag: one.value }
    else {
      if (!(one.value in dids)) dids[one.value] = resolveHandle(one.value).did || ''
      if (!dids[one.value]) continue
      feature = { $type: 'app.bsky.richtext.facet#mention', did: dids[one.value] }
    }
    const byteStart = bytesOf(text.slice(0, one.from))
    facets.push({ index: { byteStart, byteEnd: byteStart + bytesOf(text.slice(one.from, one.to)) }, features: [feature] })
  }
  return facets
}

// What a reply answers: the post and the thread it is in.
export type ReplyTo = { u: string; c: string; rt: Ref; who: string; text: string }
export function replyOf(post: Post): ReplyTo | null {
  if (!post.c) return null
  return { u: post.u, c: post.c, rt: post.rt || { u: post.u, c: post.c }, who: post.a.n || post.a.h, text: post.p.map((p) => p[0]).join('').replace(/\s+/g, ' ').slice(0, 140) }
}

// A new post, or a reply.
export function writePost(did: string, text: string, reply: ReplyTo | null, dids?: Record<string, string>): { uri?: string; problem?: string } {
  const clean = String(text || '').replace(/\s+$/, '')
  if (!clean.trim()) return { problem: 'Nothing to post yet.' }
  if (graphemes(clean) > MAX_GRAPHEMES) return { problem: `A post is ${MAX_GRAPHEMES} characters at most.` }
  const record: any = { text: clean, createdAt: new Date(Date.now()).toISOString() }
  const facets = facetsOf(clean, dids)
  if (facets.length) record.facets = facets
  if (reply) record.reply = { root: { uri: reply.rt.u, cid: reply.rt.c }, parent: { uri: reply.u, cid: reply.c } }
  const made = makeRecord(did, 'app.bsky.feed.post', record)
  return made.uri ? { uri: made.uri } : { problem: made.problem }
}
export function like(did: string, subject: Ref) {
  return makeRecord(did, 'app.bsky.feed.like', { subject: { uri: subject.u, cid: subject.c }, createdAt: new Date(Date.now()).toISOString() })
}
export function repost(did: string, subject: Ref) {
  return makeRecord(did, 'app.bsky.feed.repost', { subject: { uri: subject.u, cid: subject.c }, createdAt: new Date(Date.now()).toISOString() })
}
export function follow(did: string, subject: string) {
  return makeRecord(did, 'app.bsky.graph.follow', { subject, createdAt: new Date(Date.now()).toISOString() })
}
