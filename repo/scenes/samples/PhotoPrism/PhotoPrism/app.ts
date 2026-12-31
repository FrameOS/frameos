// PhotoPrism photos: one search for the photo, its picture through frameos.fetchImage (decoded natively).
// The API: https://docs.photoprism.app/developer-guide/api/

// The sizes PhotoPrism makes of every photo and the box each one fits into, smallest first.
export const SIZES = [
  ['fit_720', 720, 720],
  ['fit_1280', 1280, 1024],
  ['fit_1920', 1920, 1200],
  ['fit_2048', 2048, 2048],
  ['fit_2560', 2560, 1600],
  ['fit_3840', 3840, 2400],
]

/** The smallest size that is as big as the box the photo is drawn in. */
export function sizeFor(width, height) {
  for (const [name, w, h] of SIZES) if (w >= width && h >= height) return name
  return SIZES[SIZES.length - 1][0]
}

// What every search asks for after the owner's own: the file of a photo PhotoPrism makes its pictures of, no
// videos, and nothing marked private unless the app says so (a frame hangs where guests see it, and a scene's
// Search may be a field anybody at the frame can type in). PhotoPrism goes by the last `public:` it reads, so
// ours comes last, after a search whose quotes are closed: an open one takes what follows as its own text.
export function searchFor(query, withPrivate = false) {
  let own = String(query ?? '').trim()
  if ((own.split('"').length - 1) % 2) own += '"'
  return [own, 'primary:true', 'photo:true', withPrivate ? '' : 'public:true'].filter(Boolean).join(' ')
}

function request(password, url) {
  const headers = { Accept: 'application/json' }
  if (password) headers.Authorization = `Bearer ${password}`
  return frameos.httpRequest(url, { headers, timeoutMs: 30000 })
}

function parse(body) {
  try {
    return JSON.parse(body ?? '')
  } catch {
    return null
  }
}

function httpError(r) {
  if (r.status === 0) return r.error ? `request failed: ${r.error}` : 'request failed'
  const error = parse(r.body)?.error
  return typeof error === 'string' && error ? `HTTP ${r.status}: ${error}` : `HTTP ${r.status}`
}

// A picture's address carries a token. The search's answer has it in a header; where that is not seen (a
// FrameOS before 2026.11.12 shows no headers, an ESP32 the first 2 KB of them) the session says it. A server
// in public mode has none and takes the word "public".
function previewToken(server, password, search) {
  const sent = search.headers?.['x-preview-token']
  if (sent) return String(sent)
  if (!password) return 'public'
  const r = request(password, `${server}/api/v1/session`)
  const token = r.status === 200 ? parse(r.body)?.config?.previewToken : ''
  if (typeof token === 'string' && token) return token
  // (A session answers an app password with Full Access alone: one for photos only gets a 403 here.)
  throw new Error(
    `PhotoPrism did not say the token its pictures need (${httpError(r)}): try an app password with Full Access.`
  )
}

const baseName = (path) => String(path ?? '').replace(/^.*\//, '')

function metadata(photo) {
  const data = { source: 'photoprism', id: String(photo.UID ?? '') }
  const add = (key, value) => {
    if (value !== undefined && value !== null && value !== '' && value !== 0) data[key] = value
  }
  add('originalFileName', baseName(photo.OriginalName || photo.FileName))
  add('title', photo.Title)
  add('caption', photo.Caption)
  add('place', photo.PlaceLabel === 'Unknown' ? '' : photo.PlaceLabel)
  // The camera's fields under the names the Immich app gives them, so one caption reads either.
  add('make', photo.CameraMake)
  add('model', photo.CameraModel)
  add('fNumber', photo.FNumber)
  add('exposureTime', photo.Exposure)
  add('iso', photo.Iso)
  add('focalLength', photo.FocalLength)
  add('dateTimeOriginal', photo.TakenAtLocal)
  return data
}

export function get(app, context) {
  const c = app.config
  // getSetting: a field fed by an empty scene field is empty, settingsKey or not.
  const saved = frameos.getSetting('photoprism', 'url')
  const server = String(c.url || saved || '')
    .trim()
    .replace(/\/+$/, '')
  if (!server) {
    throw new Error(
      "Please provide your PhotoPrism server's address: save it as the service key photoprism.url, or type it into the settings."
    )
  }
  // (The address is a service key: it is not repeated in an error, which a log keeps.)
  if (!/^https?:\/\//i.test(server))
    throw new Error('The PhotoPrism server address must start with http:// or https://.')
  // The saved key goes to the saved address alone, never to one typed here.
  const password = String(
    c.appPassword || (!c.url || c.url === saved ? frameos.getSetting('photoprism', 'appPassword') : '') || ''
  ).trim()
  const query = String(c.query || '').trim()

  const order = c.order === 'newest' ? 'newest' : 'random'
  const search = request(
    password,
    `${server}/api/v1/photos?count=1&order=${order}&q=${encodeURIComponent(searchFor(query, String(c.showPrivate) === 'true'))}`
  )
  if (search.status === 401 || search.status === 403) {
    const said = httpError(search)
    if (!password) {
      throw new Error(
        `This PhotoPrism server asks for an app password (${said}): make one in PhotoPrism under Settings, Account, Apps and Devices.`
      )
    }
    throw new Error(
      search.status === 403
        ? `PhotoPrism refused the app password (${said}): it needs Full Access, the WebDAV scope is not enough.`
        : `PhotoPrism refused the app password (${said}): check that it is typed right and has not expired.`
    )
  }
  if (search.status !== 200) throw new Error(`Error asking PhotoPrism for a photo: ${httpError(search)}`)
  const found = parse(search.body)
  if (!Array.isArray(found))
    throw new Error('That address did not answer as a PhotoPrism server does: check the server URL.')
  const photo = found.find((p) => p && typeof p === 'object' && typeof p.Hash === 'string' && p.Hash)
  if (!photo) throw new Error(query ? `No photos in PhotoPrism match "${query}".` : 'PhotoPrism has no photos to show.')

  // The box the photo is drawn in: the one it feeds, else the canvas, else the frame.
  const width = context?.targetWidth || context?.imageWidth || app.frame.width || 0
  const height = context?.targetHeight || context?.imageHeight || app.frame.height || 0
  const size = SIZES.some(([name]) => name === c.size) ? c.size : sizeFor(width, height)
  const data = metadata(photo)
  frameos.log(`Showing PhotoPrism photo ${data.id} (${data.title || data.originalFileName || 'untitled'}, ${size})`)

  const token = previewToken(server, password, search)
  const saveAsset =
    c.saveAssets === 'auto' || c.saveAssets === 'always'
      ? {
          name: (data.originalFileName || '').replace(/\.[^.]*$/, '') || data.id || photo.Hash,
          extension: '.jpg',
          mode: c.saveAssets,
        }
      : undefined
  const url = `${server}/api/v1/t/${encodeURIComponent(photo.Hash)}/${encodeURIComponent(token)}/${size}`
  const picture = frameos.fetchImage(
    url,
    password ? { headers: { Authorization: `Bearer ${password}` }, saveAsset } : { saveAsset }
  )
  if (!picture.image) throw new Error(`Error fetching image from PhotoPrism: ${picture.error ?? 'no image'}`)
  const stateKey = String(c.metadataStateKey || '').trim()
  if (stateKey) frameos.setState(stateKey, data)
  return picture.image
}
