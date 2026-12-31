## The runtime's side of a video another program plays (docs/video.md "The
## browser"): the page of the preview and the playground, whose own `<video>`
## decodes it. The runtime keeps the videos (`RemoteVideo`, js_video.nim
## starts them) and says what the page plays (`remoteVideoPlays`); the page
## says how each goes (`remoteVideoHeard`) and hands over the frames, drawn at
## the size of the box they are shown in (`remoteVideoFrame`).
##
## A still (`frameos.videoFrame`, `videoInfo`) is a video of one frame: the
## page opens it, goes to `start`, hands over that frame and lets go.

import std/[json, math]
import pixie
import frameos/types
import frameos/scene_rhythm
import frameos/utils/canvas_log

type
  RemoteFit* = enum
    rfFill = "fill"
    rfContain = "contain"
    rfCover = "cover"

  RemoteVideo* = ref object
    id*: int
    source*: string ## a URL, or the path of a file of the runtime's
    still*: bool
    scene*: FrameScene ## drawn again when a frame of it comes
    # What the app asks.
    width*, height*: int ## the box it is drawn in; 0 before its first layout
    fit*: RemoteFit
    fps*: float
    paused*, loop*, muted*: bool
    gain*: float ## 0 to 1, the frame's volume in it
    start*: float
    seeks: int ## seeks so far: the page goes to `seekTo` when it moves
    seekTo: float
    lastTake: float ## when it was last drawn (seconds)
    # What the page says.
    state*: string ## "loading", "playing", "ended", "error"
    error*: string
    time*: float
    duration*: float ## 0: not known, or live
    known*: bool ## the page read what the source is
    srcWidth*, srcHeight*: int
    image*: Image ## its last frame; nil before the first
    placeholder*: Image ## what an `<img>` draws until then
    frames*: int ## frames that came

const
  AwaySeconds = 5.0
    ## Not drawn for this long (its scene was switched away from): the page
    ## pauses it. A video on show is drawn once a second at least.
  MaxRemoteEdge* = 4096

var
  remoteVideoPlayed: bool ## a page plays files and URLs
  videos: seq[RemoteVideo]
  lastId: int

proc remoteVideoStart*(plays: bool) =
  ## Whether the page plays video.
  remoteVideoPlayed = plays
  if not plays:
    videos.setLen(0)

proc remoteVideoOn*(): bool = remoteVideoPlayed

proc newRemoteVideo*(source: string, scene: FrameScene, start = 0.0, still = false): RemoteVideo =
  inc lastId
  result = RemoteVideo(id: lastId, source: source, scene: scene, start: max(start, 0), still: still,
    state: "loading", fps: 30, gain: 1, fit: rfContain, time: max(start, 0))
  result.placeholder = newImage(16, 9)
  result.placeholder.fill(rgbx(0, 0, 0, 255))
  videos.add result

proc close*(video: RemoteVideo) =
  ## The page lets go of it at the next look.
  if video.isNil:
    return
  let at = videos.find(video)
  if at >= 0:
    videos.delete(at)
  if not video.image.isNil:
    unregisterCanvas(video.image)

proc shownImage*(video: RemoteVideo): Image =
  if video.image.isNil: video.placeholder else: video.image

proc seek*(video: RemoteVideo, at: float) =
  inc video.seeks
  video.seekTo = max(at, 0)
  video.time = video.seekTo
  if video.state == "ended":
    video.state = "playing"

proc take*(video: RemoteVideo, width, height: int, fit: RemoteFit, now: float) =
  ## It is drawn at `width` x `height` now: its next frames come at that size.
  video.width = clamp(width, 1, MaxRemoteEdge)
  video.height = clamp(height, 1, MaxRemoteEdge)
  video.fit = fit
  video.lastTake = now

proc shownState*(video: RemoteVideo): string =
  ## The state as `frameos.video` says it.
  if video.state in ["error", "ended"]: video.state
  elif video.image.isNil: "loading"
  elif video.paused: "paused"
  else: video.state

proc remoteVideoPlays*(now: float): JsonNode =
  ## What the page plays, each as plain values. One with no size yet is not
  ## drawn: the page opens it and hands over no frame.
  result = newJArray()
  for video in videos:
    result.add %*{"id": video.id, "src": video.source, "still": video.still, "width": video.width,
      "height": video.height, "fit": $video.fit, "fps": video.fps, "loop": video.loop,
      "paused": video.paused or (not video.still and video.lastTake > 0 and now - video.lastTake > AwaySeconds),
      "muted": video.muted, "gain": round(video.gain * 10000) / 10000, "start": video.start,
      "seeks": video.seeks, "seekTo": video.seekTo}

proc videoOf(id: int): RemoteVideo =
  for video in videos:
    if video.id == id:
      return video

proc numberOf(node: JsonNode): float =
  if not node.isNil and node.kind in {JInt, JFloat}: node.getFloat() else: 0.0

proc remoteVideoHeard*(report: JsonNode): bool =
  ## How each goes: `[{id, state, time, duration, width, height, error}]`,
  ## `duration` null for a live source, `width` 0 until it is open. True when
  ## a scene has something new to say (a video opened, ended or failed).
  if report.isNil or report.kind != JArray:
    return
  for item in report:
    if item.kind != JObject:
      continue
    let video = videoOf(item{"id"}.getInt(0))
    if video.isNil:
      continue
    let state = item{"state"}.getStr()
    # A report from before a seek does not undo it.
    if item{"seeks"}.getInt(0) == video.seeks:
      if state in ["loading", "playing", "ended", "error"] and state != video.state:
        video.state = state
        rhythmMarkDue(video.scene)
        result = true
      video.time = max(numberOf(item{"time"}), 0)
    video.error = item{"error"}.getStr()
    if item{"width"}.getInt(0) > 0 or state == "ended":
      if not video.known:
        video.known = true
        rhythmMarkDue(video.scene)
        result = true
      video.srcWidth = item{"width"}.getInt(0)
      video.srcHeight = item{"height"}.getInt(0)
      let duration = numberOf(item{"duration"})
      video.duration = if classify(duration) in {fcNan, fcInf}: 0.0 else: max(duration, 0)

proc remoteVideoFrame*(id, width, height: int, pixels: pointer, time: float): bool =
  ## A frame, `width` x `height` opaque RGBA. True when it is shown: the
  ## scene it is in is due.
  let video = videoOf(id)
  if video.isNil or pixels.isNil or width <= 0 or height <= 0 or width > MaxRemoteEdge or height > MaxRemoteEdge:
    return false
  if video.image.isNil or video.image.width != width or video.image.height != height:
    if not video.image.isNil:
      unregisterCanvas(video.image)
    video.image = newImage(width, height)
  copyMem(addr video.image.data[0], pixels, width * height * 4)
  # The frame's box alone is painted again (utils/svg_frames.nim).
  registerCanvas(video.image).drew(rect(0, 0, width.float32, height.float32))
  inc video.frames
  video.time = max(time, 0)
  rhythmMarkDue(video.scene)
  true
