import { get, searchFor, sizeFor } from './app'

const HASH = '73614c3efbf35cd6bfc39638230e70ab33ff62f5'
// A search result as PhotoPrism sends it (demo.photoprism.app, 2026-12), cut to what the app reads.
const photo = (extra: Record<string, unknown> = {}) => ({
  UID: 'prjwufpt630fg1xo',
  Type: 'image',
  Title: 'Buffalo / South Africa / 2013',
  Caption: '',
  TakenAtLocal: '2013-11-27T17:20:04Z',
  CameraMake: 'Canon',
  CameraModel: 'EOS 6D',
  Iso: 320,
  FNumber: 5.6,
  Exposure: '1/160',
  FocalLength: 93,
  PlaceLabel: 'Sundays River Valley, Eastern Cape, South Africa',
  OriginalName: '',
  FileName: '2013/11/20131127-152004-Water-Buffalo.jpg',
  Hash: HASH,
  ...extra,
})
const found = (list: unknown[], token = 'tok3n') =>
  mock.response(200, list, token ? { headers: { 'x-preview-token': token } } : {})
const config = (extra: Record<string, unknown> = {}) => ({
  url: 'https://photos.local/',
  appPassword: ' secret ',
  ...extra,
})

function photoprism(routes: Record<string, (url: string, options: any) => any>) {
  return mock.httpRequest((url: string, options: any) => {
    for (const [prefix, reply] of Object.entries(routes)) {
      if (url.startsWith(`https://photos.local${prefix}`)) return reply(url, options)
    }
    return mock.response(404, '')
  })
}

describe('photoprism', () => {
  it('asks for one random photo and downloads the size that fits the frame', () => {
    const http = photoprism({ '/api/v1/photos': () => found([photo()]) })
    const fetchImage = mock.fetchImage(() => mock.image())
    const app = makeApp({ config: config({ metadataStateKey: 'photo' }) })
    expect(get(app, makeContext())).toMatchObject({ __frameosType: 'image' })
    expect(http.calls.length).toBe(1)
    expect(http.calls[0][0]).toBe(
      'https://photos.local/api/v1/photos?count=1&order=random&q=primary%3Atrue%20photo%3Atrue%20public%3Atrue'
    )
    expect(http.calls[0][1]).toMatchObject({ headers: { Authorization: 'Bearer secret' }, timeoutMs: 30000 })
    expect(fetchImage).toHaveBeenCalledWith(`https://photos.local/api/v1/t/${HASH}/tok3n/fit_1280`, {
      headers: { Authorization: 'Bearer secret' },
      saveAsset: { name: '20131127-152004-Water-Buffalo', extension: '.jpg', mode: 'auto' },
    })
    expect(app.state.photo).toEqual({
      source: 'photoprism',
      id: 'prjwufpt630fg1xo',
      originalFileName: '20131127-152004-Water-Buffalo.jpg',
      title: 'Buffalo / South Africa / 2013',
      place: 'Sundays River Valley, Eastern Cape, South Africa',
      make: 'Canon',
      model: 'EOS 6D',
      fNumber: 5.6,
      exposureTime: '1/160',
      iso: 320,
      focalLength: 93,
      dateTimeOriginal: '2013-11-27T17:20:04Z',
    })
  })

  it('needs no password and no token on a server in public mode', () => {
    const http = photoprism({ '/api/v1/photos': () => found([photo({ PlaceLabel: 'Unknown', Iso: 0 })], '') })
    const fetchImage = mock.fetchImage(() => mock.image())
    const app = makeApp({ config: config({ appPassword: '', saveAssets: 'never', metadataStateKey: 'photo' }) })
    get(app, makeContext())
    expect(http.calls.length).toBe(1)
    expect(http.calls[0][1].headers.Authorization).toBeUndefined()
    expect(fetchImage.calls[0][0]).toBe(`https://photos.local/api/v1/t/${HASH}/public/fit_1280`)
    expect(fetchImage.calls[0][1].headers).toBeUndefined()
    expect(fetchImage.calls[0][1].saveAsset).toBeUndefined()
    expect(app.state.photo.place).toBeUndefined()
    expect(app.state.photo.iso).toBeUndefined()
  })

  it('asks the session for the token where the headers do not show it', () => {
    const http = photoprism({
      '/api/v1/photos': () => found([photo()], ''),
      '/api/v1/session': () => mock.json({ config: { previewToken: 's3ss', downloadToken: 'other' } }),
    })
    const fetchImage = mock.fetchImage(() => mock.image())
    get(makeApp({ config: config() }), makeContext())
    expect(http.calls[1][0]).toBe('https://photos.local/api/v1/session')
    expect(http.calls[1][1].headers.Authorization).toBe('Bearer secret')
    expect(fetchImage.calls[0][0]).toContain(`/${HASH}/s3ss/`)
    // A server in public mode that was given a password all the same: its session says the word it takes.
    photoprism({
      '/api/v1/photos': () => found([photo()], ''),
      '/api/v1/session': () => mock.json({ config: { previewToken: 'public' } }),
    })
    get(makeApp({ config: config() }), makeContext())
    expect(fetchImage.calls[1][0]).toContain(`/${HASH}/public/`)
    // A session that will not say: an app password for photos alone (PhotoPrism 2026-12 answers it 403).
    photoprism({
      '/api/v1/photos': () => found([photo()], ''),
      '/api/v1/session': () => mock.response(403, { error: 'Permission denied', code: 403 }),
    })
    expect(() => get(makeApp({ config: config() }), makeContext())).toThrow(
      'PhotoPrism did not say the token its pictures need (HTTP 403: Permission denied)'
    )
    expect(fetchImage.calls.length).toBe(2)
  })

  it("adds its filters after the owner's search, and takes the newest when asked", () => {
    expect(searchFor('')).toBe('primary:true photo:true public:true')
    expect(searchFor(' album:"Summer 2024" favorite:true ')).toBe(
      'album:"Summer 2024" favorite:true primary:true photo:true public:true'
    )
    const http = photoprism({ '/api/v1/photos': () => found([photo()]) })
    mock.fetchImage(() => mock.image())
    get(makeApp({ config: config({ query: 'label:cat', order: 'newest' }) }), makeContext())
    expect(http.calls[0][0]).toBe(
      'https://photos.local/api/v1/photos?count=1&order=newest&q=label%3Acat%20primary%3Atrue%20photo%3Atrue%20public%3Atrue'
    )
  })

  it('keeps private photos out whatever the search says, unless the app shows them', () => {
    // PhotoPrism goes by the last public: it reads (demo.photoprism.app, 2026-12), so a search cannot ask them back.
    expect(searchFor('private:true public:false')).toBe('private:true public:false primary:true photo:true public:true')
    // An open quote would take the filters after it as its own text: it is closed first.
    expect(searchFor('private:true title:"*|')).toBe('private:true title:"*|" primary:true photo:true public:true')
    expect(searchFor('private:true title:"*|""')).toBe('private:true title:"*|""" primary:true photo:true public:true')
    expect(searchFor('private:true', true)).toBe('private:true primary:true photo:true')
    const http = photoprism({ '/api/v1/photos': () => found([photo()]) })
    mock.fetchImage(() => mock.image())
    get(makeApp({ config: config({ query: 'private:true', showPrivate: 'true' }) }), makeContext())
    expect(http.calls[0][0]).toContain('q=private%3Atrue%20primary%3Atrue%20photo%3Atrue')
    expect(http.calls[0][0]).not.toContain('public')
    get(makeApp({ config: config({ query: 'private:true' }) }), makeContext())
    expect(http.calls[1][0]).toContain('photo%3Atrue%20public%3Atrue')
  })

  it('picks the smallest size that is as big as the box it draws in', () => {
    expect(sizeFor(480, 480)).toBe('fit_720')
    expect(sizeFor(800, 480)).toBe('fit_1280')
    expect(sizeFor(480, 800)).toBe('fit_1280')
    expect(sizeFor(1600, 1200)).toBe('fit_1920')
    expect(sizeFor(1200, 1600)).toBe('fit_2048')
    expect(sizeFor(3840, 2160)).toBe('fit_3840')
    expect(sizeFor(8000, 8000)).toBe('fit_3840')
    photoprism({ '/api/v1/photos': () => found([photo()]) })
    const fetchImage = mock.fetchImage(() => mock.image())
    get(makeApp({ config: config() }), makeContext({ targetWidth: 400, targetHeight: 300 }))
    expect(fetchImage.calls[0][0]).toContain('/fit_720')
    get(makeApp({ config: config({ size: 'fit_2560' }) }), makeContext())
    expect(fetchImage.calls[1][0]).toContain('/fit_2560')
    get(makeApp({ config: config(), frame: { width: 1200, height: 1600 } }), makeContext({ hasImage: false }))
    expect(fetchImage.calls[2][0]).toContain('/fit_2048')
  })

  it('names what went wrong', () => {
    const run = (extra: Record<string, unknown> = {}) => get(makeApp({ config: config(extra) }), makeContext())
    expect(() => run({ url: '' })).toThrow("Please provide your PhotoPrism server's address")
    expect(() => run({ url: 'photos.local' })).toThrow('must start with http:// or https://')
    // The answers of a PhotoPrism that wants a login (2026-12): none given, and one for WebDAV alone.
    photoprism({ '/api/v1/photos': () => mock.response(401, { error: 'Please log in to your account', code: 401 }) })
    expect(() => run({ appPassword: '' })).toThrow('asks for an app password (HTTP 401: Please log in to your account)')
    expect(() => run()).toThrow(
      'refused the app password (HTTP 401: Please log in to your account): check that it is typed'
    )
    photoprism({ '/api/v1/photos': () => mock.response(403, { error: 'Permission denied', code: 403 }) })
    expect(() => run()).toThrow(
      'PhotoPrism refused the app password (HTTP 403: Permission denied): it needs Full Access'
    )
    photoprism({ '/api/v1/photos': () => mock.response(400, { error: 'Unknown filter: nosuch' }) })
    expect(() => run()).toThrow('Error asking PhotoPrism for a photo: HTTP 400: Unknown filter: nosuch')
    photoprism({ '/api/v1/photos': () => ({ status: 0, error: 'timeout' }) })
    expect(() => run()).toThrow('request failed: timeout')
    photoprism({ '/api/v1/photos': () => mock.response(200, '<!DOCTYPE html>') })
    expect(() => run()).toThrow('did not answer as a PhotoPrism server does')
    photoprism({ '/api/v1/photos': () => found([]) })
    expect(() => run()).toThrow('PhotoPrism has no photos to show.')
    expect(() => run({ query: 'label:cat' })).toThrow('No photos in PhotoPrism match "label:cat".')
    photoprism({ '/api/v1/photos': () => found([photo()]) })
    mock.fetchImage(() => ({ image: null, error: 'decode' }))
    expect(() => run()).toThrow('Error fetching image from PhotoPrism: decode')
  })
})
