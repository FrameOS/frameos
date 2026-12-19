// Jellyfin's API, called straight from the frame. Shapes and paths are
// Jellyfin 10.9 and newer (checked against Jellyfin 12.4 in Docker and its
// OpenAPI spec); a 10.8 server answers 404 to /UserViews, /UserItems/Resume
// and /Items/Latest, and is asked again at the /Users/{id}/... paths it has.

export const CLIENT_NAME = 'FrameOS'
export const CLIENT_VERSION = '1.0.0'
export const DEVICE_NAME = 'FrameOS frame'
// Jellyfin forgets a Quick Connect code after ten minutes.
export const CODE_MINUTES = 10
export const LAN_OFF = 'Local network access is off for this frame'
const TICKS = 10000000

// What the person typed as the server: "192.168.1.20:8096", "jelly.example.com",
// or the web app's address with "/web/#/home" after it.
export function serverOf(text: string): string {
  let s = String(text || '').trim()
  if (!s) return ''
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`
  const web = s.search(/\/web(\/|#|$)/i)
  if (web > 0) s = s.slice(0, web)
  const hash = s.indexOf('#')
  if (hash > 0) s = s.slice(0, hash)
  return s.replace(/\/+$/, '')
}

export function newDeviceId(): string {
  let id = 'frameos-'
  for (let i = 0; i < 24; i++) id += '0123456789abcdef'[Math.floor(Math.random() * 16)]
  return id
}

export function authHeader(device: string, token: string): string {
  const base = `MediaBrowser Client="${CLIENT_NAME}", Device="${DEVICE_NAME}", DeviceId="${device}", Version="${CLIENT_VERSION}"`
  return token ? `${base}, Token="${token}"` : base
}

export type Conn = { base: string; device: string; token: string; user: string; old?: boolean }
export type Reply = { status: number; data: any; error: string }

export function call(conn: Conn, path: string, opts: { method?: string; body?: any; wait?: number } = {}): Reply {
  const headers: Record<string, string> = { Authorization: authHeader(conn.device, conn.token), Accept: 'application/json' }
  let body: string | undefined
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify(opts.body)
  }
  let r: any
  try {
    r = frameos.httpRequest(conn.base + path, { method: opts.method || 'GET', headers, body, timeoutMs: opts.wait || 15000 })
  } catch (e) {
    return { status: 0, data: null, error: String((e as any)?.message || e) }
  }
  if (!r || !r.status) return { status: 0, data: null, error: String(r?.error || 'no answer') }
  const text = r.body === undefined || r.body === null ? '' : String(r.body)
  if (r.status >= 200 && r.status < 300) {
    if (!text) return { status: r.status, data: null, error: '' }
    try {
      return { status: r.status, data: JSON.parse(text), error: '' }
    } catch (e) {
      return { status: r.status, data: null, error: 'not json' }
    }
  }
  let why = text.slice(0, 160)
  try {
    const p = JSON.parse(text)
    why = typeof p === 'string' ? p : p?.title || p?.detail || why
  } catch (e) {}
  return { status: r.status, data: null, error: why || `HTTP ${r.status}` }
}

// The newer path, then the 10.8 one when the server does not know it.
function either(conn: Conn, now: string, then: string): Reply {
  if (!conn.old) {
    const r = call(conn, now)
    if (r.status !== 404) return r
    conn.old = true
  }
  return call(conn, then)
}

// The frame's own words when a cloud frame may not reach the local network.
export function lanOff(error: string) {
  return String(error || '').toLowerCase().indexOf(LAN_OFF.toLowerCase()) >= 0
}

// ------------------------------------------------------------------ signing in

export type ServerFacts = { name: string; version: string; id: string; ready: boolean }

export function serverFacts(conn: Conn): { facts: ServerFacts | null; reply: Reply } {
  const reply = call({ ...conn, token: '' }, '/System/Info/Public', { wait: 8000 })
  const d = reply.data
  if (!d || typeof d !== 'object' || !d.Id) return { facts: null, reply }
  return { facts: { name: String(d.ServerName || 'Jellyfin'), version: String(d.Version || ''), id: String(d.Id), ready: d.StartupWizardCompleted !== false }, reply }
}

export function quickConnectOn(conn: Conn): boolean | null {
  const r = call({ ...conn, token: '' }, '/QuickConnect/Enabled')
  if (r.status !== 200) return null
  return r.data === true
}

export type Code = { secret: string; code: string; until: number }

export function startCode(conn: Conn, now: number): { code: Code | null; reply: Reply } {
  const reply = call({ ...conn, token: '' }, '/QuickConnect/Initiate', { method: 'POST' })
  const d = reply.data
  if (!d || !d.Secret || !d.Code) return { code: null, reply }
  return { code: { secret: String(d.Secret), code: String(d.Code), until: now + CODE_MINUTES * 60000 }, reply }
}

// 'yes' once someone entered the code, 'wait' until then, 'gone' when the
// server no longer knows it (ran out, or the server restarted).
export function checkCode(conn: Conn, secret: string): { state: 'yes' | 'wait' | 'gone' | 'trouble'; reply: Reply } {
  const reply = call({ ...conn, token: '' }, `/QuickConnect/Connect?secret=${encodeURIComponent(secret)}`)
  if (reply.status === 404) return { state: 'gone', reply }
  if (reply.status !== 200 || !reply.data) return { state: 'trouble', reply }
  return { state: reply.data.Authenticated ? 'yes' : 'wait', reply }
}

export type Account = { token: string; userId: string; userName: string }

function accountOf(reply: Reply): Account | null {
  const d = reply.data
  if (!d || !d.AccessToken || !d.User) return null
  return { token: String(d.AccessToken), userId: String(d.User.Id), userName: String(d.User.Name || '') }
}

export function finishCode(conn: Conn, secret: string): { account: Account | null; reply: Reply } {
  const reply = call({ ...conn, token: '' }, '/Users/AuthenticateWithQuickConnect', { method: 'POST', body: { Secret: secret } })
  return { account: accountOf(reply), reply }
}

export function withPassword(conn: Conn, name: string, password: string): { account: Account | null; reply: Reply } {
  const reply = call({ ...conn, token: '' }, '/Users/AuthenticateByName', { method: 'POST', body: { Username: name, Pw: password } })
  return { account: accountOf(reply), reply }
}

// Whose token this is. An API key belongs to no user: Jellyfin answers 400
// to /Users/Me, and the frame picks the user the User field names.
export function whoIs(conn: Conn, wanted: string): { id: string; name: string; key: boolean; others: string[] } | { refused: true } | { problem: Reply } {
  const me = call(conn, '/Users/Me')
  if (me.status === 200 && me.data?.Id) return { id: String(me.data.Id), name: String(me.data.Name || ''), key: false, others: [] }
  if (me.status === 401) return { refused: true }
  if (me.status !== 400 && me.status !== 403 && me.status !== 404) return { problem: me }
  const all = call(conn, '/Users')
  if (all.status === 401 || all.status === 403) return { refused: true }
  if (!Array.isArray(all.data)) return { problem: all }
  const users = all.data.filter((u: any) => u && !u.Policy?.IsDisabled)
  const want = String(wanted || '').trim().toLowerCase()
  const pick = (want && users.find((u: any) => String(u.Name).toLowerCase() === want)) || (!want && users[0]) || null
  const others = users.map((u: any) => String(u.Name))
  if (!pick) return { id: '', name: '', key: true, others }
  return { id: String(pick.Id), name: String(pick.Name), key: true, others }
}

// ------------------------------------------------------------------ items

export type Pic = { id: string; kind: string; tag: string }
export type Item = {
  id: string
  type: string
  name: string
  year?: number
  series?: string
  seriesId?: string
  season?: number
  episode?: number
  artist?: string
  run?: number
  at?: number
  played?: boolean
  left?: number
  kids?: number
  media?: string
  poster?: Pic
  wide?: Pic
}

const pic = (id: any, kind: string, tag: any): Pic | undefined => (id && tag ? { id: String(id), kind, tag: String(tag) } : undefined)

export function slim(d: any): Item {
  const tags = d.ImageTags || {}
  const own = pic(d.Id, 'Primary', tags.Primary)
  const backdrop = pic(d.Id, 'Backdrop', (d.BackdropImageTags || [])[0])
  const thumb = pic(d.Id, 'Thumb', tags.Thumb)
  const parentThumb = pic(d.ParentThumbItemId, 'Thumb', d.ParentThumbImageTag)
  const parentBackdrop = pic(d.ParentBackdropItemId, 'Backdrop', (d.ParentBackdropImageTags || [])[0])
  const seriesPoster = pic(d.SeriesId, 'Primary', d.SeriesPrimaryImageTag)
  const albumPoster = pic(d.AlbumId, 'Primary', d.AlbumPrimaryImageTag)
  const wideOwn = own && Number(d.PrimaryImageAspectRatio || 0) > 1.2 ? own : undefined
  const type = String(d.Type || '')
  const user = d.UserData || {}
  const item: Item = { id: String(d.Id), type, name: String(d.Name || '') }
  if (d.ProductionYear) item.year = Number(d.ProductionYear)
  if (d.SeriesName) item.series = String(d.SeriesName)
  if (d.SeriesId) item.seriesId = String(d.SeriesId)
  if (type === 'Episode' || type === 'Audio') {
    if (d.ParentIndexNumber !== undefined && d.ParentIndexNumber !== null) item.season = Number(d.ParentIndexNumber)
    if (d.IndexNumber !== undefined && d.IndexNumber !== null) item.episode = Number(d.IndexNumber)
  } else if (type === 'Season' && d.IndexNumber !== undefined && d.IndexNumber !== null) item.season = Number(d.IndexNumber)
  const artist = d.AlbumArtist || (d.Artists || [])[0]
  if (artist) item.artist = String(artist)
  if (d.RunTimeTicks) item.run = Math.round(Number(d.RunTimeTicks) / TICKS)
  if (user.PlaybackPositionTicks) item.at = Math.round(Number(user.PlaybackPositionTicks) / TICKS)
  if (user.Played) item.played = true
  if (user.UnplayedItemCount) item.left = Number(user.UnplayedItemCount)
  if (d.ChildCount) item.kids = Number(d.ChildCount)
  if (d.MediaType && d.MediaType !== 'Unknown') item.media = String(d.MediaType)
  if (type === 'Episode') {
    item.poster = seriesPoster || own
    item.wide = parentThumb || parentBackdrop || wideOwn || own
  } else if (type === 'Audio') {
    item.poster = albumPoster || own
  } else if (type === 'Season') {
    item.poster = own || seriesPoster
    item.wide = parentThumb || parentBackdrop
  } else {
    item.poster = own
    item.wide = thumb || backdrop || wideOwn || parentThumb || parentBackdrop
  }
  return item
}

// What a list asks for: images and play state, nothing else.
const LIST = 'fields=PrimaryImageAspectRatio&enableImageTypes=Primary,Backdrop,Thumb&imageTypeLimit=1&enableUserData=true'
const listOf = (r: Reply) => (r.status === 200 ? (Array.isArray(r.data) ? r.data : r.data?.Items || []).map(slim) : null)

export type Library = { id: string; name: string; kind: string; pic?: Pic }
// The kinds a frame browses; books, playlists, photos and TV are left out.
export const KINDS = ['movies', 'tvshows', 'music', 'homevideos', 'musicvideos', 'boxsets', '']

export function libraries(conn: Conn): { list: Library[] | null; reply: Reply } {
  const reply = either(conn, `/UserViews?userId=${conn.user}`, `/Users/${conn.user}/Views`)
  if (reply.status !== 200) return { list: null, reply }
  const list = (reply.data?.Items || [])
    .filter((v: any) => KINDS.indexOf(String(v.CollectionType || '')) >= 0)
    .slice(0, 12)
    .map((v: any) => ({ id: String(v.Id), name: String(v.Name), kind: String(v.CollectionType || ''), pic: pic(v.Id, 'Primary', v.ImageTags?.Primary) }))
  return { list, reply }
}

export function resume(conn: Conn, count: number): { list: Item[] | null; reply: Reply } {
  const q = `limit=${count}&mediaTypes=Video&enableTotalRecordCount=false&${LIST}`
  const reply = either(conn, `/UserItems/Resume?userId=${conn.user}&${q}`, `/Users/${conn.user}/Items/Resume?${q}`)
  return { list: listOf(reply), reply }
}

// The episode to watch next in each show; for one show, the one started too.
export function nextUp(conn: Conn, count: number, seriesId = ''): { list: Item[] | null; reply: Reply } {
  const reply = call(conn, `/Shows/NextUp?userId=${conn.user}&limit=${count}&enableResumable=${seriesId ? 'true' : 'false'}&enableTotalRecordCount=false${seriesId ? `&seriesId=${seriesId}` : ''}&${LIST}`)
  return { list: listOf(reply), reply }
}

export function latest(conn: Conn, library: string, count: number): { list: Item[] | null; reply: Reply } {
  const q = `parentId=${library}&limit=${count}&${LIST}`
  const reply = either(conn, `/Items/Latest?userId=${conn.user}&${q}`, `/Users/${conn.user}/Items/Latest?${q}`)
  return { list: listOf(reply), reply }
}

export type Page = { items: Item[]; total: number; start: number }

// A library's titles, a page at a time. `sort` is 'name' or 'new'; a music
// library lists albums, or its artists when `artists` is set.
export function browse(conn: Conn, lib: Library, sort: string, start: number, size: number, artists = false): { page: Page | null; reply: Reply } {
  const order = sort === 'new' ? 'sortBy=DateCreated,SortName&sortOrder=Descending' : 'sortBy=SortName&sortOrder=Ascending'
  const types: Record<string, string> = { movies: 'Movie', tvshows: 'Series', music: 'MusicAlbum', musicvideos: 'MusicVideo', boxsets: 'BoxSet' }
  const paging = `startIndex=${start}&limit=${size}&enableTotalRecordCount=true&${order}&${LIST}`
  const path = artists
    ? `/Artists/AlbumArtists?userId=${conn.user}&parentId=${lib.id}&${paging}`
    : types[lib.kind]
      ? `/Items?userId=${conn.user}&parentId=${lib.id}&recursive=true&includeItemTypes=${types[lib.kind]}&${paging}`
      : `/Items?userId=${conn.user}&parentId=${lib.id}&${paging}`
  const reply = call(conn, path)
  const items = listOf(reply)
  if (!items) return { page: null, reply }
  return { page: { items, total: Number(reply.data?.TotalRecordCount ?? items.length), start }, reply }
}

export type Person = { name: string; role: string; kind: string }
export type Details = Item & {
  overview: string
  tagline: string
  genres: string[]
  people: Person[]
  rating: string
  score: number
  size: string
  backdrop?: Pic
}

export function details(conn: Conn, id: string): { item: Details | null; reply: Reply } {
  const reply = call(conn, `/Items?userId=${conn.user}&ids=${id}&fields=Overview,Genres,People,Taglines,Width,Height,ChildCount,PrimaryImageAspectRatio&enableImageTypes=Primary,Backdrop,Thumb&imageTypeLimit=1&enableUserData=true`)
  const d = reply.status === 200 ? (reply.data?.Items || [])[0] : null
  if (!d) return { item: null, reply }
  const base = slim(d)
  const people: Person[] = (d.People || [])
    .filter((p: any) => p && (p.Type === 'Actor' || p.Type === 'Director' || p.Type === 'GuestStar'))
    .slice(0, 12)
    .map((p: any) => ({ name: String(p.Name), role: String(p.Role || ''), kind: String(p.Type) }))
  const h = Number(d.Height || 0)
  const size = h >= 2000 ? '4K' : h >= 1000 ? '1080p' : h >= 700 ? '720p' : h >= 400 ? 'SD' : ''
  const item: Details = {
    ...base,
    overview: String(d.Overview || '').slice(0, 900),
    tagline: String((d.Taglines || [])[0] || ''),
    genres: (d.Genres || []).slice(0, 4).map(String),
    people,
    rating: String(d.OfficialRating || ''),
    score: Number(d.CommunityRating || 0),
    size,
  }
  item.backdrop = pic(d.Id, 'Backdrop', (d.BackdropImageTags || [])[0]) || pic(d.ParentBackdropItemId, 'Backdrop', (d.ParentBackdropImageTags || [])[0])
  return { item, reply }
}

// What is inside an item: a show's seasons, a season's episodes, an album's
// tracks, an artist's albums, a collection's titles.
export function inside(conn: Conn, item: Item): { list: Item[] | null; reply: Reply } | null {
  const u = conn.user
  let path = ''
  if (item.type === 'Series') path = `/Shows/${item.id}/Seasons?userId=${u}&${LIST}`
  else if (item.type === 'Season') path = `/Shows/${item.seriesId || item.id}/Episodes?userId=${u}&seasonId=${item.id}&limit=80&${LIST}`
  else if (item.type === 'MusicAlbum') path = `/Items?userId=${u}&parentId=${item.id}&sortBy=ParentIndexNumber,IndexNumber,SortName&limit=80&${LIST}`
  else if (item.type === 'MusicArtist') path = `/Items?userId=${u}&albumArtistIds=${item.id}&includeItemTypes=MusicAlbum&recursive=true&sortBy=ProductionYear,SortName&sortOrder=Descending&limit=24&${LIST}`
  else if (item.type === 'BoxSet' || item.type === 'Folder' || item.type === 'CollectionFolder') path = `/Items?userId=${u}&parentId=${item.id}&sortBy=SortName&limit=48&${LIST}`
  if (!path) return null
  const reply = call(conn, path)
  return { list: listOf(reply), reply }
}

export function search(conn: Conn, text: string): { list: Item[] | null; reply: Reply } {
  const reply = call(conn, `/Items?userId=${conn.user}&searchTerm=${encodeURIComponent(text)}&recursive=true&includeItemTypes=Movie,Series,MusicAlbum,MusicArtist,Episode,Video,BoxSet&limit=6&${LIST}`)
  return { list: listOf(reply), reply }
}

// ------------------------------------------------------------------ players

export type Player = {
  id: string
  device: string
  client: string
  user: string
  item: Item | null
  pos: number
  paused: boolean
  muted: boolean
  volume: number
  canSeek: boolean
  control: boolean
  volumeKeys: boolean
  at: number
}

// The sessions this user may control, playing or not, but for the frame's own.
export function players(conn: Conn, now: number): { list: Player[] | null; reply: Reply } {
  const reply = call(conn, `/Sessions?controllableByUserId=${conn.user}&activeWithinSeconds=960`)
  if (reply.status !== 200 || !Array.isArray(reply.data)) return { list: null, reply }
  const list: Player[] = []
  for (const s of reply.data) {
    if (!s || s.DeviceId === conn.device) continue
    const st = s.PlayState || {}
    const cmds = s.SupportedCommands || s.Capabilities?.SupportedCommands || []
    list.push({
      id: String(s.Id),
      device: String(s.DeviceName || s.Client || 'Player'),
      client: String(s.Client || ''),
      user: String(s.UserName || ''),
      item: s.NowPlayingItem ? slim(s.NowPlayingItem) : null,
      pos: Math.round(Number(st.PositionTicks || 0) / TICKS),
      paused: !!st.IsPaused,
      muted: !!st.IsMuted,
      volume: st.VolumeLevel === undefined || st.VolumeLevel === null ? -1 : Number(st.VolumeLevel),
      canSeek: !!st.CanSeek,
      control: s.SupportsMediaControl !== false && s.SupportsRemoteControl !== false,
      volumeKeys: cmds.indexOf('VolumeUp') >= 0 || cmds.indexOf('SetVolume') >= 0,
      at: now,
    })
    if (list.length >= 8) break
  }
  list.sort((a, b) => Number(!!b.item) - Number(!!a.item))
  return { list, reply }
}

// Playstate commands: PlayPause, Pause, Unpause, Stop, NextTrack, PreviousTrack, Seek.
export function command(conn: Conn, player: string, name: string, seconds?: number): Reply {
  const seek = name === 'Seek' ? `?seekPositionTicks=${Math.max(0, Math.round((seconds || 0) * TICKS))}` : ''
  return call(conn, `/Sessions/${player}/Playing/${name}${seek}`, { method: 'POST', wait: 8000 })
}

// General commands: VolumeUp, VolumeDown, ToggleMute, SetVolume.
export function general(conn: Conn, player: string, name: string, args?: Record<string, string>): Reply {
  return call(conn, `/Sessions/${player}/Command`, { method: 'POST', body: args ? { Name: name, Arguments: args } : { Name: name }, wait: 8000 })
}

export function playOn(conn: Conn, player: string, item: string, fromSeconds: number): Reply {
  const from = fromSeconds > 0 ? `&startPositionTicks=${Math.round(fromSeconds * TICKS)}` : ''
  return call(conn, `/Sessions/${player}/Playing?playCommand=PlayNow&itemIds=${item}${from}`, { method: 'POST', wait: 8000 })
}

// ------------------------------------------------------------------ pictures

// A picture at the size it is drawn, cut to fill it, as a JPEG: straight from
// the server, which needs no sign-in for pictures.
export function picture(base: string, p: Pic | undefined, w: number, h: number): string {
  if (!p || !base) return ''
  const W = Math.max(16, Math.round(w))
  const H = Math.max(16, Math.round(h))
  return `${base}/Items/${p.id}/Images/${p.kind}?fillWidth=${W}&fillHeight=${H}&quality=85&format=Jpg&tag=${p.tag}`
}

// ------------------------------------------------------------------ playing on the frame

export type Stream = {
  url: string
  direct: boolean
  source: string
  session: string
  from: number
  width: number
  height: number
}

// What the frame plays: H.264 in MP4 or Matroska, at most the size of its box,
// a modest bitrate a Raspberry Pi decodes in hardware. Anything else the
// server's own transcoder makes into a progressive MP4 of that size.
export function deviceProfile(w: number, h: number, bitrate: number) {
  return {
    Name: 'FrameOS',
    MaxStreamingBitrate: bitrate,
    MaxStaticBitrate: bitrate,
    DirectPlayProfiles: [{ Container: 'mp4,m4v,mov,mkv', Type: 'Video', VideoCodec: 'h264' }],
    TranscodingProfiles: [{ Container: 'mp4', Type: 'Video', VideoCodec: 'h264', AudioCodec: 'aac', Protocol: 'http', Context: 'Streaming', MaxAudioChannels: '2' }],
    CodecProfiles: [
      {
        Type: 'Video',
        Codec: 'h264',
        Conditions: [
          { Condition: 'LessThanEqual', Property: 'Width', Value: String(w), IsRequired: false },
          { Condition: 'LessThanEqual', Property: 'Height', Value: String(h), IsRequired: false },
          { Condition: 'LessThanEqual', Property: 'VideoBitDepth', Value: '8', IsRequired: false },
          { Condition: 'LessThanEqual', Property: 'VideoLevel', Value: '41', IsRequired: false },
        ],
      },
    ],
    SubtitleProfiles: [],
  }
}

// The box a video is asked for: the panel, even sides, 1920x1080 at most (the
// Pi's decoder), and a bitrate by its size.
export function videoBox(w: number, h: number) {
  let W = Math.round(w)
  let H = Math.round(h)
  const k = Math.min(1, 1920 / Math.max(W, H), 1080 / Math.min(W, H))
  W = Math.max(64, 2 * Math.round((W * k) / 2))
  H = Math.max(64, 2 * Math.round((H * k) / 2))
  const px = W * H
  const bitrate = px <= 520000 ? 1500000 : px <= 1000000 ? 3000000 : 6000000
  return { w: W, h: H, bitrate }
}

export function stream(conn: Conn, id: string, box: { w: number; h: number; bitrate: number }, from: number): { stream: Stream | null; reply: Reply } {
  const body = {
    UserId: conn.user,
    DeviceProfile: deviceProfile(box.w, box.h, box.bitrate),
    MaxStreamingBitrate: box.bitrate,
    StartTimeTicks: Math.round(Math.max(0, from) * TICKS),
    EnableDirectPlay: true,
    EnableDirectStream: false,
    EnableTranscoding: true,
    AutoOpenLiveStream: true,
  }
  const reply = call(conn, `/Items/${id}/PlaybackInfo?userId=${conn.user}`, { method: 'POST', body, wait: 20000 })
  const d = reply.data
  const src = d && (d.MediaSources || [])[0]
  if (!src || d.ErrorCode) return { stream: null, reply: d?.ErrorCode ? { ...reply, error: String(d.ErrorCode) } : reply }
  const video = (src.MediaStreams || []).find((m: any) => m.Type === 'Video') || {}
  const session = String(d.PlaySessionId || '')
  if (src.SupportsDirectPlay) {
    const kinds = String(src.Container || 'mkv').split(',')
    const container = kinds.indexOf('mp4') >= 0 ? 'mp4' : kinds.indexOf('matroska') >= 0 || kinds.indexOf('mkv') >= 0 ? 'mkv' : kinds[0]
    return {
      stream: { url: `${conn.base}/Videos/${id}/stream.${container}?static=true&mediaSourceId=${src.Id}&playSessionId=${session}&deviceId=${conn.device}`, direct: true, source: String(src.Id), session, from: 0, width: Number(video.Width || 0), height: Number(video.Height || 0) },
      reply,
    }
  }
  if (!src.TranscodingUrl) return { stream: null, reply: { ...reply, error: 'no stream' } }
  // The server writes the token into the address; the frame sends it as a header.
  const path = String(src.TranscodingUrl).replace(/([?&])(api_key|ApiKey)=[^&]*&?/gi, '$1').replace(/[?&]$/, '')
  return { stream: { url: conn.base + path, direct: false, source: String(src.Id), session, from: Math.max(0, from), width: box.w, height: box.h }, reply }
}

// A transcode starts where it was asked to, and the server keeps one per play
// session: an address with another StartTimeTicks and the same session gets
// the old one from its start (checked on Jellyfin 12.4). So a seek stops the
// old transcode and asks PlaybackInfo again from the new place, as Jellyfin's
// web app does.
export function stopEncoding(conn: Conn, s: Stream): Reply {
  return call(conn, `/Videos/ActiveEncodings?deviceId=${encodeURIComponent(conn.device)}&playSessionId=${encodeURIComponent(s.session)}`, { method: 'DELETE', wait: 8000 })
}

export type Report = { id: string; stream: Stream; position: number; paused: boolean }

function reportBody(r: Report) {
  return {
    ItemId: r.id,
    MediaSourceId: r.stream.source,
    PlaySessionId: r.stream.session,
    PositionTicks: Math.round(Math.max(0, r.position) * TICKS),
    IsPaused: r.paused,
    IsMuted: true,
    CanSeek: true,
    PlayMethod: r.stream.direct ? 'DirectPlay' : 'Transcode',
  }
}

export function reportStart(conn: Conn, r: Report) {
  return call(conn, '/Sessions/Playing', { method: 'POST', body: reportBody(r), wait: 8000 })
}
export function reportProgress(conn: Conn, r: Report) {
  return call(conn, '/Sessions/Playing/Progress', { method: 'POST', body: { ...reportBody(r), EventName: 'timeupdate' }, wait: 8000 })
}
export function reportStopped(conn: Conn, r: Report) {
  const b = reportBody(r)
  return call(conn, '/Sessions/Playing/Stopped', { method: 'POST', body: { ItemId: b.ItemId, MediaSourceId: b.MediaSourceId, PlaySessionId: b.PlaySessionId, PositionTicks: b.PositionTicks }, wait: 8000 })
}

// The next episode after one, for "Play next".
export function episodeAfter(conn: Conn, ep: Item): Item | null {
  if (!ep.seriesId) return null
  const r = call(conn, `/Shows/${ep.seriesId}/Episodes?userId=${conn.user}&adjacentTo=${ep.id}&${LIST}`)
  const list = listOf(r) || []
  const at = list.findIndex((x) => x.id === ep.id)
  return at >= 0 && at + 1 < list.length ? list[at + 1] : null
}
