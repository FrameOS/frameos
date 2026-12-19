// The Winamp Skin Museum (skins.webamp.org, by Jordan Eldredge): its public
// GraphQL API at api.webamp.org lists, searches and describes the skins, and
// its files (each skin's .wsz and a screenshot) are on r2.webampskins.org by
// the skin's md5. Read with no account and no key, a page at a time when
// someone looks, never ahead; a skin is downloaded once, when someone picks
// it, straight into the frame's assets.
import { isClassicSkin, zipMembers } from './skin'

export const MUSEUM_API = 'https://api.webamp.org/graphql'
export const MUSEUM_SITE = 'https://skins.webamp.org'
export const CREDIT = 'Skins belong to their authors. From the Winamp Skin Museum, skins.webamp.org'

export type MuseumSkin = { md5: string; name: string; file: string; shot: string; wsz: string; page: string; readme?: string }
export type MuseumPage = { skins: MuseumSkin[]; count: number | null; error: string }

const FIELDS = 'md5 filename screenshot_url download_url museum_url nsfw'
const MD5 = /^[0-9a-f]{32}$/i

export const nameOf = (file: string) => String(file || '').replace(/\.(wsz|zip)$/i, '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim() || 'Untitled'

export function skinOf(node: any): MuseumSkin | null {
  if (!node || typeof node !== 'object' || !MD5.test(String(node.md5 || '')) || node.nsfw === true) return null
  if (node.__typename && node.__typename !== 'ClassicSkin') return null
  const md5 = String(node.md5).toLowerCase()
  const https = (u: any) => (typeof u === 'string' && /^https:\/\//.test(u) ? u : '')
  return {
    md5,
    name: nameOf(node.filename),
    file: String(node.filename || md5 + '.wsz'),
    shot: https(node.screenshot_url) || `https://r2.webampskins.org/screenshots/${md5}.png`,
    wsz: https(node.download_url) || `https://r2.webampskins.org/skins/${md5}.wsz`,
    page: https(node.museum_url) || `${MUSEUM_SITE}/skin/${md5}`,
    readme: typeof node.readme_text === 'string' ? node.readme_text : undefined,
  }
}

// One request's body: the museum's own order ("popular": the order its front
// page shows), a page of the approved skins from a place picked at random,
// a search by name, or one skin by its md5.
export function museumQuery(kind: string, opts: { first?: number; offset?: number; query?: string; md5?: string }) {
  const first = Math.max(1, Math.min(48, opts.first || 24))
  const offset = Math.max(0, Math.floor(opts.offset || 0))
  if (kind === 'search') {
    return {
      query: `query($q:String!,$first:Int!,$offset:Int!){search_classic_skins(query:$q,first:$first,offset:$offset,nsfw:false){${FIELDS}}}`,
      variables: { q: String(opts.query || '').slice(0, 80), first, offset },
    }
  }
  if (kind === 'skin') {
    return {
      query: `query($md5:String!){fetch_skin_by_md5(md5:$md5){__typename ${FIELDS} readme_text}}`,
      variables: { md5: String(opts.md5 || '').toLowerCase() },
    }
  }
  const how = kind === 'random' ? 'filter:APPROVED' : 'sort:MUSEUM'
  return {
    query: `query($first:Int!,$offset:Int!){skins(first:$first,offset:$offset,${how}){count nodes{${FIELDS}}}}`,
    variables: { first, offset },
  }
}

// What came back, as skins: nothing that is not a classic skin, and nothing
// the museum marks as not safe for work.
export function readPage(kind: string, res: any): MuseumPage {
  if (!res) return { skins: [], count: null, error: 'The museum did not answer' }
  if (res.error) return { skins: [], count: null, error: String(res.error) }
  if (res.status && res.status !== 200) return { skins: [], count: null, error: `The museum answered ${res.status}` }
  let json: any = null
  try {
    json = typeof res.body === 'string' ? JSON.parse(res.body) : res.body
  } catch (e) {
    return { skins: [], count: null, error: 'The museum sent something that is not JSON' }
  }
  if (!json || !json.data) {
    const msg = json && json.errors && json.errors[0] && json.errors[0].message
    return { skins: [], count: null, error: msg ? `The museum said: ${String(msg).slice(0, 120)}` : 'The museum sent no skins' }
  }
  if (kind === 'skin') {
    const one = skinOf(json.data.fetch_skin_by_md5)
    return { skins: one ? [one] : [], count: one ? 1 : 0, error: one ? '' : 'The museum has no classic skin by that md5' }
  }
  const list = kind === 'search' ? json.data.search_classic_skins : json.data.skins && json.data.skins.nodes
  const count = kind === 'search' ? null : json.data.skins ? Number(json.data.skins.count) || null : null
  const skins = (Array.isArray(list) ? list : []).map(skinOf).filter(Boolean) as MuseumSkin[]
  return { skins, count, error: '' }
}

export function askMuseum(kind: string, opts: { first?: number; offset?: number; query?: string; md5?: string }): MuseumPage {
  const res = frameos.httpRequest(MUSEUM_API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(museumQuery(kind, opts)),
    timeoutMs: 20000,
  })
  return readPage(kind, res)
}

// A link to a skin on the museum (or webamp.org with ?skinUrl=), or its md5.
export function md5From(text: string): string {
  const s = String(text || '').trim()
  if (MD5.test(s)) return s.toLowerCase()
  const m = /(?:skins\.webamp\.org\/skin\/|webampskins\.org\/(?:skins|screenshots)\/)([0-9a-f]{32})/i.exec(s)
  return m ? m[1].toLowerCase() : ''
}

// A file name for the assets from the museum's.
export function fileNameFor(skin: MuseumSkin) {
  const stem = nameOf(skin.file).replace(/[^A-Za-z0-9 ._()+,=@-]/g, '_').replace(/_+/g, '_').replace(/^[\s.]+/, '').slice(0, 80).trim()
  return (stem || skin.md5) + '.wsz'
}

const CHUNK = 256 * 1024
const MOST = 8 * 1024 * 1024

// Downloads a skin into `folder` a piece at a time and checks it is a
// classic skin; one that is not is deleted again. Returns the path, or why not.
export function downloadSkin(skin: MuseumSkin, folder = 'skins', taken: (path: string) => boolean = (p) => frameos.assetExists(p)): { path?: string; error?: string } {
  if (!/^https:\/\//.test(skin.wsz)) return { error: 'No address to download it from' }
  let name = fileNameFor(skin)
  let path = `${folder}/${name}`
  if (taken(path)) {
    name = name.replace(/\.wsz$/, ` (${skin.md5.slice(0, 6)}).wsz`)
    path = `${folder}/${name}`
  }
  frameos.makeAssetFolder(folder)
  let offset = 0
  let total: number | null = null
  for (let step = 0; step < 64; step++) {
    const res = frameos.httpRequest(skin.wsz, { headers: { Range: `bytes=${offset}-${offset + CHUNK - 1}` }, base64: true, timeoutMs: 30000 })
    if (!res || res.error || !res.status) {
      if (offset) frameos.deleteAsset(path)
      return { error: res && res.error ? String(res.error) : 'The download did not answer' }
    }
    if (res.status === 416 && offset > 0) break
    if (res.status !== 200 && res.status !== 206) {
      if (offset) frameos.deleteAsset(path)
      return { error: `The download answered ${res.status}` }
    }
    const b64 = String(res.bodyBase64 || '')
    const bytes = b64.length ? Math.floor((b64.length * 3) / 4) - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0) : 0
    const ok = offset === 0 || res.status === 200 ? frameos.writeAsset(path, b64) : frameos.appendAsset(path, b64)
    if (!ok) return { error: 'The frame could not write the skin into its assets' }
    if (res.status === 200) {
      offset = bytes
      break
    }
    const range = /\/\s*(\d+)\s*$/.exec(String((res.headers && res.headers['content-range']) || ''))
    if (range) total = Number(range[1])
    offset += bytes
    if (bytes < CHUNK || (total != null && offset >= total)) break
    if (offset > MOST) {
      frameos.deleteAsset(path)
      return { error: 'That skin is bigger than 8 MB: not a classic skin' }
    }
  }
  if (!isClassicSkin(zipMembers(path))) {
    frameos.deleteAsset(path)
    return { error: 'Not a classic skin: it has no main window (main.bmp)' }
  }
  return { path }
}
