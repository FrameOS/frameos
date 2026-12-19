// Watching a movie or an episode on the frame itself. Plex Media Server
// makes the stream: the frame tells its decision engine what it plays and
// how big the picture is, and gets either the file as it is ("direct play")
// or the server's own transcode of it, one progressive Matroska file over
// http. The frame plays it with frameos.video (ffmpeg, on a Raspberry Pi
// with a screen), without sound.
//
// Checked against Plex Media Server 1.43.6 in its official Docker image:
//  - The decision (`/video/:/transcode/universal/decision`) needs a client
//    profile. The frame names Plex's "Generic" one and adds two lines to it
//    (developer.plex.tv, "Profile Augmentations"): an http target of H.264
//    and AAC in Matroska, and the files it plays as they are. Generic then
//    holds a file to the size asked for ("video.width limitation applies:
//    1280 > 800") and the bitrate ("Not enough bandwidth for direct play").
//  - `start.mkv` with protocol=http is one file, read from its start; an
//    mp4 over http fails on the server ("muxer does not support non
//    seekable output"), so never start.mp4.
//  - A transcode starts where `offset` (seconds) says, its own clock at 0.
//    A second session for the same title from the same frame is refused
//    without a decision of its own ("session lacking decision"), so every
//    start, a seek included, asks for a decision first.
//  - `/:/timeline` every 10 s puts the frame in the server's own list of
//    what plays, and "stopped" keeps the place for Continue watching.
//
// The sign-in travels in the request's headers, never in the address: the
// runtime hands `headers` to ffmpeg.
import { SLIM, ask, itemOf, plexHeaders, pms, query } from './plex'
import type { Item, Reply, Server } from './plex'

const PROFILE = [
  'add-transcode-target(type=videoProfile&context=streaming&protocol=http&container=mkv&videoCodec=h264&audioCodec=aac&subtitleCodec=srt&replace=true)',
  'add-direct-play-profile(type=videoProfile&container=mp4,mkv,mov&videoCodec=h264&audioCodec=aac,mp3,ac3,eac3,opus,flac,vorbis&subtitleCodec=*)',
].join('+')

// The picture asked for: the room it is shown in, in even pixels, never
// past 1080p either way (a Raspberry Pi decodes H.264 up to that in its
// hardware), and a bitrate for that many pixels. Plex's relay carries
// little, so a stream through it is asked for less.
export type Size = { w: number; h: number; kbps: number }
export function sizeFor(width: number, height: number, relay: boolean): Size {
  const long = Math.max(width, height)
  const short = Math.min(width, height)
  const shrink = Math.min(1, 1920 / long, 1080 / short)
  const even = (n: number) => Math.max(2, Math.round((n * shrink) / 2) * 2)
  const w = even(width)
  const h = even(height)
  const kbps = Math.min(6000, Math.max(800, Math.round((w * h) / 250)))
  return { w, h, kbps: relay ? Math.min(kbps, 1000) : kbps }
}

// One playback, as the server knows it: its session, where the stream is,
// and where in the title it starts (ms; 0 for a file, which the frame seeks
// itself).
export type Stream = { url: string; session: string; direct: boolean; from: number; headers: Record<string, string> }

export function newSession() {
  let id = 'fos-'
  for (let i = 0; i < 16; i++) id += 'abcdefghijklmnopqrstuvwxyz0123456789'[Math.floor(Math.random() * 36)]
  return id
}

function headersFor(client: string, server: Server, session: string) {
  return { ...plexHeaders(client, server.token), 'X-Plex-Client-Profile-Name': 'Generic', 'X-Plex-Session-Identifier': session }
}

// Whether the frame reaches the server on its home network: the decision
// and Plex's rules for remote playback differ.
export function onHomeNetwork(server: Server) {
  const used = server.connections.find((c) => c.uri === server.uri)
  return !!(used && used.local)
}
const throughRelay = (server: Server) => !!(server.connections.find((c) => c.uri === server.uri) || { relay: false }).relay

export type Asked = { stream?: Stream; reply: Reply; refused?: string }

// The stream for a title from `from` ms on, sized for a `width` x `height`
// room (panel pixels).
export function streamOf(client: string, server: Server, key: string, width: number, height: number, from: number, session: string): Asked {
  const size = sizeFor(width, height, throughRelay(server))
  const params = query({
    path: `/library/metadata/${key}`,
    mediaIndex: 0,
    partIndex: 0,
    protocol: 'http',
    directPlay: 1,
    directStream: 1,
    directStreamAudio: 1,
    videoResolution: `${size.w}x${size.h}`,
    maxVideoBitrate: size.kbps,
    session,
    transcodeSessionId: session,
    location: onHomeNetwork(server) ? 'lan' : 'wan',
    subtitles: 'none',
    offset: Math.max(0, Math.round(from / 1000)),
    'X-Plex-Client-Profile-Extra': PROFILE,
  })
  const headers = headersFor(client, server, session)
  const reply = ask(`${server.uri}/video/:/transcode/universal/decision?${params}`, { headers, timeoutMs: 20000 })
  if (reply.status !== 200) return { reply }
  const box = (reply.data && reply.data.MediaContainer) || {}
  const code = Number(box.generalDecisionCode) || 0
  const media = ((box.Metadata || [])[0] || {}).Media || []
  const part = ((media[0] || {}).Part || [])[0]
  if (code >= 2000 || !part) return { reply, refused: String(box.generalDecisionText || box.transcodeDecisionText || 'No stream the frame plays.') }
  const play: Record<string, string> = { ...headers }
  delete play.Accept
  if (part.decision === 'directplay' && part.key) {
    return { reply, stream: { url: `${server.uri}${part.key}`, session, direct: true, from: 0, headers: play } }
  }
  return { reply, stream: { url: `${server.uri}/video/:/transcode/universal/start.mkv?${params}`, session, direct: false, from: Math.max(0, Math.round(from / 1000)) * 1000, headers: play } }
}

// The server's transcoder let go (a file needs nothing).
export function endStream(client: string, server: Server, stream: Stream) {
  if (stream.direct) return { status: 200 } as Reply
  return ask(`${server.uri}/video/:/transcode/universal/stop?${query({ session: stream.session })}`, { headers: headersFor(client, server, stream.session), timeoutMs: 6000 })
}

// Where the frame is in the title, for the server's list of what plays and
// for Continue watching: "playing", "paused", or "stopped" at the end.
export function tell(client: string, server: Server, session: string, key: string, state: string, at: number, duration: number) {
  const params = query({ ratingKey: key, key: `/library/metadata/${key}`, state, time: Math.max(0, Math.round(at)), duration: Math.max(0, Math.round(duration)) })
  return ask(`${server.uri}/:/timeline?${params}`, { method: 'POST', headers: headersFor(client, server, session), timeoutMs: 6000 })
}

// Watched, as Plex's own players mark it near the end.
export function markWatched(client: string, server: Server, key: string) {
  return ask(`${server.uri}/:/scrobble?${query({ identifier: 'com.plexapp.plugins.library', key })}`, { method: 'PUT', headers: plexHeaders(client, server.token), timeoutMs: 6000 })
}
export const WATCHED_AT = 0.9

// A show's episodes in order, for the one to watch next.
export function episodesOf(client: string, server: Server, showKey: string): { episodes?: Item[]; reply: Reply } {
  const reply = pms(client, server, `/library/metadata/${encodeURIComponent(showKey)}/allLeaves?${SLIM}`, { start: 0, size: 400 })
  if (reply.status !== 200) return { reply }
  const box = (reply.data && reply.data.MediaContainer) || {}
  return { episodes: (Array.isArray(box.Metadata) ? box.Metadata : []).map(itemOf), reply }
}
// The episode someone would watch next: one started, else the first not seen.
export const upNext = (episodes: Item[]) => episodes.find((e) => e.offset > 0 && !e.watched) || episodes.find((e) => !e.watched) || null
// The one after an episode.
export function following(episodes: Item[], key: string) {
  const at = episodes.findIndex((e) => e.key === key)
  return at >= 0 && at + 1 < episodes.length ? episodes[at + 1] : null
}

// Why there is no stream, in plain words.
export function refusal(asked: Asked, home: boolean) {
  const status = asked.reply.status
  if (status === 401) return 'The server did not take the frame\u2019s sign-in for playing. Sign the frame in again under Do once in the scene\u2019s settings.'
  if (status === 403) return 'This Plex account may not play videos from this server. Its owner can change that in Plex, under Manage Library Access.'
  if (!home && (asked.refused || (status >= 400 && status < 500))) {
    return 'Plex would not stream this to the frame away from the server\u2019s home network. Since 2025 that needs Plex Pass on the server owner\u2019s account, or Plex Pass or a Remote Watch Pass on yours. On the home network it plays without one.'
  }
  if (asked.refused) return `Plex could not make a stream the frame plays: ${asked.refused}`
  if (!status) return `No answer from the server: ${asked.reply.error}`
  return `The server answered HTTP ${status} when asked for a stream.`
}
