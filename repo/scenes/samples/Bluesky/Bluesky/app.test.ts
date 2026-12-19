import { get, onEvent } from './app'
import { DISCOVER, piecesOf, postOf, problemOf, readThread, sized, sourceOf, sourcesOf, targetOf } from './bluesky'
import { MAX_GRAPHEMES, graphemes, replyOf, writePost } from './compose'
import { postRow } from './screens'
import { expOf, mayTry } from './session'
import { sizesOf, themeOf } from './ui'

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
    expect(targetOf('hello there')).toMatchObject({ kind: 'search', ref: 'hello there' })
    expect(targetOf('')).toBe(null)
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
  test('the list is read again when due; while someone reads it, newer posts are offered at its top instead', () => {
    let first = true
    const http = bluesky({
      'getFeed?': () => {
        const answer = first ? FEED : { feed: [{ post: post('n1', 'fay', 'Brand new') }, { post: post('n2', 'gil', 'Newer still') }, ...FEED.feed], cursor: 'next1' }
        first = false
        return mock.json(answer)
      },
    })
    const app = makeApp()
    render(app)
    clock += 16 * 60000
    frameos.remember('touched', clock - 30000)
    const text = render(app)
    expect(calls(http, 'getFeed?').length).toBe(2)
    expect(text).not.toContain('Brand new')
    expect(text).toContain('2 new posts')
    frameos.remember('asks', ['fresh'])
    expect(render(app)).toContain('Brand new')
    expect(calls(http, 'getFeed?').length).toBe(2)
    clock += 20 * 60000
    render(app)
    expect(calls(http, 'getFeed?').length).toBe(3)
  })
  test('near the end of the list the next page is read by its cursor', () => {
    const http = bluesky()
    const app = makeApp()
    render(app)
    frameos.remember('asks', ['more:home:0'])
    render(app)
    expect(calls(http, 'getFeed?')[1]).toContain('cursor=next1')
  })
  test('a long list lets its newest posts go to keep the frame\'s memory, and says so at its top', () => {
    let page = 0
    bluesky({
      'getFeed?': () => {
        page++
        return mock.json({ feed: Array.from({ length: 10 }, (_, i) => ({ post: post(`q${page}-${i}`, 'ana', `Post ${page}.${i}`) })), cursor: `c${page}` })
      },
    })
    const app = makeApp({ frame: { embedded: true } })
    render(app)
    for (let i = 0; i < 5; i++) {
      frameos.remember('asks', ['more:home:0'])
      render(app)
    }
    const list = frameos.recall('home')
    expect(list.posts.length).toBe(40)
    expect(list.dropped).toBe(20)
    expect(list.posts[0].u).toContain('q3-0')
    expect(render(app)).toContain('were let go')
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
  test('Open with words searches for them, and empties itself', () => {
    const http = bluesky({ searchActors: () => mock.json({ actors: [person('ana')] }) })
    const app = makeApp({ state: { open: 'ana' } })
    expect(render(app)).toContain('@ana.bsky.social')
    expect(calls(http, 'searchActors')[0]).toContain('q=ana')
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

// ---------------------------------------------------------------- signed in
// An account's side, shaped as its PDS answers (com.atproto.server.*,
// app.bsky.* through the PDS, chat.bsky.* proxied to Bluesky's chat
// service); the refused sign-in as bsky.social answered a made-up one.
const PDS = 'https://pds.example'
const ME = { did: 'did:plc:me', handle: 'me.bsky.social' }
const PASSWORD = 'abcd-efgh-ijkl-mnop'
const session = (n: number) => ({
  ...ME, accessJwt: `acc${n}`, refreshJwt: `ref${n}`, active: true, email: 'me@example.org',
  didDoc: { id: ME.did, service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: PDS }] },
})
const REFUSED = { error: 'AuthenticationRequired', message: 'Invalid identifier or password' }
const PREFS = {
  preferences: [
    { $type: 'app.bsky.actor.defs#savedFeedsPrefV2', items: [{ id: '1', type: 'timeline', value: 'following', pinned: true }, { id: '2', type: 'feed', value: DISCOVER, pinned: true }] },
    { $type: 'app.bsky.actor.defs#adultContentPref', enabled: false },
    { $type: 'app.bsky.actor.defs#mutedWordsPref', items: [{ value: 'quiet', targets: ['content'], actorTarget: 'all' }] },
  ],
}
function account(answers: Answers = {}) {
  return bluesky({
    ...answers,
    createSession: answers.createSession || (() => mock.json(session(1))),
    refreshSession: answers.refreshSession || (() => mock.json(session(2))),
    deleteSession: () => mock.json({}),
    getPreferences: answers.getPreferences || (() => mock.json(PREFS)),
    getTimeline: answers.getTimeline || (() => mock.json(FEED)),
    getUnreadCount: answers.getUnreadCount || (() => mock.json({ count: 0 })),
    listConvos: answers.listConvos || (() => mock.json({ convos: [] })),
    'actor.getProfile?': answers['actor.getProfile?'] || (() => mock.json({ ...person('me'), did: ME.did, handle: ME.handle, displayName: 'Me' })),
    createRecord: answers.createRecord || ((url) => mock.json({ uri: `at://${ME.did}/x/r${url.length}`, cid: 'cr' })),
    deleteRecord: () => mock.json({}),
  })
}
// A press on the frame: what it asks, and the frame touched.
const tap = (asks: any[]) => {
  frameos.remember('asks', asks)
  frameos.remember('touched', clock)
}
const signedIn = (state: any = {}, frame: any = {}) => makeApp({ state: { account: 'me.bsky.social', appPassword: PASSWORD, ...state }, frame })
const sent = (http: any, part: string) => http.calls.filter(([url]: any) => String(url).includes(part)).map(([url, options]: any) => ({ url: String(url), ...(options || {}), json: options && options.body ? JSON.parse(options.body) : null }))

describe('signing in', () => {
  test('from the settings, once: at bsky.social for its handle, then the account\'s server with its token; the password is not kept', () => {
    const http = account()
    const app = signedIn()
    const text = render(app)
    render(app)
    const signs = sent(http, 'createSession')
    expect(signs.length).toBe(1)
    expect(signs[0].url).toBe('https://bsky.social/xrpc/com.atproto.server.createSession')
    expect(signs[0].method).toBe('POST')
    expect(signs[0].json).toEqual({ identifier: 'me.bsky.social', password: PASSWORD })
    const timeline = sent(http, 'getTimeline')[0]
    expect(timeline.url).toContain(`${PDS}/xrpc/app.bsky.feed.getTimeline`)
    expect(timeline.headers.Authorization).toBe('Bearer acc1')
    expect(text).toContain('Following')
    expect(JSON.stringify(app.state.auth)).toContain(ME.did)
    expect(JSON.stringify(app.state.auth)).not.toContain(PASSWORD)
  })
  test('an account on a server of its own signs in there, found from its DID document', () => {
    const http = account({
      resolveHandle: () => mock.json({ did: 'did:plc:alex' }),
      'plc.directory/did:plc:alex': () => mock.json({ id: 'did:plc:alex', service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.alex.example' }] }),
    })
    render(signedIn({ account: 'alex.example' }))
    expect(sent(http, 'createSession')[0].url).toBe('https://pds.alex.example/xrpc/com.atproto.server.createSession')
  })
  test('a refused app password is said in words and not sent again; a new one is tried', () => {
    const http = account({ createSession: () => mock.response(401, REFUSED, { headers: { 'ratelimit-limit': '10', 'ratelimit-remaining': '9', 'ratelimit-policy': '10;w=86400' } }) })
    const app = signedIn({ feeds: 'following' })
    expect(render(app)).toContain('did not take that account')
    clock += 5 * 60000
    render(app)
    expect(sent(http, 'createSession').length).toBe(1)
    app.state.appPassword = 'wxyz-wxyz-wxyz-wxyz'
    render(app)
    expect(sent(http, 'createSession').length).toBe(2)
  })
  test('an account that asks for a code from email, one taken down, one deactivated', () => {
    account({ createSession: () => mock.response(401, { error: 'AuthFactorTokenRequired', message: 'A sign in code has been sent to your email address' }) })
    expect(render(signedIn({ feeds: 'following' }))).toContain('An app password signs in without it')
    account({ createSession: () => mock.response(401, { error: 'AccountTakedown', message: 'Account has been taken down' }) })
    expect(render(signedIn({ feeds: 'following' }))).toContain('taken this account down')
    const http = account({ createSession: () => mock.json({ ...session(1), active: false, status: 'deactivated' }) })
    expect(render(signedIn({ feeds: 'following' }))).toContain('deactivated')
    expect(sent(http, 'deleteSession').length).toBe(1)
  })
  test('a token that ran out is renewed with the refresh token, and the call made again', () => {
    let first = true
    const http = account({
      getTimeline: () => {
        if (first) {
          first = false
          return mock.response(400, { error: 'ExpiredToken', message: 'Token has expired' })
        }
        return mock.json(FEED)
      },
    })
    const app = signedIn()
    expect(render(app)).toContain('Morning light on the bay')
    expect(sent(http, 'refreshSession')[0].headers.Authorization).toBe('Bearer ref1')
    const timeline = sent(http, 'getTimeline')
    expect(timeline.map((each: any) => each.headers.Authorization)).toEqual(['Bearer acc1', 'Bearer acc2'])
    expect(app.state.auth.s.access).toBe('acc2')
  })
  test('a token the server no longer takes is renewed once too', () => {
    let first = true
    const http = account({
      getTimeline: () => {
        if (first) {
          first = false
          return mock.response(401, { error: 'InvalidToken', message: 'Token could not be verified' })
        }
        return mock.json(FEED)
      },
    })
    expect(render(signedIn())).toContain('Morning light on the bay')
    expect(sent(http, 'refreshSession').length).toBe(1)
  })
  test('a token about to run out is renewed before anything is read', () => {
    const http = account()
    const app = signedIn()
    render(app)
    clock += 59 * 60000
    tap(['refresh'])
    render(app)
    expect(sent(http, 'refreshSession').length).toBe(1)
    expect(sent(http, 'getTimeline').pop().headers.Authorization).toBe('Bearer acc2')
  })
  test('a revoked app password signs the frame out; the settings\' one is tried once more, and then not again', () => {
    let refused = false
    const http = account({
      getTimeline: () => mock.response(400, { error: 'ExpiredToken', message: 'Token has expired' }),
      refreshSession: () => mock.response(400, { error: 'ExpiredToken', message: 'Token has been revoked' }),
      createSession: () => (refused ? mock.response(401, REFUSED) : ((refused = true), mock.json(session(1)))),
    })
    const app = signedIn({ feeds: 'following' })
    render(app)
    expect(app.state.auth.s).toBe(null)
    clock += 2 * 60000
    expect(render(app)).toContain('revoked is refused too')
    clock += 2 * 60000
    render(app)
    expect(sent(http, 'createSession').length).toBe(2)
  })
  test('emptying the app password signs out; so does Sign out, which empties it', () => {
    const http = account()
    const app = signedIn()
    render(app)
    app.state.appPassword = ''
    render(app)
    expect(sent(http, 'deleteSession').length).toBe(1)
    expect(app.state.auth.s).toBeFalsy()
    app.state.appPassword = PASSWORD
    clock += 2 * 60000
    render(app)
    expect(app.state.auth.s.did).toBe(ME.did)
    tap(['signout'])
    render(app)
    expect(sent(http, 'deleteSession').length).toBe(2)
    expect(app.state.appPassword).toBe('')
    render(app)
    expect(sent(http, 'createSession').length).toBe(2)
  })
  test('on its own screen: the account and app password typed, Sign in pressed', () => {
    const http = account()
    const app = makeApp()
    render(app)
    tap(['go:notes'])
    expect(render(app)).toContain('Sign in to Bluesky')
    frameos.remember('typed', { id: '@Me.bsky.social', pw: PASSWORD })
    tap(['signin'])
    render(app)
    expect(sent(http, 'createSession')[0].json.identifier).toBe('me.bsky.social')
    expect(app.state.account).toBe('me.bsky.social')
    expect(frameos.recall('typed').pw).toBe('')
    expect(frameos.recall('nav').stack.length).toBe(0)
    expect(app.state.auth.s.from).toBe('frame')
  })
  test('sign-ins are held to one a minute, five an hour and twelve a day; one pressed by hand only to the last two', () => {
    expect(mayTry([], false, T0)).toBe(0)
    expect(mayTry([T0 - 30000], false, T0)).toBe(T0 + 30000)
    expect(mayTry([T0 - 30000], true, T0)).toBe(0)
    const hour = [5, 4, 3, 2, 1].map((m) => T0 - m * 60000)
    expect(mayTry(hour, true, T0)).toBe(hour[0] + 3600000)
    expect(mayTry(Array.from({ length: 12 }, (_, i) => T0 - (12 - i) * 3600000), true, T0)).toBe(T0 - 12 * 3600000 + 86400000)
  })
  test('when a token runs out is read from its middle', () => {
    expect(expOf('eyJhbGciOiJFUzI1NksifQ.eyJzdWIiOiJkaWQ6cGxjOm1lIiwiZXhwIjoxNzk3NzgyNDAwfQ.sig')).toBe(1797782400 * 1000)
    expect(expOf('not a token')).toBe(0)
  })
})

describe('signed in', () => {
  test('the tabs are the account\'s pinned feeds and lists, as Bluesky\'s app shows them', () => {
    const saved = [
      { t: 'timeline', v: 'following', p: true },
      { t: 'feed', v: DISCOVER, p: true },
      { t: 'list', v: 'at://did:plc:ana/app.bsky.graph.list/art', p: true },
    ]
    expect(sourcesOf('', saved).map((each) => each.kind)).toEqual(['following', 'feed', 'list'])
    expect(sourcesOf('', []).map((each) => each.kind)).toEqual(['following'])
    expect(sourcesOf('trending', saved).map((each) => each.kind)).toEqual(['trending'])
  })
  test('the account\'s muted words and its adult content setting leave posts out, whatever the frame says', () => {
    account()
    const text = render(signedIn({ adult: 'show' }))
    expect(text).toContain('Morning light on the bay')
    expect(text).not.toContain('A quiet afternoon')
    expect(text).not.toContain('Labeled')
  })
  test('notifications: likes of one post together as the app shows them, the count on the bar, seen once read', () => {
    const subject = FEED.feed[0].post.uri
    const like = (who: string, at: number) => ({ uri: `at://did:plc:${who}/app.bsky.feed.like/l${who}`, cid: 'l', author: person(who), reason: 'like', reasonSubject: subject, record: {}, isRead: false, indexedAt: new Date(T0 - at * 60000).toISOString() })
    const http = account({
      getUnreadCount: () => mock.json({ count: 4 }),
      listNotifications: () => mock.json({ notifications: [like('ben', 1), like('cy', 2), like('dee', 3), { ...like('eve', 4), reason: 'follow', reasonSubject: undefined, uri: 'at://did:plc:eve/app.bsky.graph.follow/f' }] }),
      getPosts: () => mock.json({ posts: [FEED.feed[0].post] }),
      updateSeen: () => mock.json({}),
    })
    const app = signedIn()
    expect(render(app)).toContain('4')
    tap(['go:notes'])
    const text = render(app)
    expect(text).toContain('Ben and 2 others liked your post')
    expect(text).toContain('Eve followed you')
    expect(sent(http, 'updateSeen')[0].method).toBe('POST')
  })
  test('a like is made with the post\'s address and version, and undone by its record', () => {
    const http = account()
    const app = signedIn()
    render(app)
    const p1 = FEED.feed[0].post
    tap([{ a: 'like', u: p1.uri, c: p1.cid, lk: '' }])
    render(app)
    const made = sent(http, 'createRecord')[0]
    expect(made.json).toMatchObject({ repo: ME.did, collection: 'app.bsky.feed.like', record: { $type: 'app.bsky.feed.like', subject: { uri: p1.uri, cid: p1.cid } } })
    const uri = frameos.recall('edits').p[p1.uri].lk
    tap([{ a: 'like', u: p1.uri, c: p1.cid, lk: uri }])
    render(app)
    expect(sent(http, 'deleteRecord')[0].json).toMatchObject({ repo: ME.did, collection: 'x', rkey: uri.split('/').pop() })
    expect(frameos.recall('edits').p[p1.uri].lk).toBe('')
  })
  test('follow and unfollow', () => {
    const http = account()
    const app = signedIn()
    render(app)
    tap([{ a: 'follow', d: 'did:plc:ana', fw: '' }])
    render(app)
    expect(sent(http, 'createRecord')[0].json).toMatchObject({ collection: 'app.bsky.graph.follow', record: { subject: 'did:plc:ana' } })
    tap([{ a: 'follow', d: 'did:plc:ana', fw: frameos.recall('edits').f['did:plc:ana'].fw }])
    render(app)
    expect(sent(http, 'deleteRecord').length).toBe(1)
  })
  test('a reply names its thread\'s root and parent, and its links, mentions and tags by their UTF-8 bytes', () => {
    const http = account({ resolveHandle: () => mock.json({ did: 'did:plc:ana' }) })
    const app = signedIn()
    render(app)
    const parent = postOf({ ...FEED.feed[1].post, record: { ...FEED.feed[1].post.record, reply: { root: { uri: 'at://did:plc:root/app.bsky.feed.post/r', cid: 'cr' }, parent: { uri: 'at://x', cid: 'y' } } } }, false)
    tap([{ a: 'reply', r: replyOf(parent!) }])
    expect(render(app)).toContain('Reply')
    const text = 'Café 🌄 #dusk @ana.bsky.social example.org'
    frameos.remember('typed', { ...frameos.recall('typed'), post: text })
    tap([{ a: 'post' }])
    expect(render(app)).toContain('Your reply is posted.')
    const record = sent(http, 'createRecord')[0].json.record
    expect(record.reply).toEqual({ root: { uri: 'at://did:plc:root/app.bsky.feed.post/r', cid: 'cr' }, parent: { uri: FEED.feed[1].post.uri, cid: FEED.feed[1].post.cid } })
    const bytes = (part: string) => new TextEncoder().encode(text.slice(0, text.indexOf(part))).length
    const facet = (part: string) => record.facets.find((each: any) => each.index.byteStart === bytes(part))
    expect(facet('#dusk').features[0]).toEqual({ $type: 'app.bsky.richtext.facet#tag', tag: 'dusk' })
    expect(facet('@ana').features[0]).toEqual({ $type: 'app.bsky.richtext.facet#mention', did: 'did:plc:ana' })
    expect(facet('example.org').features[0]).toEqual({ $type: 'app.bsky.richtext.facet#link', uri: 'https://example.org' })
    expect(facet('#dusk').index.byteEnd - facet('#dusk').index.byteStart).toBe(5)
  })
  test('a post is 300 characters at most, counted as people see them', () => {
    expect(graphemes('👨‍👩‍👧‍👦')).toBe(1)
    expect(graphemes('🇧🇪🇪🇪')).toBe(2)
    expect(graphemes('e\u0301te\u0301')).toBe(3)
    expect(graphemes('👍🏽')).toBe(1)
    const http = account()
    expect(writePost(ME.did, 'a'.repeat(MAX_GRAPHEMES + 1), null).problem).toContain('300')
    expect(writePost(ME.did, '   ', null).problem).toBeTruthy()
    expect(sent(http, 'createRecord').length).toBe(0)
  })
  test('the Post setting posts once and empties itself; signed out, it says what it needs', () => {
    const http = account()
    const app = signedIn({ post: 'Hello from the kitchen' })
    expect(render(app)).toContain('Posted')
    expect(sent(http, 'createRecord')[0].json.record.text).toBe('Hello from the kitchen')
    expect(app.state.post).toBe('')
    render(app)
    expect(sent(http, 'createRecord').length).toBe(1)
    bluesky()
    const out = makeApp({ state: { post: 'Hello' } })
    expect(render(out)).toContain('needs the frame signed in')
    expect(out.state.post).toBe('')
  })
  test('search: signed out finds people on the public API; signed in, posts at the account\'s server; a tag tapped searches it', () => {
    const out = bluesky({ searchActors: () => mock.json({ actors: [person('ana')] }) })
    const app = makeApp()
    render(app)
    tap([{ a: 'search', q: 'ana' }])
    expect(render(app)).toContain('Searching posts needs the frame signed in')
    expect(calls(out, 'searchActors')[0]).toContain('https://public.api.bsky.app/xrpc/app.bsky.actor.searchActors?q=ana')
    const http = account({ searchPosts: () => mock.json({ posts: [FEED.feed[0].post] }) })
    const app2 = signedIn()
    render(app2)
    tap([{ a: 'search', q: '#dusk' }])
    expect(render(app2)).toContain('Morning light on the bay')
    expect(sent(http, 'searchPosts')[0].url).toContain(`${PDS}/xrpc/app.bsky.feed.searchPosts?q=%23dusk`)
  })
  test('chat goes to Bluesky\'s chat service through the account\'s server; an app password without it is told how', () => {
    const convo = { id: 'c1', rev: '1', members: [{ ...person('me'), did: ME.did }, person('ana')], lastMessage: { id: 'm1', text: 'See you Saturday', sender: { did: 'did:plc:ana' }, sentAt: new Date(T0 - 60000).toISOString() }, unreadCount: 1, muted: false }
    const http = account({
      listConvos: () => mock.json({ convos: [convo] }),
      getMessages: () => mock.json({ messages: [convo.lastMessage] }),
      sendMessage: () => mock.json({ id: 'm2', text: 'ok', sender: { did: ME.did }, sentAt: new Date(T0).toISOString() }),
      updateRead: () => mock.json({ convo }),
    })
    const app = signedIn()
    render(app)
    tap(['go:chat'])
    expect(render(app)).toContain('See you Saturday')
    expect(sent(http, 'listConvos')[0].headers['atproto-proxy']).toBe('did:web:api.bsky.chat#bsky_chat')
    frameos.remember('nav', { stack: [{ k: 'convo', id: 'c1', name: 'Ana' }], n: 9, back: false })
    render(app)
    frameos.remember('typed', { 'm:c1': 'On my way' })
    tap([{ a: 'send', id: 'c1' }])
    render(app)
    const message = sent(http, 'sendMessage')[0]
    expect(message.json).toMatchObject({ convoId: 'c1', message: { text: 'On my way' } })
    expect(message.headers['atproto-proxy']).toBe('did:web:api.bsky.chat#bsky_chat')
    account({ listConvos: () => mock.response(400, { error: 'InvalidToken', message: 'Bad token method' }) })
    const denied = signedIn()
    render(denied)
    tap(['go:chat'])
    expect(render(denied)).toContain('Allow access to your direct messages')
  })
  test('a screen with fields keeps Backspace for them; elsewhere it goes back', () => {
    account()
    const app = signedIn()
    render(app)
    tap(['go:search'])
    render(app)
    expect(onEvent(app, makeContext({ event: 'keyDown', payload: { key: 'Backspace' } }))).toBe(false)
    frameos.remember('nav', { stack: [{ k: 'thread', u: FEED.feed[0].post.uri }], n: 7, back: false })
    render(app)
    expect(onEvent(app, makeContext({ event: 'keyDown', payload: { key: 'Backspace' } }))).toBe(true)
    expect(frameos.recall('nav').stack.length).toBe(0)
  })
  test('signed out, Following asks for a sign-in rather than failing', () => {
    bluesky()
    expect(render(makeApp({ state: { feeds: 'following' } }))).toContain('needs the frame signed in')
  })
})

describe('drawing a list', () => {
  test('a row is measured as tall as it is drawn: its words wrapped, its pictures and its buttons', () => {
    const app = makeApp()
    const f: any = { t: themeOf(app), z: sizesOf(480, 800, 1), W: 480, H: 800, now: T0, scale: 1, fast: true, s: { pictures: true }, me: ME, edits: { p: {}, f: {} }, dest: 'home' }
    const one = postOf(post('m1', 'ana', 'Short.'), false)!
    const long = postOf(post('m2', 'ana', 'A longer post that has to wrap onto a second line and then a third one at this narrow width, as it does.'), false)!
    const height = (p: any, w: number) => frameos.measure(postRow(f, p).el(w), { width: w }).height
    expect(height(long, 480)).toBeGreaterThan(height(one, 480) + 15)
    expect(height(long, 480)).toBeGreaterThan(height(long, 800))
    f.me = null
    expect(height(one, 480)).toBeGreaterThan(80)
  })
  test('a thread shows each reply\'s own first answer under it', () => {
    const http = account({
      getPostThread: () =>
        mock.json({
          thread: {
            $type: 'app.bsky.feed.defs#threadViewPost', post: post('root', 'ana', 'The root'),
            replies: [{ $type: 'app.bsky.feed.defs#threadViewPost', post: post('r1', 'ben', 'A question'), replies: [{ $type: 'app.bsky.feed.defs#threadViewPost', post: post('r2', 'ana', 'The answer'), replies: [] }] }],
          },
        }),
    })
    const app = signedIn()
    render(app)
    tap([])
    frameos.remember('nav', { stack: [{ k: 'thread', u: 'at://did:plc:ana/app.bsky.feed.post/root' }], n: 4, back: false })
    const text = render(app)
    expect(text.indexOf('A question')).toBeLessThan(text.indexOf('The answer'))
    expect(sent(http, 'getPostThread')[0].url).toContain('depth=2')
  })
})

describe('on e-paper', () => {
  test('a list is a page at a time: the keys walk a mark down it and on, the knob opens the post marked', () => {
    const http = bluesky()
    const app = makeApp({ frame: { fast: false } })
    const text = render(app)
    expect(text).toContain('Page 1')
    expect(onEvent(app, button('next'))).toBe(true)
    render(app)
    expect(onEvent(app, button('primary'))).toBe(true)
    const opened = render(app)
    expect(calls(http, 'getPostThread')[0]).toContain(encodeURIComponent('at://did:plc:ben/app.bsky.feed.post/p2'))
    expect(opened).toContain('Previous')
    expect(onEvent(app, button('back'))).toBe(true)
    expect(render(app)).toContain('A quiet afternoon')
  })
  test('the knob turns whole pages, and reads on before the last', () => {
    const http = bluesky({ 'cursor=next1': () => mock.json({ feed: FEED.feed.map((item) => ({ post: { ...item.post, uri: `${item.post.uri}x` } })) }) })
    const app = makeApp({ frame: { fast: false } })
    render(app)
    for (let i = 0; i < 3; i++) {
      expect(onEvent(app, makeContext({ event: 'wheel', payload: { deltaY: 1 } }))).toBe(true)
      render(app)
    }
    expect(calls(http, 'cursor=next1').length).toBe(1)
  })
})
