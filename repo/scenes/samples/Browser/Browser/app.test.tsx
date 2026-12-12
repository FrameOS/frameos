import { get, onEvent, normalize } from './app'
import { FIELD, FOLD, H, IMG, LI, LINK, NONE, P, PRE, ROW, SHIFT, blank, feed, feedPush, finish, idAt, jsonDoc, plain, plainPush, resolve, runsOf, sniff,
  tintsOf, bandOf, light, contrast, type Doc } from './page'
import { SLIM, reader } from './read'
import { cut, heightOf, pictureBox, reach, rowAt, rowOf, rows, widthOf } from './lay'

// Pages as the runtime's slimmer hands them over (docs/html-slim.md): a tag is <name a="v">, white space is one
// space. Hacker News's front page: its header row, a story's two lines, a search form.
const HN = '<html><head><title>Hacker News</title><link rel="alternate" type="application/rss+xml" title="RSS" href="index.rss"></head><body>' +
  '<table><tr><td><b><a href="news">Hacker News</a></b> <a href="newest">new</a></td></tr>' +
  '<tr><td>1.</td><td><a href="https://example.com/story">A story about frames</a> (<a href="from?site=example.com">example.com</a>)</td></tr>' +
  '<tr><td>42 points by <a href="user?id=marius">marius</a> | <a href="item?id=1">12 comments</a></td></tr></table>' +
  '<form action="//hn.algolia.com/">Search: <input type="text" name="q"></form></body></html>'

const STORY = '<html><head><title>A story</title></head><body><nav><ul><li><a href="/">Home</a></li><li><a href="/a">About</a></li>' +
  '<li><a href="/b">Blog</a></li><li><a href="/c">Contact</a></li></ul></nav><main><h1 id="top">A story about frames</h1>' +
  '<p>A page with <a href="/next">a link</a> and words after it.</p><img src="/pictures/frame.jpg" width="640" height="360" alt="A frame on a wall">' +
  '<p id="end">The end.</p></main></body></html>'

// Slimmed markup in pieces as it comes: text cut anywhere, a tag never.
function pieces(html: string, size: number): string[] {
  const out: string[] = []
  for (let at = 0; at < html.length; ) {
    let to = Math.min(html.length, at + size)
    if (to < html.length) {
      const lt = html.lastIndexOf('<', to - 1)
      if (lt > html.lastIndexOf('>', to - 1)) to = lt > at ? lt : html.indexOf('>', to) + 1
    }
    out.push(html.slice(at, to))
    at = to
  }
  return out
}

// The Doc of a page's slimmed markup, read whole or in pieces of `size`.
function read(html: string, size = 0, url = 'https://example.com/page', max?: number): Doc {
  const d = blank(url, max)
  const push = reader(d)
  if (size) for (const piece of pieces(html, size)) push(piece, false)
  push(size ? '' : html, true)
  return finish(d)
}

// Every string in the tree, in order.
function texts(node: any, into: string[] = []): string[] {
  if (node === null || node === undefined || node === false || node === true) return into
  if (typeof node === 'string' || typeof node === 'number') into.push(String(node))
  else if (Array.isArray(node)) node.forEach((child) => texts(child, into))
  else if (node.props) texts(node.props.children, into)
  return into
}

function find(node: any, test: (n: any) => boolean): any {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = find(child, test)
      if (hit) return hit
    }
    return null
  }
  if (test(node)) return node
  return node.props ? find(node.props.children, test) : null
}

// What the tree says, its spaces (the no-break ones at a link's edge too) as one.
const said = (tree: any) => texts(tree).join(' ').replace(/[\s ]+/g, ' ')
// The element that says `text` and takes a tap.
const tappable = (tree: any, text: string) =>
  find(tree, (n) => !!n.props && typeof n.props.onClick === 'function' && texts(n).join('').replace(/ /g, ' ').trim() === text)

type Served = { html?: string; text?: string; type?: string; status?: number; url?: string }
let asked: { url: string; init: any }[] = []
const realFetch = (globalThis as any).fetch

// Pages by address, each handed over as a runtime that streams hands a page over: in pieces, inside the call.
function serve(pages: Record<string, Served>, piece = 200) {
  asked = []
  const f: any = (url: string, init: any) => {
    asked.push({ url, init })
    const page = pages[url]
    // No answer at all: the promise rejects (here at once: a test has no later).
    if (!page) return { then: (_: any, no: any) => no(new TypeError('fetch failed: getaddrinfo ENOTFOUND')) }
    return new Promise((ok) => {
      const slimmed = page.html !== undefined && !!init.slim
      const info: any = { status: page.status || 200, url: page.url || url, headers: { 'content-type': page.type || 'text/html' }, done: false,
        bytes: 0, slim: slimmed ? 'html' : '' }
      const body = page.html ?? page.text ?? ''
      let go = true
      // Markup comes with its tags whole; text in any cut.
      for (const part of slimmed ? pieces(body, piece) : body.match(new RegExp(`[^]{1,${piece}}`, 'g')) || []) {
        go = init.onChunk(part, info) !== false
        if (!go) break
      }
      if (go) {
        info.done = true
        init.onChunk('', info)
      }
      ok({ status: info.status, ok: true, url: info.url })
    })
  }
  f.chunks = true
  ;(globalThis as any).fetch = f
}

afterEach(() => {
  ;(globalThis as any).fetch = realFetch
})

const PAGES: Record<string, Served> = {
  'https://news.ycombinator.com/': { html: HN },
  'https://example.com/story': { html: STORY },
}
const show = (app: any) => get(app, makeContext())
// A browser whose home page is Hacker News, its memory empty.
const browser = (home = 'https://news.ycombinator.com/') => makeApp({ state: { homepage: home } })

describe('a page from its slimmed markup', () => {
  it('is its blocks, links, fields and what the page says of itself', () => {
    const d = read(HN, 0, 'https://news.ycombinator.com/')
    expect(d.title).toBe('Hacker News')
    expect(d.feeds).toEqual(['index.rss', 'RSS'])
    expect(d.links.slice(1, 4)).toEqual(['news', 'newest', 'https://example.com/story'])
    expect(d.kind.slice(1)).toEqual([ROW, ROW, ROW, P, FIELD])
    expect(d.text[2]).toBe('1. A story about frames (example.com)')
    expect(runsOf(d, 2)).toEqual([0, 0, 3, 768, 23, 0, 25, 1024, 36, 0])
    expect(d.forms[0]).toEqual({ post: false, action: '//hn.algolia.com/', fields: [0] })
    expect(d.fields[0].name).toBe('q')
    expect(resolve(d.links[4], d.base)).toBe('https://news.ycombinator.com/from?site=example.com')
  })

  it('folds what is around the page, and what comes before its own part', () => {
    const d = read(STORY)
    // The navigation is a fold of its four links; the page's own part starts after it, so all before is one fold.
    expect(d.kind[0]).toBe(FOLD)
    expect(d.folds[d.meta[0] >> SHIFT].label).toBe('Top of the page')
    expect(d.kind[1]).toBe(FOLD)
    const nav = d.folds[d.meta[1] >> SHIFT]
    expect([nav.label, nav.links, nav.end - nav.at - 1]).toEqual(['Navigation', 4, 4])
    expect(idAt(d, 'top')).toBe(6)
    expect(idAt(d, 'nowhere')).toBe(-1)
    expect(d.kind[6]).toBe(H)
    expect(d.kind[8]).toBe(IMG)
    expect(d.imgs[0]).toEqual({ w: 640, h: 360, link: 0, src: '/pictures/frame.jpg', alt: 'A frame on a wall' })
  })

  it('folds a part named for a menu only when it is mostly links', () => {
    const part = (first: string) => read(`<div class="menu"><p>${first}</p><p>x</p><p>y</p></div>`).kind[1]
    expect(part('<a href="/a">one</a> <a href="/b">two</a> <a href="/c">three</a>')).toBe(FOLD)
    expect(part('A long paragraph that only mentions <a href="/a">a</a> <a href="/b">b</a> <a href="/c">c</a> somewhere in its many words')).toBe(NONE)
  })

  it('keeps a <details> as a fold under its summary, open if it was', () => {
    const d = read('<details open=""><summary>More about it</summary><p>one</p><p>two</p><p>three</p></details>')
    const f = d.folds[0]
    expect([d.kind[1], f.label, f.open]).toEqual([FOLD, 'More about it', true])
  })

  it('keeps the colors a page states: a palette, each block\u2019s stretches, its theme', () => {
    const d = read('<meta name="theme-color" content="#ff6600"><table><tr><td bgcolor="#ff6600">Hacker News</td></tr></table>' +
      '<p style="background:#f6f6ef">One <font color="green">green word</font></p><p>Plain</p>')
    expect(d.theme).toBe('#ff6600')
    expect(d.palette).toEqual(['', '#ff6600', '#f6f6ef', '#008000'])
    expect(tintsOf(d, 1)).toEqual([0, 0, 1])
    expect(bandOf(d, 1)).toBe(1)
    expect(tintsOf(d, 2)).toEqual([0, 0, 2, 4, 3, 2])
    expect(bandOf(d, 2)).toBe(0) // two stretches: no one color behind the whole block
    expect(tintsOf(d, 3)).toBe(null)
    expect(light('#ffffff') > 0.99 && light('#000000') < 0.01).toBe(true)
    expect(Math.round(contrast('#000000', '#ffffff'))).toBe(21)
  })

  it('stops at what it keeps', () => {
    const d = blank('https://example.com/', 50)
    const push = reader(d)
    expect(push('<p>' + 'word '.repeat(20) + '</p><p>never kept</p>', false)).toBe(false)
    expect(push('<p>nor this</p>', true)).toBe(false)
    expect(d.cut).toBe(true)
    expect(d.n).toBe(2)
  })

  it('says what a page its scripts write says of itself', () => {
    const d = read('<title>An article</title><script type="application/ld+json">{"@type":"NewsArticle","articleBody":"First paragraph.\\n\\nSecond \\"one\\"."}</script>')
    expect(d.text.slice(1)).toEqual(['An article', 'First paragraph.', 'Second "one".'])
  })

  it('has the runtime slim a page by what it reads', () => {
    // Every attribute asked for below is one the runtime keeps, and what is dropped whole is read nowhere.
    expect(SLIM.keep.split(' ')).toContain('href')
    expect(SLIM.classes.split(' ')).toContain('mw-editsection')
    expect(SLIM.drop.split(' ')).not.toContain('iframe') // a frame is a line that links to it
  })
})

// What the reader makes of markup, a rule a test: the page as the slimmer hands it over, and the Doc as text.
// A Doc as text, the way the rules below are written: a block a line (its kind and place, where its runs start, its
// words; a picture, a field and a fold with what they are), then what the page holds beside its blocks. → is between
// the parts of a line, ⏎ ends one, ␤ is a line break in a text, ␁ follows a list item's mark.
function shown(d: Doc): string {
  const out: string[] = []
  const nl = (s: string) => s.replace(/\n/g, '␤')
  for (let i = 0; i < d.n; i++) {
    const k = d.kind[i]
    const place = d.meta[i] & 255
    const at = d.meta[i] >> 8
    const tints = d.tints[i]
    if (tints !== undefined) out.push('~' + tints)
    if (k === 9) {
      if (i > 0) out.push('.' + place)
    } else if (k === 4) out.push('-' + place)
    else if (k === 5) out.push(`i${place}→${d.imgs[at].w}→${d.imgs[at].h}→${d.imgs[at].link}→${d.imgs[at].src}→${d.imgs[at].alt}`)
    else if (k === 6) {
      const f = d.fields[at]
      out.push(`f${place}→${f.form}→${f.type}→${f.on ? 1 : 0}→${f.name}→${nl(f.value)}→${f.label}` + (f.options ? '→' + f.options.join('→') : ''))
    } else if (k === 7) {
      const f = d.folds[at]
      out.push(`[${place}→${f.label}→${f.end - f.at - 1} blocks→${f.links} links` + (f.open ? '→open' : ''))
    } else out.push('phlr....w'[k] + d.meta[i] + '→' + (d.runs[i] || '') + '→' + (k === 2 ? d.mark[i] + '␁' : '') + nl(d.text[i]))
  }
  if (d.links.length > 1) out.push('A' + d.links.slice(1).join('→'))
  if (d.idNames.length) out.push('#' + d.idNames.map((name, i) => name + '=' + d.idBlocks[i]).join('→'))
  d.forms.forEach((f) => out.push(`F${f.post ? 1 : 0}→${f.action}→${f.fields}`))
  d.fields.forEach((f) => f.type === 'hidden' && out.push(`f→${f.form}→hidden→${f.name}→${f.value}`))
  if (d.title) out.push('T' + d.title)
  if (d.base !== d.url) out.push('B' + d.base)
  if (d.desc) out.push('D' + d.desc)
  if (d.refresh) out.push('R' + d.refresh)
  if (d.feeds.length) out.push('E' + d.feeds.join('→'))
  if (d.theme) out.push('C' + d.theme)
  if (d.palette.length > 1) out.push('K' + d.palette.slice(1).join('→'))
  if (d.cut) out.push('X')
  return out.join('⏎')
}

const pages: string[] = [] // every page the rules read, to cut in pieces below
const same = (html: string, doc: string) => {
  pages.push(html)
  expect(shown(read(html))).toBe(doc)
}

describe('the reader', () => {
  it('a block element starts a block; one that held nothing asks for no break', () => {
    same('<p>One</p><p>Two <i>it</i> <code>c</code> <small>s</small> <s>x</s></p>', 'p0→→One⏎p128→0,0,4,2,7,4,9,8,11,16→Two it c s x')
    same('<h2>Head</h2>text<div>block</div><div></div>more', 'h640→→Head⏎p0→→text⏎p0→→block⏎p0→→more')
    same('ab<div></div><em></em>c', 'p0→→abc')
    same('a<br>b<br><br>c', 'p0→→a␤b⏎p128→→c')
    same('<q>said</q> <sup>2</sup> <sub>i</sub><hr><p>after rule</p>', 'p0→0,0,7,8→“said” 2 i⏎-0⏎p0→→after rule')
  })

  it('an entity in an attribute\'s value needs its semicolon; in text it does not', () => {
    same('<a href="/p?a=1&copy=2&amp;b=3&times=4&#38;c&#38" title="&lt;T&gt &quot;">&copy &times=4 &amp</a>',
      'p0→0,256→© ×=4 &⏎A/p?a=1&copy=2&b=3&times=4&c&#38')
  })

  it('a tag\'s attributes are its own: a word inside another\'s value is none, and a name is one in either case', () => {
    same('<p id="x" title="id=\'b\' style=\'display:none\'">shown</p><img alt="" src="p.png">', 'p0→→shown⏎i128→0→0→0→p.png→⏎#x=1')
  })

  it('an anchor without an address is no link, and ends nothing of the link it is in', () => {
    same('<a href="/x"><a name="here"></a>Text</a> <a name="top"></a><a id="skip"></a><a href="/y">Y</a>',
      'p0→0,256,4,0,5,512→Text Y⏎A/x→/y⏎#here=1→top=1→skip=1')
  })

  it('the cells of a row are one line, told apart in a table with headers; an empty cell breaks nothing (Hacker News)', () => {
    same('<table><tr><td>1.</td><td><center><a id="up" href="vote"><div title="upvote"></div></a></center></td><td><a href="/s">Story</a> (<a href="from">site</a>)</td></tr><tr><td></td><td>12 points</td></tr><tr></tr><tr><td>2.</td><td>Next</td></tr></table>',
      'w128→0,0,3,256,8,0,10,512,14,0→1. Story (site)⏎w0→→12 points⏎w128→→2. Next⏎A/s→from⏎#up=2')
    same('<table><tr><th>Name</th><th>Size</th></tr><tr><td>a</td><td>1 KB</td></tr></table>',
      'w128→0,1,4,8,9,1→Name  |  Size⏎w0→0,0,1,8,6,0→a  |  1 KB')
  })

  it('white space is one space, entities are read, letters that show nothing go', () => {
    same('a b c &amp; &lt;d&gt; &#8212; &#x2014; &nbsp;x&shy;y&zwnj;z &bogus; &copy', 'p0→→a b c & <d> — — \u00a0xyz &bogus; ©')
    same('<p>&micro;m &frac12; &hellip; &#0; &#xD800; &#65; &#x1F600;</p>', 'p0→→µm ½ … � � A 😀')
    same('<p>a b ]]> &lt; 3 &lt;3 </> c</p>', 'p0→→a b ]]> < 3 <3 c')
    same('<p>café <b>😀 x</b> <i>y</i></p>', 'p0→0,0,5,1,10,2→café 😀 x y')
  })

  it('what is hidden, and what only a script answers, is dropped with all inside it', () => {
    same('<div hidden="">h1</div><div aria-hidden="true">h2</div><div style="display: none">h3</div><div class="hidden">h4</div><span class="noprint">h5</span><dialog>h6</dialog><button>h7</button><input name="q"><select><option>o</option></select><p style="visibility:hidden">h8</p><div class="hidden">h9</div><div hidden=""><p>deep <div>er</div></div>shown',
      'p0→→shown')
  })

  it('a link\'s address comes before its words; a link around nothing shown takes its label, or is none', () => {
    same('<a href="/a">A</a><a href="/b">B</a> <a href="javascript:x()">js</a> <a>plain</a> <a href="/i" aria-label="Icon"></a><a href="/e"></a><a href="/t" title="T"><img src="i.svg" alt="alt text"></a><a href="/k"><img src="k.png" width="16" alt="K"></a>',
      'p0→0,256,1,0,2,512,3,0,13,768,17,0,18,1024,19,0,20,1280→A B js plain Icon T K⏎A/a→/b→/i→/t→/k')
    same('<a href="Up.html" name="x">Up</a> <a href=" a\tb\n">x y</a>', 'p0→0,256,2,0,3,512→Up x y⏎AUp.html→ a\tb\n⏎#x=1')
  })

  it('a picture\'s source, or what a lazy loader would put there; an icon or an SVG is its words', () => {
    same('<img src="p.jpg" width="640" height="480" alt=" A  photo "><img src="data:image/gif;base64,R0" data-src="lazy.jpg"><img srcset="s.jpg 320w, m.jpg 640w, l.jpg 1280w"><picture><source srcset="w.webp 1x, w2.webp 2x"><img src="blank.gif"></picture><img src="icon.png" width="16" height="16" alt="icon"><img src="logo.svg" alt="Logo"><a href="/x"><img src="big.png" alt="in link"></a>',
      'i0→640→480→0→p.jpg→A photo⏎i0→0→0→0→lazy.jpg→⏎i0→0→0→0→m.jpg→⏎i0→0→0→0→w.webp→⏎p0→→[Logo]⏎i0→0→0→1→big.png→in link⏎A/x')
    same('<video src="/v.mp4"></video><audio src="https://www.example.com/a.mp3">x</audio><iframe src="https://player.example.com/e" title="Player">x</iframe><iframe src="https://doubleclick.net/ad"></iframe><iframe src="/local"></iframe>',
      'p0→0,264→Video⏎p0→0,520→Sound (example.com)⏎p0→0,776→Player (player.example.com)⏎A/v.mp4→https://www.example.com/a.mp3→https://player.example.com/e')
  })

  it('list items carry their mark and depth; quotes their depth; preformatted text its lines', () => {
    same('<ul><li>one<li>two<ul><li>deep</li></ul></li></ul><ol start="3"><li>three</li><li>four</li></ol><dl><dt>Term</dt><dd>Def</dd></dl>',
      'l1→→•␁one⏎l1→→•␁two⏎l2→→•␁deep⏎l129→→3.␁three⏎l1→→4.␁four⏎w129→0,1→Term⏎w1→→Def')
    same('<blockquote><p>quoted</p><blockquote>deeper</blockquote></blockquote>after', 'p144→→quoted⏎p160→→deeper⏎p128→→after')
    same('<pre>\n  line 1\n\tline 2 &lt;b&gt;\r\nend</pre><p>x<pre>y</pre>', 'r128→→  line 1␤    line 2 <b>␤end⏎p128→→x⏎r128→→y')
  })

  it('a form\'s fields, each whole: a select with its options, a button with its words, a textarea with its text', () => {
    same('<form action="/search" method="POST"><input type="text" name="q" placeholder="Find"><input type="hidden" name="h" value="1"><input type="checkbox" name="c" checked=""><input type="radio" name="r" value="a"><select name="s"><option value="1">One</option><option selected="">Two</option></select><textarea name="t">\nhello\nthere</textarea><button name="go" value="1">Go <b>now</b></button><input type="submit" value="Send"><input type="password" name="p"><input type="file" name="f"></form>',
      'f0→0→text→0→q→→Find⏎f0→0→checkbox→1→c→on→⏎f0→0→radio→0→r→a→⏎f0→0→select→0→s→Two→→1→One→Two→Two⏎f0→0→textarea→0→t→hello␤there→⏎f0→0→submit→0→go→1→Go now⏎f0→0→submit→0→→Send→Send⏎f0→0→password→0→p→→⏎F1→/search→0,1,2,3,4,5,6,7,8⏎f→0→hidden→h→1')
    same('<form><p>Before</p><button><img src="in.png" alt="pic"> Label</button><select name="s"><option>a<option>b</select>after</form>',
      'p0→→Before⏎f128→0→submit→0→→→Label⏎i0→0→0→0→in.png→pic⏎f0→0→select→0→s→a→→a→a→b→b⏎p0→→after⏎F0→→0,1')
  })

  it('what is around the page is marked where it starts and ends, and the page\'s own part where it starts', () => {
    same('<header><a href="/">Home</a> <a href="/a">About</a> <a href="/b">Blog</a></header><nav aria-label="Main menu"><a href="/1">One</a><a href="/2">Two</a></nav><div class="site-sidebar"><a href="/s">S</a></div><main><h1>Title</h1><p>Body</p><aside>side</aside></main><footer>foot</footer>',
      '[0→Top of the page→6 blocks→6 links⏎.0⏎p0→0,256,4,0,5,512,10,0,11,768→Home About Blog⏎.128⏎p128→0,1024,3,0,4,1280→One Two⏎.128⏎p128→0,1536→S⏎h384→→Title⏎p0→→Body⏎.128⏎p128→→side⏎.128⏎p128→→foot⏎A/→/a→/b→/1→/2→/s')
    same('<details><summary>More <b>info</b></summary><p>Inside</p></details><details open=""><summary>Open</summary>x</details>',
      '.0⏎p0→→Inside⏎.128⏎p0→→x')
    same('<div role="navigation"><a href="1">a</a><a href="2">b</a><a href="3">c</a></div><div role="main">m</div><section role="banner">ban</section>',
      '.0⏎p0→0,256,1,0,2,512,3,0,4,768→a b c⏎p128→→m⏎.0⏎p0→→ban⏎A1→2→3')
    same('<ul class="nav-menu"><li><a href="1">a</a><li><a href="2">b</a></ul><div class="footer"><main>in</main></div>',
      '[0→Top of the page→4 blocks→2 links⏎.1⏎l1→0,256→•␁a⏎l1→0,512→•␁b⏎.128⏎p128→→in⏎A1→2')
    same('<nav></nav><p>after an empty one</p><aside><img src="a.png"></aside>next',
      '.0⏎p0→→after an empty one⏎.128⏎i128→0→0→0→a.png→⏎p128→→next')
  })

  it('an id names the block being written, or the next one to start', () => {
    same('<p id="top">para</p><h2 id="sec">Sec</h2><a name="anchor"></a><div id="content">c</div><span id="tail"></span>',
      '[0→Top of the page→2 blocks→0 links⏎p0→→para⏎h640→→Sec⏎p0→→c⏎#top=1→sec=2→anchor=3→content=3→tail=4')
    same('<p>start <b id="mid">bold</b></p><hr id="rule"><img id="pic" src="a.png">',
      'p0→0,0,6,1→start bold⏎-128⏎i128→0→0→0→a.png→⏎#mid=1→rule=2→pic=3')
  })

  it('the title, the base, the description, a soon refresh and a feed', () => {
    same('<html><head><title> My  Page </title><base href="/base/"><meta name="description" content="About\nit"><meta http-equiv="refresh" content="5; url=/next"><meta http-equiv="refresh" content="60;url=/slow"><link rel="alternate" type="application/rss+xml" href="/feed.xml" title="Feed"><link rel="stylesheet" href="x.css"></head><body>b</body></html>',
      'p0→→b⏎h256→→My Page⏎p128→→About it⏎TMy Page⏎Bhttps://example.com/base/⏎DAbout it⏎Rhttps://example.com/next⏎E/feed.xml→Feed')
    same('<script type="application/ld+json">{"articleBody": "The\nwhole text"}</script><p>x</p>', 'p0→→x⏎p128→→The whole text')
  })

  it('the colours markup states come before the block they colour, each sent once (Hacker News\'s bar and page)', () => {
    same('<table bgcolor="#f6f6ef"><tr><td bgcolor="#ff6600"><table><tr><td><b><a href="news">Hacker News</a></b></td><td><a href="newest">new</a> | <a href="ask">ask</a></td></tr></table></td></tr><tr><td>1.</td><td><a href="/s">Story</a></td></tr><tr><td></td><td>12 points</td></tr></table><p>below</p>',
      '~0,0,1⏎w128→0,257,11,0,12,512,15,0,18,768→Hacker News new | ask⏎~0,0,2⏎w128→0,0,3,1024→1. Story⏎~0,0,2⏎w0→→12 points⏎p128→→below⏎Anews→newest→ask→/s⏎K#ff6600→#f6f6ef')
    same('<table><tr><th>Name</th><th bgcolor="yellow">Size</th></tr><tr><td style="color: red">a</td><td>1 KB</td></tr></table>',
      '~0,0,0,9,0,1⏎w128→0,1,4,8,9,1→Name  |  Size⏎~0,2,0,1,0,0⏎w0→0,0,1,8,6,0→a  |  1 KB⏎K#ffff00→#ff0000')
  })

  it('a colour is stated by bgcolor, <font color>, <body text> and the element\'s own style, and ends with its element', () => {
    same('<p>plain <font color="#00f">blue <b>bold</b></font> after</p><body text="#333333" bgcolor="white"><p>body</p>',
      '~0,0,0,6,1,0,16,0,0⏎p0→0,0,11,1,16,0→plain blue bold after⏎~0,2,3⏎p128→→body⏎K#0000ff→#333333→#ffffff')
    same('<p style="color: rgb(255, 0, 0); background-color: navy">x</p><div style="background: #EEE url(a.png) no-repeat">y</div><span style="COLOR:rgba(0 128 0 / 90%);background:rgb(100%,50%,0%)">z</span><i style="color:#1238">w</i>',
      '~0,1,2⏎p0→→x⏎~0,0,3⏎p128→→y⏎~0,4,5,1,6,0⏎p0→0,0,1,2→zw⏎K#ff0000→#000080→#eeeeee→#008000→#ff8000→#112233')
    same('<div style="color:red">in <p style="background:#000">inner</p> still</div><p>out</p>',
      '~0,1,0⏎p0→→in⏎~0,1,2⏎p0→→inner⏎~0,1,0⏎p128→→still⏎p0→→out⏎K#ff0000→#000000')
    same('<form><p style="color:red"><button>Go</button></p></form><details style="color:blue"><summary>Sum</summary>in</details><img src="a.png" style="background:red"><hr style="color:red">',
      'f0→0→submit→0→→→Go⏎.128⏎~0,1,0⏎p0→→in⏎i128→0→0→0→a.png→⏎-0⏎F0→→0⏎K#0000ff')
  })

  it('what is no colour states none: a picture, a gradient, a variable, transparent, a colour less than half there, a name this does not know', () => {
    same('<p style="background: url(a.png)">a</p><p style="background: linear-gradient(red, blue)">b</p><p style="color: var(--x)">c</p><p style="background: transparent; color: #ff000040">d</p><p style="color: rgba(0,0,0,0.3)">e</p><p bgcolor="none">f</p><p style="border-color: red; background-image: url(x)">g</p><p style="color: #12345">h</p><p style="color: #f008">i</p><p style="color:rebeccapurple">j</p>k',
      'p0→→a⏎p128→→b⏎p128→→c⏎p128→→d⏎p128→→e⏎p128→→f⏎p128→→g⏎p128→→h⏎~0,1,0⏎p128→→i⏎p128→→j⏎p128→→k⏎K#ff0000')
  })

  it('the page\'s theme colour is its first', () => {
    same('<meta name="theme-color" content="#FF6600"><meta name="theme-color" content="blue"><p>t</p>', 'p0→→t⏎C#ff6600')
  })

  it('a label an attribute gives is one line', () => {
    same('<a href="/x" title="t\nu"></a><img src="p.png" alt="a\nb">', 'p0→0,256→t u⏎i0→0→0→0→p.png→a b⏎A/x')
    same('<form><input name="a\tb" value="v\nw" placeholder="p\nq"></form>', 'f0→0→text→0→a b→v␤w→p q⏎F0→→0')
  })

  it('reads the same page whatever pieces it comes in', () => {
    expect(pages.length > 40).toBe(true)
    for (const html of pages.concat([HN, STORY])) {
      const whole = shown(read(html))
      for (const size of [1, 2, 3, 7, 61]) expect(shown(read(html, size))).toBe(whole)
    }
  })

  it('has the page so far at every piece, and closes what is open when it is cut', () => {
    const d = blank('https://example.com/')
    const push = reader(d)
    push('<p>One</p><p>Two <a href="/x">li', false)
    expect([d.n, d.text[1], d.links[1]]).toEqual([2, 'One', '/x']) // the second paragraph is still being written
    push('nk</a> and a <form><button>Go', false)
    push('</button></form>', true)
    expect(shown(d)).toBe('p0→→One⏎p128→0,0,4,256,8,0→Two link and a⏎f128→0→submit→0→→→Go⏎A/x⏎F0→→0')
    expect(push('<p>more</p>', true)).toBe(true) // the page ended: nothing is added
    expect(d.n).toBe(4)
    const cut = read('<nav><ul><li>' + 'word '.repeat(12) + '</li><li>second item</li></ul></nav><p>never</p>', 0, 'https://example.com/', 40)
    expect(shown(cut)).toBe('.0⏎l1→→•␁' + 'word '.repeat(12).trim() + '⏎X')
  })
})

describe('what is not HTML', () => {
  it('reads a feed an entry at a time, whatever the pieces', () => {
    const rss = `<?xml version="1.0"?><rss><channel><title>News</title><description>All of it</description>
<item><title>One &amp; only</title><link>https://example.com/1</link><pubDate>Mon, 23 Nov 2026 10:00:00 GMT</pubDate>
<description><![CDATA[<p>A <b>bold</b> start.</p>]]></description></item>
<item><title>Two</title><link>https://example.com/2</link></item></channel></rss>`
    for (const size of [rss.length, 40, 7]) {
      const d = blank('https://example.com/feed')
      const f = feed(d)
      for (let i = 0; i < rss.length; i += size) feedPush(f, rss.slice(i, i + size), i + size >= rss.length)
      expect(d.title).toBe('News')
      expect(d.text.slice(1)).toEqual(['One & only', 'Mon, 23 Nov 2026', 'A bold start.', 'Two'])
      expect(d.links.slice(1)).toEqual(['https://example.com/1', 'https://example.com/2'])
      expect(d.kind[1]).toBe(H)
    }
    const atom = `<feed xmlns="http://www.w3.org/2005/Atom"><title>Releases</title><entry><title>v2</title>
<link rel="alternate" type="text/html" href="https://example.com/v2"/><updated>2026-11-24T08:00:00Z</updated>
<content type="html">&lt;p&gt;Faster.&lt;/p&gt;</content></entry></feed>`
    const d = blank('https://example.com/atom')
    feedPush(feed(d), atom, true)
    expect(d.text.slice(1)).toEqual(['v2', '2026-11-24 08:00', 'Faster.'])
    expect(d.links[1]).toBe('https://example.com/v2')
  })

  it('reads plain text: lines that read on are a paragraph, lines laid out by hand stay', () => {
    const d = blank('https://example.com/a.txt')
    const p = plain(d, false)
    plainPush(p, 'A paragraph of plain text that was wrapped by hand at some\ncolumn, as a mail or an RFC is.\n\n', false)
    plainPush(p, '   +------+------+\n   | left | right|\n   +------+------+\n\nLast line.', true)
    expect(d.kind.slice(1)).toEqual([P, PRE, P])
    expect(d.text[1]).toBe('A paragraph of plain text that was wrapped by hand at some column, as a mail or an RFC is.')
    expect(d.text[2].split('\n').length).toBe(3)
  })

  it('reads Markdown, JSON, and knows which is which', () => {
    const d = blank('https://example.com/README.md')
    plainPush(plain(d, true), '# Title\n\nSome **bold** and a [link](https://example.com/x).\n\n- one\n- two\n\n```\ncode  here\n```\n', true)
    expect(d.kind.slice(1)).toEqual([H, P, LI, LI, PRE])
    expect(d.text[2]).toBe('Some bold and a link.')
    expect(d.links[1]).toBe('https://example.com/x')
    expect(runsOf(d, 2)!.includes(LINK)).toBe(true)
    const j = blank('https://example.com/api')
    jsonDoc(j, '{"a":[1,2]}')
    expect(j.text[1]).toBe('{\n  "a": [\n    1,\n    2\n  ]\n}')
    expect(sniff('<!doctype html><html>', '', 'https://example.com/')).toBe('html')
    expect(sniff('<?xml version="1.0"?><rss version="2.0">', 'text/xml', 'https://example.com/f')).toBe('feed')
    expect(sniff('{"a":1}', 'application/json', 'https://example.com/a')).toBe('json')
    expect(sniff('Plain words.', 'text/plain', 'https://example.com/a.txt')).toBe('text')
    expect(sniff('# Title', 'text/plain', 'https://example.com/README.md')).toBe('markdown')
    expect(sniff('%PDF-1.7', '', 'https://example.com/a')).toBe('pdf')
    expect(sniff('\u0089PNG', 'image/png', 'https://example.com/a')).toBe('image')
  })

  it('reads a link against its page', () => {
    const base = 'https://example.com/a/b/page.html?x=1'
    expect(resolve('next', base)).toBe('https://example.com/a/b/next')
    expect(resolve('../up', base)).toBe('https://example.com/a/up')
    expect(resolve('/root', base)).toBe('https://example.com/root')
    expect(resolve('//cdn.example.net/x.png', base)).toBe('https://cdn.example.net/x.png')
    expect(resolve('?y=2', base)).toBe('https://example.com/a/b/page.html?y=2')
    expect(resolve('#part', base)).toBe('https://example.com/a/b/page.html?x=1#part')
    expect(resolve('javascript:void(0)', base)).toBe('')
    expect(resolve('mailto:a@example.com', base)).toBe('mailto:a@example.com')
  })
})

describe('a page set in lines', () => {
  const long = 'The quick brown fox jumps over the lazy dog and keeps on running through the field. '.repeat(6).trim()
  const page = () => {
    return read(`<h1>A heading</h1><p>${long}</p><p>line one<br>line two</p><pre>first\n  second</pre>` +
      `<p>https://example.com/${'a-very-long-address/'.repeat(12)}</p>`)
  }
  const look = { width: 400, px: 16, pics: true, tall: 200 }

  it('breaks at spaces within the page’s width, at a line break, and inside a word too long for a line', () => {
    const d = page()
    const r = rows(d, look)
    reach(r, 1e9)
    const room = (400 - 16) * 1000
    let para = 0
    for (let i = 0; i < r.n; i++) {
      const b = r.block[i]
      const size = d.kind[b] === H ? 24 : d.kind[b] === PRE ? 14 : 16
      const text = d.text[b].slice(r.from[i], r.to[i]).trimEnd()
      expect(widthOf(text, 0, text.length) * size * (d.kind[b] === H ? 1.06 : 1) <= room).toBe(true)
      if (b === 2) para++
    }
    expect(para > 5).toBe(true)
    const of = (b: number) => r.block.map((x, i) => (x === b ? d.text[b].slice(r.from[i], r.to[i]) : null)).filter((x) => x !== null)
    expect(of(3)).toEqual(['line one', 'line two'])
    expect(of(4)).toEqual(['first', '  second'])
    expect(of(5).length > 2).toBe(true)
    expect(of(5).join('')).toBe(d.text[5])
    // Every letter of a paragraph is in one row.
    expect(of(2).join('')).toBe(long)
  })

  it('sets only as far down as it is asked to', () => {
    let html = ''
    for (let i = 0; i < 400; i++) html += `<p>Paragraph ${i}: ${long}</p>`
    const d = read(html)
    const r = rows(d, look)
    reach(r, 600)
    expect(r.next < 20).toBe(true)
    const guessed = heightOf(r)
    reach(r, 1e9)
    expect(r.next).toBe(d.n)
    // The guess of what was not set yet is within a third of what it comes to.
    expect(Math.abs(guessed - heightOf(r)) < heightOf(r) / 3).toBe(true)
    const row = rowOf(r, 200, 0)
    expect(r.block[row]).toBe(200)
    expect(rowAt(r, r.y[row] + 1)).toBe(row)
  })

  it('skips what a closed fold holds, and sets it once it is opened', () => {
    const d = read(STORY)
    const r = rows(d, look)
    reach(r, 1e9)
    const shown = () => r.block.map((b) => d.text[b] || d.kind[b])
    expect(shown()[0]).toBe(FOLD)
    expect(shown()).not.toContain('Home')
    const top = d.folds[d.meta[0] >> SHIFT]
    top.open = true
    cut(r, 0)
    reach(r, 1e9)
    expect(r.block.filter((b) => d.kind[b] === FOLD).length).toBe(2) // the navigation inside it, still folded
    d.folds[d.meta[1] >> SHIFT].open = true
    cut(r, 1)
    reach(r, 1e9)
    expect(shown()).toContain('Home')
  })

  it('gives a picture its shape within the page', () => {
    expect(pictureBox(640, 360, 400, 300)).toEqual([400, 225])
    expect(pictureBox(100, 400, 400, 300)).toEqual([75, 300])
    expect(pictureBox(0, 0, 400, 300)).toEqual([400, 225])
  })
})

describe('the browser', () => {
  it('reads an address, or searches for words', () => {
    expect(normalize('example.com/a')).toBe('https://example.com/a')
    expect(normalize('http://example.com')).toBe('http://example.com')
    expect(normalize('192.168.1.10:8989/x')).toBe('http://192.168.1.10:8989/x')
    expect(normalize('nim lang')).toBe('https://lite.duckduckgo.com/lite/?q=nim+lang')
    expect(normalize('  ')).toBe('')
  })

  it('opens on its start page: a search, the bookmarks', () => {
    serve({})
    const app = makeApp()
    const words = said(show(app))
    expect(words).toContain('Hacker News')
    expect(asked.length).toBe(0)
    const field = find(show(app), (n) => n.type === 'input' && n.props.placeholder === 'Search the web, or type an address')
    field.props.onChange({ target: { value: 'e-paper frames' } })
    field.props.onKeyDown({ key: 'Enter' })
    show(app)
    expect(asked[0].url).toBe('https://lite.duckduckgo.com/lite/?q=e-paper+frames')
    // A bookmark is a tile in its site's color.
    const tile = tappable(show(makeApp()), 'Hacker Newsnews.ycombinator.com')
    expect(tile.props.className).toContain('bg-[#')
  })

  it('asks for a page as a text browser, in pieces, slimmed by the runtime', () => {
    serve(PAGES)
    const words = said(show(browser()))
    expect(asked[0].url).toBe('https://news.ycombinator.com/')
    expect(asked[0].init.slim).toBe(SLIM)
    expect(asked[0].init.headers['User-Agent']).toContain('Lynx')
    expect(words).toContain('A story about frames')
    expect(words).toContain('42 points by marius | 12 comments')
  })

  it('opens a link when it is tapped, against the page it is on', () => {
    serve(PAGES)
    const app = browser()
    tappable(show(app), 'A story about frames').props.onClick({})
    const words = said(show(app))
    expect(asked[1].url).toBe('https://example.com/story')
    expect(words).toContain('A page with a link and words after it.')
    expect(words).not.toContain('Contact') // its navigation is folded
    expect(words).toContain('Top of the page')
    tappable(show(app), 'a link').props.onClick({})
    show(app)
    expect(asked[2].url).toBe('https://example.com/next')
  })

  it('goes back at once, to a page it kept, and forward', () => {
    serve(PAGES)
    const app = browser()
    tappable(show(app), '12 comments').props.onClick({})
    show(app)
    const before = asked.length
    expect(onEvent(app, makeContext({ event: 'back' }))).toBe(true)
    expect(said(show(app))).toContain('42 points')
    expect(asked.length).toBe(before)
    expect(onEvent(app, makeContext({ event: 'back' }))).toBe(false)
    expect(onEvent(app, makeContext({ event: 'forward' }))).toBe(true)
    show(app)
  })

  it('reads a page’s links against where it was sent on to', () => {
    serve({ 'https://example.com/old': { html: '<a href="next">Onwards</a>', url: 'https://www.example.org/new/place' } })
    const app = browser('https://example.com/old')
    tappable(show(app), 'Onwards').props.onClick({})
    show(app)
    expect(asked[1].url).toBe('https://www.example.org/new/next')
  })

  it('opens a fold when its line is tapped', () => {
    serve(PAGES)
    const app = browser('https://example.com/story')
    expect(said(show(app))).not.toContain('Home')
    tappable(show(app), '+Top of the page4 links').props.onClick({})
    tappable(show(app), '+Navigation4 links').props.onClick({})
    expect(said(show(app))).toContain('Home')
  })

  it('draws the lines that show, not the page', () => {
    let html = ''
    for (let i = 0; i < 2000; i++) html += `<p>Paragraph number ${i} of a very long page.</p>`
    serve({ 'https://example.com/long': { html } })
    const words = said(show(browser('https://example.com/long')))
    expect(words).toContain('Paragraph number 0 ')
    expect(words).not.toContain('Paragraph number 60 ')
  })

  it('sends a form: its fields in the address, or posted', () => {
    const form = (post: number) => `<form action="/search"${post ? ' method="post"' : ''}><input name="q" placeholder="Words">` +
      '<input type="hidden" name="lang" value="en"><button name="go" value="1">Search</button></form>'
    serve({ 'https://example.com/': { html: form(0) }, 'https://example.com/post': { html: form(1) } })
    let app = browser('https://example.com/')
    find(show(app), (n) => n.type === 'input' && n.props.placeholder === 'Words').props.onChange({ target: { value: 'nim lang' } })
    tappable(show(app), 'Search').props.onClick({})
    show(app)
    expect(asked[1].url).toBe('https://example.com/search?q=nim+lang&lang=en&go=1')
    app = browser('https://example.com/post')
    find(show(app), (n) => n.type === 'input' && n.props.placeholder === 'Words').props.onChange({ target: { value: 'a&b' } })
    tappable(show(app), 'Search').props.onClick({})
    show(app)
    const sent = asked[asked.length - 1]
    expect([sent.url, sent.init.method, sent.init.body]).toEqual(['https://example.com/search', 'POST', 'q=a%26b&lang=en&go=1'])
  })

  it('shows text, a feed and JSON that came as they are', () => {
    serve({
      'https://example.com/a.txt': { text: 'Plain words\nthat read on.\n', type: 'text/plain' },
      'https://example.com/feed': { text: '<rss><channel><title>F</title><item><title>Entry one</title><link>https://example.com/1</link></item></channel></rss>', type: 'application/rss+xml' },
      'https://example.com/api': { text: '{"frames":2}', type: 'application/json' },
    }, 9)
    expect(said(show(browser('https://example.com/a.txt')))).toContain('Plain words that read on.')
    expect(said(show(browser('https://example.com/feed')))).toContain('Entry one')
    expect(said(show(browser('https://example.com/api')))).toContain('"frames": 2')
  })

  it('says why a page did not come, and offers its archived copy', () => {
    serve({})
    const app = browser('https://nowhere.example/')
    const tree = show(app)
    expect(said(tree)).toContain('This page did not load')
    expect(said(tree)).toContain('ENOTFOUND')
    tappable(tree, 'Archived copy').props.onClick({})
    show(app)
    expect(asked[asked.length - 1].url).toBe('https://web.archive.org/web/2id_/https://nowhere.example/')
  })

  it('says so when a site wants scripts', () => {
    serve({ 'https://walled.example/': { html: '<title>Just a moment...</title><p>Enable JavaScript and cookies to continue</p>', status: 403 } })
    expect(said(show(browser('https://walled.example/')))).toContain('asks for a script-running browser')
  })

  it('shows a link’s card when it is held, with its QR code', () => {
    serve(PAGES)
    const app = browser()
    const link = tappable(show(app), 'A story about frames')
    link.props.onLongPress({})
    const tree = show(app)
    expect(said(tree)).toContain('https://example.com/story')
    expect(find(tree, (n) => n.type === 'a' && n.props.href === 'https://example.com/story')).toBeTruthy()
  })

  it('keeps bookmarks on the frame', () => {
    serve(PAGES)
    const app = browser('https://example.com/story')
    show(app)
    const menu = find(show(app), (n) => !!n.props && typeof n.props.onClick === 'function' && find(n, (m) => m.type === 'path' && String(m.props.d).startsWith('M3,6H21')))
    menu.props.onClick({})
    tappable(show(app), 'Bookmark this page').props.onClick({})
    const kept = app.state.marks
    expect(kept[0]).toEqual(['A story', 'https://example.com/story'])
  })

  it('draws a page\u2019s colors: a band behind a row, text that reads on it, the toolbar in the site\u2019s color', () => {
    serve({ 'https://example.com/hn': { html: '<meta name="theme-color" content="#ff6600"><table><tr><td bgcolor="#ff6600"><a href="news">Hacker News</a></td></tr></table>' +
      '<p>Plain <font color="navy" style="background:yellow">yellow</font></p>' } })
    const tree = show(browser('https://example.com/hn'))
    const has = (cls: string) => !!find(tree, (n) => !!n.props && typeof n.props.className === 'string' && n.props.className.includes(cls))
    expect(has('w-full h-[') && has('bg-[#ff6600]')).toBe(true) // the band, and the toolbar
    const link = tappable(tree, 'Hacker News')
    expect(link.props.className).toContain('border-b') // blue would not read on orange: the text's color, underlined
    const word = find(tree, (n) => !!n.props && texts(n).join('') === 'yellow')
    expect(word.props.className).toContain('bg-[#ffff00]')
    expect(word.props.className).toContain('text-[#000080]')
  })

  it('shows a link gone to in another color', () => {
    serve(PAGES)
    const app = browser()
    tappable(show(app), 'A story about frames').props.onClick({})
    show(app)
    onEvent(app, makeContext({ event: 'back' }))
    expect(tappable(show(app), 'A story about frames').props.className).toContain('#6b2fa0')
    expect(tappable(show(app), '12 comments').props.className).toContain('#0b57d0')
  })

  it('shows a picture’s words where pictures are off', () => {
    serve(PAGES)
    const app = browser('https://example.com/story')
    expect(find(show(app), (n) => n.type === 'img' && String(n.props.src).endsWith('/pictures/frame.jpg'))).toBeTruthy()
    frameos.remember('pics', 0)
    expect(said(show(app))).toContain('[A frame on a wall]')
  })
})
