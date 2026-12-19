import { get, onEvent } from './app'
import { DISCOVER, piecesOf, postOf, problemOf, readThread, sized, sourceOf, sourcesOf, targetOf } from './bluesky'

// The answers are shaped as Bluesky's public AppView gives them
// (public.api.bsky.app/xrpc, read logged out on 2026-12-19): feed items with
// a post view, its record's facets counted in UTF-8 bytes, embed views,
// labels from the moderation service and from the author.
const T0 = Date.UTC(2026, 11, 19, 16, 0, 0)
let clock = T0
const realNow = Date.now
beforeEach(() => {
  clock = T0
  Date.now = () => clock
})
afterEach(() => {
  Date.now = realNow
})

// The words a drawn tree shows, function components run as the runtime would.
function words(tree: any): string {
  const out: string[] = []
  const stack = [tree]
  while (stack.length) {
    const node = stack.pop()
    if (node === null || node === undefined || typeof node === 'boolean') continue
    if (typeof node === 'string' || typeof node === 'number') out.push(String(node))
    else if (Array.isArray(node)) for (let i = node.length - 1; i >= 0; i--) stack.push(node[i])
    else if (typeof node.type === 'function') stack.push(node.type(node.props || {}))
    else if (node.props) stack.push(node.props.children)
  }
  return out.join(' ')
}

const CDN = 'https://cdn.bsky.app/img'
const person = (name: string, labels: string[] = []) => ({
  did: `did:plc:${name}`,
  handle: `${name}.bsky.social`,
  displayName: name[0].toUpperCase() + name.slice(1),
  avatar: `${CDN}/avatar/plain/did:plc:${name}/bafkav${name}`,
  labels: labels.map((val) => ({ val })),
})
const post = (id: string, who: string, text: string, extra: any = {}) => ({
  uri: `at://did:plc:${who}/app.bsky.feed.post/${id}`,
  cid: `c${id}`,
  author: person(who, extra.authorLabels),
  record: { $type: 'app.bsky.feed.post', text, createdAt: new Date(T0 - 3600000).toISOString(), facets: extra.facets },
  indexedAt: new Date(T0 - 3600000).toISOString(),
  replyCount: 2,
  repostCount: 3,
  likeCount: 40,
  quoteCount: 1,
  labels: (extra.labels || []).map((val: string) => ({ val })),
  embed: extra.embed,
})
const FEED = {
  feed: [
    { post: post('p1', 'ana', 'Morning light on the bay', { embed: { $type: 'app.bsky.embed.images#view', images: [{ thumb: `${CDN}/feed_thumbnail/plain/did:plc:ana/bafkimg1@jpeg`, alt: 'A bay', aspectRatio: { width: 4, height: 3 } }] } }) },
    { post: post('p2', 'ben', 'A quiet afternoon') },
    { post: post('p3', 'cy', 'Labeled', { labels: ['porn'] }) },
    { post: post('p4', 'dee', 'Signed-in only', { authorLabels: ['!no-unauthenticated'] }) },
    { post: post('p5', 'eve', 'Third post shown') },
  ],
  cursor: 'next1',
}
type Answers = Record<string, (url: string) => any>
function bluesky(answers: Answers = {}) {
  return mock.httpRequest((url: string) => {
    for (const key of Object.keys(answers)) if (url.includes(key)) return answers[key](url)
    if (url.includes('app.bsky.feed.getFeed?')) return mock.json(FEED)
    if (url.includes('app.bsky.feed.getAuthorFeed?')) return mock.json({ feed: FEED.feed.slice(0, 2) })
    if (url.includes('getFeedGenerators')) return mock.json({ feeds: [] })
    if (url.includes('getProfiles')) return mock.json({ profiles: [person('ana')] })
    if (url.includes('resolveHandle')) return mock.json({ did: 'did:plc:maker' })
    if (url.includes('getPostThread')) return mock.json({ thread: { $type: 'app.bsky.feed.defs#threadViewPost', post: FEED.feed[0].post, replies: [] } })
    if (url.includes('getTrendingTopics')) return mock.json({ topics: [{ topic: 'Geminids', displayName: 'Geminids', link: '/profile/did:plc:trend/feed/geminids' }] })
    return mock.response(400, { error: 'InvalidRequest', message: 'unknown' })
  })
}
const calls = (http: any, part: string) => http.calls.filter(([url]: any) => String(url).includes(part)).map(([url]: any) => String(url))
const render = (app: any) => words(get(app, makeContext()))
const button = (role: string) => makeContext({ event: 'button', payload: { label: 'KEY', role, action: 'press' } })

describe('reading the Feeds setting', () => {
  test('a handle, a feed link, a list link, an at:// address, trending, and what is none of these', () => {
    expect(sourceOf('@bsky.app')).toMatchObject({ kind: 'author', ref: 'bsky.app' })
    expect(sourceOf('https://bsky.app/profile/bsky.app/feed/whats-hot')).toMatchObject({ kind: 'feed', ref: 'at://bsky.app/app.bsky.feed.generator/whats-hot' })
    expect(sourceOf('bsky.app/profile/did:plc:x/lists/3abc')).toMatchObject({ kind: 'list', ref: 'at://did:plc:x/app.bsky.graph.list/3abc' })
    expect(sourceOf('at://did:plc:x/app.bsky.feed.generator/art')).toMatchObject({ kind: 'feed' })
    expect(sourceOf('Trending').kind).toBe('trending')
    expect(sourceOf('my favorite feed').kind).toBe('bad')
    expect(sourceOf('https://bsky.app/profile/a.bsky.social/post/3k').kind).toBe('bad')
  })
  test('empty is Discover; comments and blank lines are skipped; at most eight tabs', () => {
    expect(sourcesOf('')).toMatchObject([{ kind: 'feed', ref: DISCOVER, label: 'Discover' }])
    expect(sourcesOf('# mine\n\nbsky.app\ntrending').map((s) => s.kind)).toEqual(['author', 'trending'])
    expect(sourcesOf(Array.from({ length: 12 }, (_, i) => `p${i}.bsky.social`).join('\n')).length).toBe(8)
  })
  test('the Open setting takes a post link, a person, a feed', () => {
    expect(targetOf('https://bsky.app/profile/ana.bsky.social/post/3kx')).toMatchObject({ kind: 'post', ref: 'at://ana.bsky.social/app.bsky.feed.post/3kx' })
    expect(targetOf('@ana.bsky.social')).toMatchObject({ kind: 'profile', ref: 'ana.bsky.social' })
    expect(targetOf('https://bsky.app/profile/bsky.app/feed/whats-hot')?.kind).toBe('feed')
    expect(targetOf('hello there')).toBe(null)
  })
})

describe('a post', () => {
  test('facets are cut at UTF-8 byte offsets, emoji and accents before them included', () => {
    const text = 'Café 🌄 see #dusk and @ana.bsky.social'
    const bytes = (s: string) => new TextEncoder().encode(s).length
    const at = (part: string) => ({ byteStart: bytes(text.slice(0, text.indexOf(part))), byteEnd: bytes(text.slice(0, text.indexOf(part) + part.length)) })
    const pieces = piecesOf(text, [
      { index: at('#dusk'), features: [{ $type: 'app.bsky.richtext.facet#tag', tag: 'dusk' }] },
      { index: at('@ana.bsky.social'), features: [{ $type: 'app.bsky.richtext.facet#mention', did: 'did:plc:ana' }] },
    ])
    expect(pieces).toEqual([['Café 🌄 see ', ''], ['#dusk', 't', 'dusk'], [' and ', ''], ['@ana.bsky.social', 'm', 'did:plc:ana']])
  })
  test('pictures are asked of the CDN at its sizes, as JPEG', () => {
    expect(sized(`${CDN}/avatar/plain/did:plc:a/bafk`, 'avatar_thumbnail')).toBe(`${CDN}/avatar_thumbnail/plain/did:plc:a/bafk@jpeg`)
    expect(sized(`${CDN}/feed_thumbnail/plain/did:plc:a/bafk@webp`, 'feed_fullsize')).toBe(`${CDN}/feed_fullsize/plain/did:plc:a/bafk@jpeg`)
    expect(sized('https://example.org/a.png', 'avatar')).toBe('https://example.org/a.png')
  })
  test('labels: adult content hidden unless shown, signed-in-only and taken-down always, a warning hides the pictures', () => {
    expect(postOf(post('a', 'x', 'hi', { labels: ['sexual'] }), false)).toBe(null)
    expect(postOf(post('a', 'x', 'hi', { labels: ['sexual'] }), true)).not.toBe(null)
    expect(postOf(post('a', 'x', 'hi', { authorLabels: ['!no-unauthenticated'] }), true)).toBe(null)
    expect(postOf(post('a', 'x', 'hi', { labels: ['!hide'] }), true)).toBe(null)
    expect(postOf(post('a', 'x', 'hi', { labels: ['!warn'] }), false)?.w).toBe(true)
  })
  test('a thread puts the author\'s own replies first, then the most liked', () => {
    const reply = (id: string, who: string, likes: number) => ({ $type: 'app.bsky.feed.defs#threadViewPost', post: { ...post(id, who, id), likeCount: likes } })
    bluesky({
      getPostThread: () =>
        mock.json({ thread: { $type: 'app.bsky.feed.defs#threadViewPost', post: post('root', 'ana', 'root'), replies: [reply('r1', 'ben', 5), reply('r2', 'cy', 50), reply('r3', 'ana', 1), { $type: 'app.bsky.feed.defs#blockedPost' }] } }),
    })
    const read = readThread('at://did:plc:ana/app.bsky.feed.post/root', false)
    expect(read.thread?.replies.map((r) => r.u.split('/').pop())).toEqual(['r3', 'r2', 'r1'])
  })
  test('what went wrong, in words', () => {
    expect(problemOf({ status: 0, error: 'Local network access is off for this frame' })).toMatch(/Local network access/)
    expect(problemOf({ status: 0, error: 'connection refused' })).toMatch(/Could not reach Bluesky/)
    expect(problemOf({ status: 400, data: { message: 'could not find feed' } })).toMatch(/no such feed/)
    expect(problemOf({ status: 400, data: { message: 'Profile not found' } }, '@x.bsky.social')).toBe('No Bluesky account @x.bsky.social.')
    expect(problemOf({ status: 403 })).toMatch(/signed in/)
    expect(problemOf({ status: 429, headers: { 'ratelimit-reset': String(T0 / 1000 + 240) } })).toMatch(/4 minutes/)
  })
})

describe('the feed', () => {
  test('with nothing set it reads one small page of Discover and leaves out what it should, saying so', () => {
    const http = bluesky()
    const app = makeApp()
    const text = render(app)
    expect(calls(http, 'getFeed?')).toEqual([`https://public.api.bsky.app/xrpc/app.bsky.feed.getFeed?feed=${encodeURIComponent(DISCOVER)}&limit=15`])
    expect(text).toContain('Morning light on the bay')
    expect(text).not.toContain('Labeled')
    expect(text).not.toContain('Signed-in only')
    expect(text).toContain('2 posts not shown')
    expect(app.nextSleep).toBe(900)
  })
  test('an ESP32 reads ten posts a page', () => {
    const http = bluesky()
    render(makeApp({ frame: { embedded: true } }))
    expect(calls(http, 'getFeed?')[0]).toContain('limit=10')
  })
  test('Show adult content shows the labeled post, never the signed-in-only one', () => {
    bluesky()
    const text = render(makeApp({ state: { adult: 'show' } }))
    expect(text).toContain('Labeled')
    expect(text).not.toContain('Signed-in only')
  })
  test('a feed named by its maker\'s handle is resolved once, the tab names read once', () => {
    const http = bluesky()
    const app = makeApp({ state: { feeds: 'https://bsky.app/profile/maker.example/feed/art\nana.bsky.social' } })
    render(app)
    render(app)
    expect(calls(http, 'resolveHandle').length).toBe(1)
    expect(calls(http, 'getFeed?')[0]).toContain(encodeURIComponent('at://did:plc:maker/app.bsky.feed.generator/art'))
    expect(calls(http, 'getProfiles').length).toBe(1)
  })
  test('the list is read again when due, not while someone scrolls it', () => {
    const http = bluesky()
    const app = makeApp()
    render(app)
    clock += 16 * 60000
    frameos.remember('touched', clock - 30000)
    render(app)
    expect(calls(http, 'getFeed?').length).toBe(1)
    clock += 5 * 60000
    render(app)
    expect(calls(http, 'getFeed?').length).toBe(2)
  })
  test('More posts reads the next page by its cursor', () => {
    const http = bluesky()
    const app = makeApp()
    render(app)
    frameos.remember('asks', ['more'])
    render(app)
    expect(calls(http, 'getFeed?')[1]).toContain('cursor=next1')
  })
})

describe('tabs', () => {
  test('the Feed setting picks a tab by number or name', () => {
    const http = bluesky()
    render(makeApp({ state: { feeds: 'discover\ntrending', feed: '2' } }))
    expect(calls(http, 'getTrendingTopics').length).toBe(1)
    expect(calls(http, 'getFeed?').length).toBe(0)
  })
  test('a tab picked on the frame holds until the setting changes', () => {
    bluesky()
    const app = makeApp({ state: { feeds: 'discover\ntrending', feed: '1' } })
    render(app)
    frameos.remember('asks', ['tab:1'])
    expect(render(app)).toContain('Geminids')
    expect(render(app)).toContain('Geminids')
    app.state.feed = 'discover'
    expect(render(app)).toContain('Morning light on the bay')
  })
  test('a line that is no feed says what the setting takes', () => {
    bluesky()
    expect(render(makeApp({ state: { feeds: 'my favorite feed' } }))).toContain('is not a feed')
  })
})

describe('one post at a time', () => {
  test('a post, then the next after the cycle, then the feed again from its top', () => {
    const http = bluesky({ 'cursor=next1': () => mock.json({ feed: [] }) })
    const app = makeApp({ state: { look: 'one', cycle: 5 } })
    expect(render(app)).toContain('Morning light on the bay')
    expect(app.nextSleep).toBe(300)
    clock += 5 * 60000
    expect(render(app)).toContain('A quiet afternoon')
    clock += 5 * 60000
    expect(render(app)).toContain('Third post shown')
    clock += 5 * 60000
    expect(render(app)).toContain('Morning light on the bay')
    expect(calls(http, 'getFeed?').length).toBe(3)
  })
  test('the knob walks the posts and its press opens the thread; Back comes back to the post', () => {
    const http = bluesky()
    const app = makeApp({ state: { look: 'one' } })
    render(app)
    expect(onEvent(app, button('next'))).toBe(true)
    expect(render(app)).toContain('A quiet afternoon')
    expect(onEvent(app, button('primary'))).toBe(true)
    render(app)
    expect(calls(http, 'getPostThread')[0]).toContain(encodeURIComponent('at://did:plc:ben/app.bsky.feed.post/p2'))
    expect(onEvent(app, button('back'))).toBe(true)
    expect(render(app)).toContain('A quiet afternoon')
  })
  test('in the list the keys are the ring\'s, and Back closes what is open', () => {
    bluesky()
    const app = makeApp()
    render(app)
    expect(onEvent(app, button('next'))).toBe(false)
    frameos.remember('nav', { stack: [{ k: 'thread', u: 'at://did:plc:ana/app.bsky.feed.post/p1' }], n: 1, back: false })
    frameos.remember('touched', clock)
    render(app)
    expect(onEvent(app, button('back'))).toBe(true)
    expect(frameos.recall('nav').stack.length).toBe(0)
  })
})

describe('the settings, for a frame nobody touches', () => {
  test('Open shows a post once and empties itself', () => {
    const http = bluesky()
    const app = makeApp({ state: { open: 'https://bsky.app/profile/ana.bsky.social/post/p1' } })
    const text = render(app)
    expect(calls(http, 'getPostThread')[0]).toContain(encodeURIComponent('at://ana.bsky.social/app.bsky.feed.post/p1'))
    expect(text).toContain('Post')
    expect(app.state.open).toBe('')
  })
  test('Open with something it cannot open says so, and empties itself', () => {
    bluesky()
    const app = makeApp({ state: { open: 'hello there' } })
    expect(render(app)).toContain('is not a link to a post')
    expect(app.state.open).toBe('')
  })
  test('what is open goes back to the feed when nobody touched the frame for a while', () => {
    bluesky()
    const app = makeApp({ state: { open: '@ana.bsky.social', returnAfter: 30 } })
    render(app)
    expect(frameos.recall('nav').stack.length).toBe(1)
    clock += 31 * 60000
    expect(render(app)).toContain('Morning light on the bay')
  })
})

describe('when it goes wrong', () => {
  test('no network: the page says so and tries again after one, then two minutes', () => {
    bluesky({ 'getFeed?': () => ({ status: 0, error: 'connection refused' }) })
    const app = makeApp()
    expect(render(app)).toContain('Could not reach Bluesky')
    expect(app.nextSleep).toBe(60)
    clock += 61000
    render(app)
    expect(app.nextSleep).toBe(120)
  })
  test('asked to slow down, it sends nothing until the time Bluesky named', () => {
    const http = bluesky({ 'getFeed?': () => mock.response(429, { error: 'RateLimitExceeded' }, { headers: { 'ratelimit-reset': String(T0 / 1000 + 600) } }) })
    const app = makeApp()
    expect(render(app)).toContain('slow down')
    clock += 2 * 60000
    frameos.remember('asks', ['refresh'])
    render(app)
    expect(calls(http, 'getFeed?').length).toBe(1)
  })
  test('a feed that is not there', () => {
    bluesky({ 'getFeed?': () => mock.response(400, { error: 'InvalidRequest', message: 'could not find feed' }) })
    expect(render(makeApp({ state: { feeds: 'at://did:plc:x/app.bsky.feed.generator/nope' } }))).toContain('Bluesky has no such feed')
  })
  test('a person that is not there', () => {
    bluesky({ getAuthorFeed: () => mock.response(400, { error: 'InvalidRequest', message: 'Profile not found' }) })
    expect(render(makeApp({ state: { feeds: 'nobody.bsky.social' } }))).toContain('No Bluesky account @nobody.bsky.social')
  })
})
