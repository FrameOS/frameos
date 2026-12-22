import { captionPlan, get, planPicture, readKept } from './app'
import { fromApi, fromPost, needsMedia, nextDue, secondsToNextLook, shouldLook } from './apod'

// A science.nasa.gov APOD post as its WordPress API answers it (the request's
// _fields), cut down to the parts the scene reads, as they were on 2026-11-28.
const content = (image: string, width = 1899, height = 2048, extra = '', srcset = '') =>
  '<div class="hds-media-detail-hero"><div class="media-detail-hero__media margin-bottom-6"><div class="hds-media"><figure class="hds-media-inner">' +
  `<a href="https://science.nasa.gov/image-article/x/">${extra}<img width="${width}" height="${height}" src="${image}" class="attachment-2048x2048" alt="Lunar rover on the Moon."${srcset ? ` srcset="${srcset}"` : ''} sizes="auto, 85rem" /></a></figure></div></div>` +
  '<h1 class="display-48 margin-top-0 margin-bottom-3">Apollo 17 VIP Site Anaglyph</h1>' +
  '<p class="p-md margin-0 media-detail-hero__description">\n\t\t<strong>Explanation:</strong> Get out your red/blue glasses and check out this stereo scene from <a href="https://science.nasa.gov/apod/?date=171124">Taurus-Littrow</a> valley on the Moon! Apollo 17&#8217;s <a href="x">Lunar Rover</a> is in the foreground. Cernan and Schmitt <a href="y">are still</a> the last <a href="z">to walk</a> (<a href="w">or drive</a>) on the Moon.<strong>Tomorrow&#8217;s picture: </strong><a href="v">dark cloud</a>\t\t\t</p>' +
  '<table class="media-detail-hero__meta-table width-full"><tbody><tr class="media-detail-hero__meta-row"><th scope="row" class="label padding-y-1">Date:</th><td class="p-sm padding-y-1">\n\t\tNovember 28, 2026\t\t</td></tr>' +
  '<tr class="media-detail-hero__meta-row"><th scope="row" class="label padding-y-1">Credit:</th><td class="p-sm padding-y-1">\n\t\t<a href="a">Gene Cernan</a>, <a href="b">Apollo 17</a>, <a href="c">NASA</a>; Anaglyph by <a href="d">Erik van Meijgaarden</a>\t\t</td></tr>' +
  '<tr class="media-detail-hero__meta-row"><th scope="row" class="label padding-y-1">Authors &amp; editors:</th><td class="p-sm padding-y-1">Jerry Bonnell, Robert Nemiroff</td></tr></tbody></table></div>'

const DYN = 'https://assets.science.nasa.gov/dynamicimage/assets/science/cds/apod/apod/2026/november/a17anaglyph_vanMeijgaarden_f.jpg'
// The sizes the post's <img> lists for its picture (its srcset, the WordPress
// media sizes), some of them, in the post's order and markup.
const LISTED: [string, number][] = [
  [`${DYN}?w=2014&h=2048&fit=clip`, 1899],
  [`${DYN}?w=150&h=150&fit=clip`, 139],
  [`${DYN}?w=768&h=2172&fit=clip`, 768],
  [`${DYN}?w=1024&h=1024&fit=clip`, 950],
  [`${DYN}?w=1536&h=1536&fit=clip`, 1424],
  [`${DYN}?w=600&h=600&fit=clip`, 556],
  [`${DYN}?w=1568&h=2172&fit=clip`, 1568],
  [DYN, 2015],
]
const SRCSET = LISTED.map(([url, w]) => `${url.replace(/&/g, '&amp;')} ${w}w`).join(', ')
const post = (over: Record<string, any> = {}) => ({
  id: 1525939,
  date: '2026-11-28T00:05:00',
  date_gmt: '2026-11-28T05:05:00',
  link: 'https://science.nasa.gov/image-article/apod-2026-november-28-apollo-17-vip-site-anaglyph/',
  title: { rendered: 'APOD: 2026 November 28 &#8211; Apollo 17 VIP Site Anaglyph' },
  content: { rendered: content(`${DYN}?w=2014&amp;h=2048&amp;fit=clip`, 1899, 2048, '', SRCSET) },
  featured_image_url: `${DYN}?w=2015&h=2172&fit=clip`,
  ...over,
})

// A video's day (2026-11-25): the post's top is a <video>, its still is the
// featured media, whose entry lists the still's sizes (media_details.sizes).
const PNG = 'https://assets.science.nasa.gov/dynamicimage/assets/science/cds/apod/apod/2026/november/spherex_1.2micron.png'
const SPHEREX_POST = post({
  id: 1517729,
  date: '2026-11-25T00:05:00',
  date_gmt: '2026-11-25T05:05:00',
  title: { rendered: 'APOD: 2026 November 25 &#8211; SPHEREx Seeing Through Dust' },
  content: {
    rendered: content('', 0, 0).replace(
      /<div class="hds-media">[\s\S]*?<\/figure><\/div><\/div>/,
      '<div class="wp-block-nasa-blocks-video"><video title="The Galactic Plane with SPHEREx"><source src="https://assets.science.nasa.gov/content/dam/science/cds/apod/apod/2026/november/galaksi_merkezi_spherex.mp4" type="video/mp4"></video></div></div>',
    ),
  },
  featured_image_url: `${PNG}?w=3274&h=2040&fit=clip`,
  featured_media: 1517733,
})
const size = (w: number, h: number, box: string) => ({ width: w, height: h, mime_type: 'image/png', source_url: `${PNG}?${box}&fit=clip` })
const SPHEREX_MEDIA = {
  source_url: PNG,
  media_details: {
    filesize: 11678174,
    width: 3274,
    height: 2040,
    sizes: {
      thumbnail: size(150, 93, 'w=150&h=150'),
      'card-sm': size(600, 374, 'w=600&h=600'),
      'card-md': size(900, 561, 'w=900&h=900'),
      '1536x1536': size(1536, 957, 'w=1536&h=1536'),
      full: size(3274, 2040, 'w=3274&h=2040'),
    },
  },
}

// api.nasa.gov's answer for a range of days, shaped as it is: since APOD
// moved, recent days come back as the NASA logo titled "NASA Science".
const logo = (date: string) => ({
  date,
  explanation: 'Something.',
  hdurl: 'https://science.nasa.gov/wp-content/themes/nasa-child/assets/images/nasa-logo@2x.png',
  media_type: 'image',
  service_version: 'v1',
  title: 'NASA Science',
  url: 'https://science.nasa.gov/wp-content/themes/nasa-child/assets/images/nasa-logo@2x.png',
})

const NOW = Date.UTC(2026, 10, 28, 15, 0, 0) // 2026-11-28 15:00 UTC
const PUBLISHED = Date.UTC(2026, 10, 28, 5, 5, 0)
const HOUR = 3600 * 1000

function at<T>(when: number, run: () => T): T {
  const real = Date.now
  Date.now = () => when
  try {
    return run()
  } finally {
    Date.now = real
  }
}

// Every text a UI draws, function components run, in order.
function texts(node: any): string[] {
  if (node === null || node === undefined || node === false || node === true) return []
  if (typeof node === 'string' || typeof node === 'number') return [String(node)]
  if (Array.isArray(node)) return node.flatMap(texts)
  if (typeof node.type === 'function') return texts(node.type(node.props || {}))
  return texts(node.props?.children)
}
const shown = (node: any) => texts(node).join(' ')
// The <img> elements of a UI.
function images(node: any): any[] {
  if (!node || typeof node !== 'object') return []
  if (Array.isArray(node)) return node.flatMap(images)
  if (typeof node.type === 'function') return images(node.type(node.props || {}))
  const own = node.type === 'img' ? [node] : []
  return own.concat(images(node.props?.children))
}

function nasa(routes: { science?: (url: string) => any; api?: (url: string) => any }) {
  return mock.httpRequest((url: string) => {
    if (url.startsWith('https://science.nasa.gov/')) return routes.science ? routes.science(url) : mock.response(503, 'down')
    if (url.startsWith('https://api.nasa.gov/')) return routes.api ? routes.api(url) : mock.response(503, 'down')
    return mock.response(404, '')
  })
}

describe('a science.nasa.gov post', () => {
  it('gives the title, explanation, credit and picture', () => {
    const p = fromPost(post())
    expect(p).toMatchObject({
      date: '2026-11-28',
      published: PUBLISHED,
      title: 'Apollo 17 VIP Site Anaglyph',
      credit: 'Gene Cernan, Apollo 17, NASA; Anaglyph by Erik van Meijgaarden',
      // The picture as published: the largest size listed, the original.
      image: DYN,
      width: 1899,
      height: 2048,
      source: 'science.nasa.gov',
    })
    // Every size the post lists, as it lists it, smallest first.
    expect(p.renditions.map((r) => r.w)).toEqual([139, 556, 768, 950, 1424, 1568, 1899, 2015])
    expect(p.renditions[0]).toEqual({ url: `${DYN}?w=150&h=150&fit=clip`, w: 139 })
    expect(p.explanation).toBe(
      'Get out your red/blue glasses and check out this stereo scene from Taurus-Littrow valley on the Moon! Apollo 17’s Lunar Rover is in the foreground. Cernan and Schmitt are still the last to walk (or drive) on the Moon.',
    )
  })

  it('takes the sizes of a picture on NASA’s other store, whose shape the post does not say, and says a video is a still', () => {
    const dam = 'https://assets.science.nasa.gov/content/dam/science/cds/apod/apod/2026/november/meteor2017_Taylor_1200.jpg/jcr:content/renditions/'
    const srcset = `${dam}cq5dam.web.1280.1280.jpeg 1280w, ${dam}cq5dam.thumbnail.319.319.png 319w, ${dam}cq5dam.thumbnail.48.48.png 48w`
    const p = fromPost(
      post({
        content: { rendered: content(`${dam}cq5dam.web.1280.1280.jpeg`, 1280, 1280, '<iframe src="https://www.youtube.com/embed/x"></iframe>', srcset) },
        featured_image_url: `${dam}cq5dam.thumbnail.48.48.png`,
      }),
    )
    expect(p.image).toBe(`${dam}cq5dam.web.1280.1280.jpeg`)
    expect(p.renditions.map((r) => r.w)).toEqual([48, 319, 1280])
    expect(p.width).toBe(0)
    expect(p.video).toBe(true)
  })

  it('takes a video day’s still from its media entry, at the sizes it lists', () => {
    const p = fromPost(SPHEREX_POST, SPHEREX_MEDIA)
    expect(needsMedia(SPHEREX_POST)).toBe(true)
    expect(needsMedia(post())).toBe(false)
    expect(p).toMatchObject({ title: 'SPHEREx Seeing Through Dust', video: true, width: 3274, height: 2040, image: PNG })
    expect(p.renditions.map((r) => r.w)).toEqual([150, 600, 900, 1536, 3274, 3274])
    // As wide as an 800x480 screen: the 900 px size, not the 11.7 MB original.
    expect(planPicture(p, 800, 480, 'auto', 4000000).url).toBe(`${PNG}?w=900&h=900&fit=clip`)
  })

  it('is no picture without one, nor with only a 48 px one', () => {
    expect(fromPost(post({ content: { rendered: '<p><strong>Explanation:</strong> Words.</p>' }, featured_image_url: '' }))).toBe(null)
    const tiny = 'https://assets.science.nasa.gov/content/dam/science/x.jpg/jcr:content/renditions/cq5dam.thumbnail.48.48.png'
    expect(fromPost(post({ content: { rendered: '<p>Words.</p>' }, featured_image_url: tiny }))).toBe(null)
  })
})

describe('api.nasa.gov', () => {
  it('skips the NASA logo it answers for days since APOD moved', () => {
    expect(fromApi(logo('2026-11-27'), false)).toBe(null)
  })

  it('takes a picture, or a video by its thumbnail', () => {
    const picture = fromApi(
      { date: '2024-06-01', title: 'Moon', explanation: 'A moon. Tomorrow\'s picture: more', media_type: 'image', url: 'https://apod.nasa.gov/apod/image/2406/moon_1024.jpg', hdurl: 'https://apod.nasa.gov/apod/image/2406/moon.jpg', copyright: '\nAnn Smith\n' },
      false,
    )
    expect(picture).toMatchObject({ image: 'https://apod.nasa.gov/apod/image/2406/moon_1024.jpg', explanation: 'A moon.', credit: 'Ann Smith', renditions: [] })
    expect(planPicture(picture, 800, 480, 'auto', 4000000).url).toBe('https://apod.nasa.gov/apod/image/2406/moon_1024.jpg')
    expect(fromApi({ date: '2024-06-02', title: 'Moon', media_type: 'image', url: 'https://apod.nasa.gov/apod/image/2406/moon_1024.jpg', hdurl: 'https://apod.nasa.gov/apod/image/2406/moon.jpg' }, true).image).toBe(
      'https://apod.nasa.gov/apod/image/2406/moon.jpg',
    )
    const video = fromApi({ date: '2024-06-03', title: 'Launch', media_type: 'video', url: 'https://www.youtube.com/embed/abc', thumbnail_url: 'https://img.youtube.com/vi/abc/0.jpg' }, false)
    expect(video).toMatchObject({ image: 'https://img.youtube.com/vi/abc/0.jpg', video: true })
  })
})

describe('when to look', () => {
  it('looks when there is nothing, and a few minutes after the next one is out', () => {
    const p = fromPost(post())
    expect(shouldLook(null, 0, NOW)).toBe(true)
    expect(shouldLook(p, NOW - 2 * HOUR, NOW)).toBe(false)
    expect(nextDue(p)).toBe(PUBLISHED + 24 * HOUR + 10 * 60 * 1000)
    expect(shouldLook(p, NOW, nextDue(p))).toBe(true)
    // Not again within half an hour of the last look.
    expect(shouldLook(p, nextDue(p), nextDue(p) + 10 * 60 * 1000)).toBe(false)
    expect(secondsToNextLook(p, NOW, NOW, 86400)).toBe((nextDue(p) - NOW) / 1000)
    expect(secondsToNextLook(p, NOW, NOW, 21600)).toBe(21600)
  })
})

describe('the picture asked for', () => {
  const listed = LISTED.map(([url]) => url)

  it('downloads the smallest size listed that is as large as the picture is drawn, never a size of its own', () => {
    const p = fromPost(post())
    // Whole on an 800x480 LCD: 445 px wide, so the 556 px size.
    expect(planPicture(p, 800, 480, 'auto', 4000000)).toEqual({ url: `${DYN}?w=600&h=600&fit=clip`, width: 445, height: 480, fill: false })
    // Filling a 13.3" e-paper at its own pixels: 1484 px wide, so the 1568 px size.
    expect(planPicture(p, 1200, 1600, 'auto', 4000000)).toEqual({ url: `${DYN}?w=1568&h=2172&fit=clip`, width: 1200, height: 1600, fill: true })
    // Wider than every listed size: the largest, the original.
    expect(planPicture(p, 4000, 4000, 'fit', 40000000).url).toBe(DYN)
    for (const [w, h] of [[240, 320], [466, 466], [480, 800], [800, 480], [1872, 1404]]) {
      for (const fit of ['auto', 'fill', 'fit']) expect(listed.includes(planPicture(p, w, h, fit, 4000000).url)).toBe(true)
    }
  })

  it('decodes no more pixels than the frame keeps, whatever it downloads', () => {
    const big = planPicture(fromPost(post()), 1200, 1600, 'fill', 400000)
    expect(big.url).toBe(`${DYN}?w=1568&h=2172&fit=clip`)
    expect(big.width * big.height <= 400000).toBe(true)
    expect(big.fill).toBe(true)
  })
})

describe('the scene', () => {
  it('fetches the newest picture, keeps it, and draws its title, date and credit', () => {
    const http = nasa({ science: () => mock.json([post()]) })
    const fetchImage = mock.fetchImage(() => mock.image({ width: 445, height: 480 }))
    mock.releaseImage(() => true)
    const app = makeApp({ state: {} })
    const ui = at(NOW, () => get(app, makeContext()))
    expect(http.calls.length).toBe(1)
    expect(http.calls[0][0]).toContain('categories=22766&per_page=1')
    expect(fetchImage.calls[0][0]).toBe(`${DYN}?w=600&h=600&fit=clip`)
    expect(fetchImage.calls[0][1]).toMatchObject({ keep: true, width: 445, height: 480 })
    expect(readKept(app.state.apod)).toMatchObject({ lookedAt: NOW, error: '', picture: { title: 'Apollo 17 VIP Site Anaglyph' } })
    const words = shown(ui)
    expect(words).toContain('Apollo 17 VIP Site Anaglyph')
    expect(words).toContain('November 28, 2026')
    expect(words).toContain('Credit: Gene Cernan')
    expect(images(ui).length).toBe(1)
  })

  it('centers a wide picture shown whole on a tall screen in the room above the bar', () => {
    nasa({ science: () => mock.json([post({ content: { rendered: content(DYN, 2000, 1000) } })]) })
    mock.fetchImage(() => mock.image({ width: 480, height: 240 }))
    mock.releaseImage(() => true)
    const app = makeApp({ state: {}, frame: { width: 480, height: 800 } })
    const ui = at(NOW, () => get(app, makeContext({ imageWidth: 480, imageHeight: 800 })))
    const bar = captionPlan(readKept(app.state.apod).picture, 480, 800, 1, false, true).height
    const place = /top-\[(\d+)px\] w-\[480px\] h-\[240px\]/.exec(images(ui)[0].props.className)
    expect(Number(place[1])).toBe(Math.round((800 - bar - 240) / 2))
  })

  it('asks a video day’s media entry for its still’s sizes, and downloads one as listed', () => {
    const http = nasa({ science: (url) => (url.includes('/media/1517733') ? mock.json(SPHEREX_MEDIA) : mock.json([SPHEREX_POST])) })
    const fetchImage = mock.fetchImage(() => mock.image({ width: 800, height: 480 }))
    mock.releaseImage(() => true)
    const app = makeApp({ state: {}, frame: { width: 800, height: 480 } })
    const words = shown(at(NOW, () => get(app, makeContext())))
    expect(http.calls.map((c) => c[0].split('?')[0])).toEqual([
      'https://science.nasa.gov/wp-json/wp/v2/image-article',
      'https://science.nasa.gov/wp-json/wp/v2/media/1517733',
    ])
    expect(fetchImage.calls[0][0]).toBe(`${PNG}?w=900&h=900&fit=clip`)
    expect(words).toContain('Video still')
  })

  it('does not look again before the next picture is due, and wakes for it', () => {
    const http = nasa({ science: () => mock.json([post()]) })
    mock.fetchImage(() => mock.image())
    mock.releaseImage(() => true)
    const app = makeApp({ state: {} })
    at(NOW, () => get(app, makeContext()))
    at(NOW + 6 * HOUR, () => get(app, makeContext()))
    expect(http.calls.length).toBe(1)
    // At midnight UTC the next picture, at 05:15, is within the interval: the frame wakes for it.
    const late = NOW + 9 * HOUR
    at(late, () => get(app, makeContext()))
    expect(app.nextSleep).toBe((nextDue(fromPost(post())) - late) / 1000)
    at(nextDue(fromPost(post())) + 1000, () => get(app, makeContext()))
    expect(http.calls.length).toBe(2)
  })

  it('asks api.nasa.gov when science.nasa.gov is down, past the days it answers with the logo', () => {
    const http = nasa({
      api: () =>
        mock.json([
          { date: '2026-11-20', title: 'Old moon', explanation: 'Words.', media_type: 'image', url: 'https://apod.nasa.gov/apod/image/2611/moon_1024.jpg', copyright: 'Ann' },
          logo('2026-11-27'),
          logo('2026-11-28'),
        ]),
    })
    mock.fetchImage(() => mock.image())
    mock.releaseImage(() => true)
    const app = makeApp({ state: { apiKey: ' my-key ' } })
    const ui = at(NOW, () => get(app, makeContext()))
    expect(http.calls[1][0]).toContain('api_key=my-key&thumbs=true&start_date=2026-11-21')
    expect(readKept(app.state.apod).picture).toMatchObject({ title: 'Old moon', source: 'api.nasa.gov', image: 'https://apod.nasa.gov/apod/image/2611/moon_1024.jpg' })
    expect(shown(ui)).toContain('Old moon')
  })

  it('keeps the last picture when both fail, says why, and waits before trying again', () => {
    const http = nasa({ api: () => mock.response(429, 'OVER_RATE_LIMIT') })
    mock.fetchImage(() => mock.image())
    mock.releaseImage(() => true)
    const before = { picture: fromPost(post({ date: '2026-11-27T00:05:00', date_gmt: '2026-11-27T05:05:00' })), lookedAt: NOW - 20 * HOUR, error: '' }
    const app = makeApp({ state: { apod: before } })
    const ui = at(NOW, () => get(app, makeContext()))
    const kept = readKept(app.state.apod)
    expect(kept.picture.date).toBe('2026-11-27')
    expect(kept.error).toBe('science.nasa.gov answered HTTP 503, and api.nasa.gov says too many requests: add your own NASA API key in the settings')
    expect(shown(ui)).toContain('No new picture: science.nasa.gov answered HTTP 503')
    expect(shown(ui)).toContain('Showing Nov 27, 2026')
    expect(app.nextSleep).toBe(1800)
    const calls = http.calls.length
    at(NOW + 10 * 60 * 1000, () => get(app, makeContext()))
    expect(http.calls.length).toBe(calls)
  })

  it('says what happened when there is no picture yet', () => {
    nasa({ science: () => ({ status: 0, error: 'no network' }), api: () => ({ status: 0, error: 'no network' }) })
    const app = makeApp({ state: {} })
    const ui = at(NOW, () => get(app, makeContext()))
    expect(shown(ui)).toContain('Could not get the picture: science.nasa.gov did not answer: no network')
    expect(shown(ui)).toContain('Trying again in half an hour.')
  })

  it('shows the words when the picture does not load', () => {
    nasa({ science: () => mock.json([post()]) })
    mock.fetchImage(() => ({ image: null, error: '404' }))
    mock.releaseImage(() => true)
    // A panel of another size: the picture kept for the tests before is not this one.
    const app = makeApp({ state: {}, frame: { width: 640, height: 400 } })
    const ui = at(NOW, () => get(app, makeContext()))
    expect(shown(ui)).toContain('The picture did not load: NASA answered HTTP 404')
    expect(shown(ui)).toContain('Get out your red/blue glasses')
    expect(images(ui).length).toBe(0)
  })

  it('puts the explanation on a page beside the picture where asked, and leaves it out where not', () => {
    nasa({ science: () => mock.json([post()]) })
    mock.fetchImage(() => mock.image())
    mock.releaseImage(() => true)
    const paged = makeApp({ state: { explanation: 'page' } })
    const page = shown(at(NOW, () => get(paged, makeContext())))
    expect(page).toContain('Astronomy Picture of the Day')
    expect(page).toContain('Taurus-Littrow')
    const off = makeApp({ state: { explanation: 'off', apod: paged.state.apod } })
    expect(shown(at(NOW, () => get(off, makeContext())))).not.toContain('Taurus-Littrow')
  })
})
