// The frame's half of upload.frameos.net (docs/upload-to-frame.md): a
// session with a code for phones, asked now and then what has come in, and
// each file taken a range of bytes at a time into the assets folder, so a
// big one fits an ESP32's memory. The relay holds a file until the frame
// says it has it; the frame never takes its word for a name, a folder or a
// kind: it cleans and checks them itself.
//
// State, in the scene's private disk fields:
//   session: { service, id, token, code, url, site, expiresAt, maxBytes }
//   inbox:   { active: { id, name, size, path, offset, retries, startedAt } | null,
//              recent: [{ s: 'saved' | 'refused' | 'failed', name, path, bytes, error, at }] }

export const DEFAULT_SERVICE = 'https://upload.frameos.net'

// The kinds of file a frame may be set to take, as extensions.
const PICTURES = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg']
export const KINDS = {
  any: null,
  pictures: PICTURES,
  media: PICTURES.concat(['mp4', 'mov', 'm4v', 'webm', 'mkv']),
  documents: ['pdf', 'epub', 'txt', 'md', 'json', 'csv', 'zip'],
}

export const extensionOf = (name) => {
  const dot = String(name).lastIndexOf('.')
  return dot > 0 ? String(name).slice(dot + 1).toLowerCase() : ''
}

// A name as the assets folder takes it on every frame (an ESP32's card
// included): accents taken off letters, anything but letters, digits and a
// few signs made "_", no dot at the start. "" when nothing is left.
function plainText(text) {
  let clean = String(text || '')
  try {
    clean = clean.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  } catch (e) {
    // no normalize: the line below makes accented letters "_"
  }
  return clean
    .replace(/[^A-Za-z0-9 ._()+,=@-]/g, '_')
    .replace(/_{2,}/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.]+/, '')
    .trim()
}

// A phone's file name, its folders taken off, at most 96 characters with
// the extension kept.
export function safeName(name) {
  let text = plainText(String(name || '').split(/[\/\\]/).pop())
  if (!text || /^[_.]+$/.test(text)) text = 'upload'
  if (text.length > 96) {
    const ext = extensionOf(text)
    const tail = ext && ext.length <= 8 ? '.' + ext : ''
    text = text.slice(0, 96 - tail.length) + tail
  }
  return text
}

// The folder setting as a path in the assets folder: no "..", no hidden
// folders, no slashes at the ends. "" is the assets folder itself.
export function safeFolder(folder) {
  return String(folder ?? '')
    .split(/[\/\\]/)
    .map((part) => plainText(part).slice(0, 64))
    .filter((part) => part && !/^[_.]+$/.test(part))
    .join('/')
}

export const pathIn = (folder, name) => (folder ? `${folder}/${name}` : name)

// Why no file can be kept here, or null: { title, text } for the screen. Tried
// with a file of two bytes, because nothing else says it: a frame with an
// empty card slot lists its assets folder as empty, and one with no slot
// keeps its assets in the internal storage, where this works.
export function savingProblem(app) {
  const probe = '.upload-check'
  if (frameos.writeAsset(probe, 'b2s=')) {
    frameos.deleteAsset(probe)
    return null
  }
  const storages = Array.isArray(app.frame.storages) ? app.frame.storages : []
  const noCard = storages.length > 0 && !storages.some((s) => s && s.id === 'assets') && !(frameos.listAssets('', { shallow: true }) || []).length
  return noCard
    ? { title: 'No TF card', text: 'Files are saved on a TF card, and this frame has none in. Put one in and restart the frame.' }
    : { title: 'No room for files', text: "The frame's storage is full or cannot be written to. Make some room, then check again." }
}

// The first of "photo.jpg", "photo (2).jpg", ... that is not there.
export function freeName(folder, name) {
  if (!frameos.assetExists(pathIn(folder, name))) return name
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  for (let n = 2; n < 1000; n++) {
    const candidate = `${stem} (${n})${ext}`
    if (!frameos.assetExists(pathIn(folder, candidate))) return candidate
  }
  return `${stem} (${Date.now()})${ext}`
}

export const readJson = (value) => {
  if (typeof value !== 'string') return value && typeof value === 'object' ? value : null
  try {
    return JSON.parse(value)
  } catch (e) {
    return null
  }
}

const bytesOf = (b64) => {
  const s = String(b64 || '')
  if (!s.length) return 0
  return Math.floor((s.length * 3) / 4) - (s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0)
}

// One call to the relay: { status, data } (data the JSON answer, or null),
// or { status: 0, error } when there was no answer.
function call(service, method, path, token, body, timeoutMs) {
  const headers = { 'Content-Type': 'application/json' }
  if (token) headers.Authorization = `Bearer ${token}`
  const res = frameos.httpRequest(service + path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : '',
    timeoutMs: timeoutMs || 15000,
  })
  if (!res || res.error || !res.status) return { status: 0, data: null, error: plainError(res && res.error) }
  return { status: res.status, data: readJson(res.body), error: '' }
}

function plainError(error) {
  const text = String(error || 'no answer')
  if (/Local network access is off/.test(text)) return text
  if (/timed? ?out|timeout/i.test(text)) return 'The upload service took too long to answer'
  return text.length > 140 ? text.slice(0, 137) + '...' : text
}

const answerError = (answer, what) =>
  answer.status === 0
    ? `Cannot reach the upload service: ${answer.error}`
    : (answer.data && answer.data.message) || `The upload service answered ${answer.status} to ${what}`

// What the frame tells the relay of itself: shown on the phone, and the
// rules the relay holds a phone's file to before the frame sees it.
export const facts = (settings, frame) => ({
  name: settings.name,
  folder: settings.folder,
  accept: settings.accept,
  maxBytes: settings.maxBytes,
  width: frame.width,
  height: frame.height,
})

// A new session: { session } or { error }.
export function openSession(settings, frame) {
  const answer = call(settings.service, 'POST', '/api/frame/sessions', '', facts(settings, frame), 20000)
  const data = answer.data
  if (answer.status !== 201 || !data || !data.id || !data.token || !data.code) {
    return { session: null, error: answerError(answer, 'a new code'), retryAfter: answer.status === 429 || answer.status === 503 ? 60 : 30 }
  }
  return {
    session: {
      service: settings.service,
      id: String(data.id),
      token: String(data.token),
      code: String(data.code),
      url: String(data.url || `${settings.service}/${data.code}`),
      site: String(data.site || settings.service.replace(/^[a-z]+:\/\//i, '')),
      expiresAt: Number(data.expiresAt) || Date.now() + 3600 * 1000,
      maxBytes: Number(data.maxBytes) || settings.maxBytes,
    },
    error: '',
  }
}

// What there is for the frame: { files, phones, uploading, next } or
// { gone } (the session is over: open another) or { error }.
export function poll(session, settings, frame) {
  const answer = call(session.service, 'POST', `/api/frame/sessions/${session.id}`, session.token, facts(settings, frame))
  if (answer.status === 404 || answer.status === 401) return { gone: true }
  if (answer.status !== 200 || !answer.data) return { error: answerError(answer, 'what came in') }
  const data = answer.data
  return {
    files: Array.isArray(data.files) ? data.files.filter((f) => f && f.id && typeof f.size === 'number') : [],
    phones: Number(data.phones) || 0,
    uploading: data.uploading === true,
    next: Math.max(1, Math.min(60, Number(data.next) || 5)),
  }
}

// The frame says it has a file (savedAs), or why it did not keep it (error).
export function settle(session, fileId, outcome) {
  call(session.service, 'POST', `/api/frame/sessions/${session.id}/files/${fileId}/done`, session.token, outcome)
}

export function closeSession(session) {
  call(session.service, 'DELETE', `/api/frame/sessions/${session.id}`, session.token, null, 5000)
}

// A file the relay listed, made a job: where it goes, or why it does not.
export function startJob(file, settings) {
  const name = safeName(file.name)
  if (settings.accept && !settings.accept.includes(extensionOf(name))) {
    return { job: null, refused: `This frame takes ${settings.accept.map((k) => '.' + k).join(' ')} files` }
  }
  if (file.size > settings.maxBytes) return { job: null, refused: 'Bigger than this frame takes' }
  const there = frameos.assetExists(pathIn(settings.folder, name))
  const finalName = there && settings.existing !== 'overwrite' ? freeName(settings.folder, name) : name
  return {
    job: { id: file.id, name: file.name, size: file.size, path: pathIn(settings.folder, finalName), offset: 0, retries: 0, startedAt: Date.now() },
    refused: '',
  }
}

// One range of the file, written: the job as it is now, and when it is over
// `outcome` ({ savedAs } or { error }) and `result` (what the screen lists).
// `gone`: the relay no longer has it (the phone took it back, it expired).
export function step(session, job, chunk) {
  const fail = (error) => {
    if (job.offset > 0 || frameos.assetExists(job.path)) frameos.deleteAsset(job.path)
    return { job: null, outcome: { error }, result: { s: 'failed', name: job.name, path: job.path, bytes: 0, error, at: Date.now() } }
  }
  const base = job.path.split('/').pop()
  const done = () => ({
    job: null,
    outcome: { savedAs: base },
    result: { s: 'saved', name: job.name, path: job.path, bytes: job.size, error: '', at: Date.now() },
  })
  if (job.size === 0) {
    if (!frameos.writeAsset(job.path, '')) return fail('The frame could not write the file: is its disk full?')
    return done()
  }
  const end = Math.min(job.offset + chunk, job.size) - 1
  const res = frameos.httpRequest(`${session.service}/api/frame/sessions/${session.id}/files/${job.id}`, {
    headers: { Authorization: `Bearer ${session.token}`, Range: `bytes=${job.offset}-${end}` },
    base64: true,
    timeoutMs: 30000,
  })
  if (res && (res.status === 404 || res.status === 401)) {
    if (job.offset > 0) frameos.deleteAsset(job.path)
    return { job: null, gone: true, outcome: null, result: null }
  }
  // A proxy that drops the range sends the whole file: taken as it is when
  // that is what was left to take.
  if (res && !res.error && res.status === 200 && job.offset === 0 && bytesOf(res.bodyBase64) === job.size) {
    if (!frameos.writeAsset(job.path, res.bodyBase64)) return fail('The frame could not write the file: is its disk full?')
    return done()
  }
  if (!res || res.error || res.status !== 206) {
    const retries = (job.retries || 0) + 1
    const why = res && res.status ? `The upload service answered ${res.status}` : plainError(res && res.error)
    if (retries >= 4) return fail(`The frame could not fetch it: ${why}`)
    return { job: { ...job, retries, lastError: why }, outcome: null, result: null }
  }
  const b64 = res.bodyBase64 || ''
  const bytes = bytesOf(b64)
  if (bytes !== end - job.offset + 1) return fail('The upload service sent a piece of the wrong size')
  const wrote = job.offset === 0 ? frameos.writeAsset(job.path, b64) : frameos.appendAsset(job.path, b64)
  if (!wrote) return fail('The frame could not write the file: is its disk full?')
  const offset = job.offset + bytes
  if (offset < job.size) return { job: { ...job, offset, retries: 0, lastError: '' }, outcome: null, result: null }
  const size = frameos.assetSize(job.path)
  if (size >= 0 && size !== job.size) return fail('The file on the frame came out the wrong size')
  return done()
}
