## What a video's ffmpeg and ffprobe are told (docs/video.md). Pure: no
## process, no thread, no file. The player (video/player.nim), the stills
## and the tests build the same command lines from here.
##
## Every frame comes out of ffmpeg at the size it is drawn at (a contained
## picture at its own, without the bars), in the canvas's own pixel format, at
## a constant rate: the scaling and the colour conversion are ffmpeg's work on
## the other cores, and the render thread's share of a frame is one copy
## (docs/video.md "How it plays").

import std/[json, math, strutils]
import frameos/video/live_lag
import frameos/video/turn

export turn.turnedSize

type
  VideoFit* = enum
    vfCover   ## the box filled, the overflow cropped (object-cover)
    vfContain ## the whole picture, black bars where it does not fill the box
    vfFill    ## stretched to the box (object-fill)

  VideoPixels* = enum
    vpRgba   ## pixie's RGBX (alpha 255): r, g, b, a bytes
    vpRgb565 ## pixie's 565: (r5 shl 11) or (g6 shl 5) or b5, little endian
    vpGray   ## pixie's gray8: one byte of luma

  VideoSource* = object
    ## Where the frames come from, as ffmpeg opens it.
    input*: string      ## a file's absolute path, or the URL (pinned, spawn_guard.nim)
    scheme*: string     ## "" for a file, else the URL's scheme in lower case
    hostHeader*: string ## the name an http(s) URL was written with when `input` carries the pinned address
    headers*: seq[(string, string)] ## http(s) request headers (an API key)
    denyActive*: bool   ## the private-network deny held the URL: no playlists (docs/video.md "Network")
    reach*: seq[string] ## while it did, the address the URL was checked against (spawn_guard.nim `reach`):
                        ## the child that reads it is held to that and to what a scene may reach

  ProbeResult* = object
    ok*: bool
    error*: string
    duration*: float     ## seconds; -1 when unknown (a live stream)
    width*, height*: int ## as it is shown: a phone's turned video turned
    fps*: float          ## 0 when unknown
    codec*: string
    rotation*: int       ## degrees clockwise the picture is turned to be shown (0, 90, 180, 270), as
                         ## ffmpeg's autorotate turns it
    audio*: bool         ## it has a sound stream (docs/audio.md "One read": its launch carries it)
    title*, artist*: string ## its tags, where the file says them (docs/audio.md "What a sound says of itself")

  DecodeCaps* = object
    ## What this machine's ffmpeg can decode in hardware (docs/video.md
    ## "Hardware"): read once (`decodeCaps` in player.nim).
    v4l2Decoders*: seq[string] ## ffmpeg's V4L2 mem2mem decoders ("h264_v4l2m2m"), with a decoder device there
    vaapi*: bool               ## a VA-API render node, a VA driver and ffmpeg's vaapi hwaccel
    v4l2Device*: string        ## a VideoCore's decoder ("bcm2835-codec-decode"), its /dev/video path
    ispDevice*: string         ## ... and its ISP ("bcm2835-codec-isp"): the ISP path (video/isp.nim)

  VideoDecode* = object
    ## How one ffmpeg decodes.
    decoder*: string ## a hardware decoder for `-c:v` ("h264_v4l2m2m"); "" for ffmpeg's own
    hwaccel*: string ## "vaapi"; ""
    fast*: bool      ## the decoder is behind: no loop filter, the scaler's fast bilinear
    isp*: bool       ## the VideoCore's decoder and ISP driven by the player, ffmpeg only demuxing
    zeroCopy*: bool  ## the VideoCore's decoder's frames straight onto a display plane, ffmpeg only demuxing
    ispPlane*: bool  ## a turned picture: the ISP's, turned as it is copied, onto a display plane

const
  DefaultMaxFps* = 30.0
  MaxMaxFps* = 60.0
  MinMaxFps* = 0.5
  MaxFrameEdge* = 4096
  V4l2OutputBuffers* = 6
  V4l2CaptureBuffers* = 10
    ## A V4L2 decoder's buffers, the coded (output) and the decoded (capture)
    ## ones; ffmpeg's own counts are 16 and 20. A VideoCore's are CMA, 1.5 and
    ## 3 MB each at 1080p, which every player and the display share. On a Pi
    ## Zero W (2026-11-24) ffmpeg's counts took 85 MB a 1080p video, so the
    ## fourth of four failed (and one hung); these take 43, four fit, and the
    ## VideoCore decodes as fast (44 frames a second). Fewer capture buffers
    ## than 8 had ffmpeg warn that all of them were in use.
  NetworkTimeoutMicros = 15_000_000
  MaxStillWaitSeconds* = 120
    ## The longest an app may have a still waited for (`videoFrame`'s
    ## `timeout`): the render thread is what waits, and the service's watchdog
    ## restarts the frame after 900 s without a heartbeat. Two minutes is a
    ## slow camera's handshake many times over.
  PlaylistFreeFormats = "mov,matroska,webm,avi,flv,mpegts,mpjpeg,mjpeg,rtsp,rtp,sdp,ogg,h264,hevc,m4v," &
    "mpegvideo,mpeg,asf,mxf,dv,ivf,gif"
    ## The demuxers a file, and a URL while the private-network deny holds
    ## it, may use: none that reads a list of further sources (hls, dash,
    ## concat), which ffmpeg would open without the guard seeing them (a
    ## playlist in the assets naming another file, a LAN address).

const
  SoundFormats* = PlaylistFreeFormats & ",mp3,flac,wav,aac,aiff,caf,w64,au,wv,ape,amr,dsf,mpc"
    ## ... and for a sound alone (`frameos.audio`, docs/audio.md), the
    ## containers of sound that read no further sources either.
  SoundRate* = 48000
    ## What every sound becomes for the frame's mixer: 48 kHz, 16-bit,
    ## stereo (audio/fos_audio_linux.c).

proc bytesPerPixel*(pixels: VideoPixels): int =
  case pixels
  of vpRgba: 4
  of vpRgb565: 2
  of vpGray: 1

proc pixFmt*(pixels: VideoPixels): string =
  case pixels
  of vpRgba: "rgba"
  of vpRgb565: "rgb565le"
  of vpGray: "gray"

proc frameBytes*(width, height: int, pixels: VideoPixels): int =
  max(width, 0) * max(height, 0) * pixels.bytesPerPixel

proc parseFit*(text: string, default = vfContain): VideoFit =
  case text.strip().toLowerAscii()
  of "cover", "slice", "xmidymid slice": vfCover
  of "contain", "meet", "xmidymid meet": vfContain
  of "fill", "stretch", "none": vfFill
  else: default

proc parseRate*(text: string): float =
  ## "30000/1001", "25/1" or "29.97" as frames a second; 0 when unknown.
  let t = text.strip()
  if t.len == 0 or t == "N/A":
    return 0
  let slash = t.find('/')
  try:
    if slash < 0:
      result = parseFloat(t)
    else:
      let
        num = parseFloat(t[0 ..< slash])
        den = parseFloat(t[slash + 1 .. ^1])
      result = if den > 0: num / den else: 0
  except ValueError:
    return 0
  if result.classify in {fcNan, fcInf, fcNegInf} or result <= 0 or result > 1000:
    result = 0

proc outputFps*(probed, maxFps: float): float =
  ## The constant rate frames come out at: the source's, at most the app's
  ## maximum (30 by default). A source that does not say (a camera) gets the
  ## maximum, which ffmpeg's fps filter holds it to by repeating frames.
  let cap = if maxFps > 0: clamp(maxFps, MinMaxFps, MaxMaxFps) else: DefaultMaxFps
  if probed > 0: min(probed, cap) else: cap

proc safeHeader(text: string): bool =
  ## A header name or value that cannot start another header or request line.
  for c in text:
    if c in {'\r', '\n', '\0'}:
      return false
  true

proc headerBlock*(source: VideoSource): string =
  ## ffmpeg's `-headers`: CRLF-ended "Name: value" lines, the Host first when
  ## the URL carries a pinned address.
  if source.hostHeader.len > 0 and safeHeader(source.hostHeader):
    result.add "Host: " & source.hostHeader & "\r\n"
  for (name, value) in source.headers:
    let n = name.strip()
    if n.len == 0 or not safeHeader(n) or not safeHeader(value) or n.contains(':') or
        cmpIgnoreCase(n, "host") == 0:
      continue
    result.add n & ": " & value & "\r\n"

proc protocolWhitelist*(scheme: string): string =
  ## What ffmpeg may open for a source of this scheme, and nothing else: the
  ## guard checked one URL, but a demuxer follows redirects and playlists into
  ## any protocol they name, `file:` included.
  case scheme
  of "": "file"
  of "rtsp": "rtsp,rtp,udp,tcp"
  of "rtsps": "rtsps,rtsp,rtp,udp,tcp,tls"
  of "https": "https,http,tcp,tls,crypto"
  else: "http,tcp,crypto"

proc isLiveScheme*(scheme: string): bool =
  scheme in ["rtsp", "rtsps"]

proc stillWaitMs*(seconds: float): int =
  ## `videoFrame`'s `timeout` in milliseconds, a second to two minutes; 0,
  ## which stands for the wait of a call that states none, for anything else.
  if seconds.classify in {fcNan, fcInf, fcNegInf} or seconds <= 0: 0
  else: int(clamp(seconds, 1.0, MaxStillWaitSeconds.float) * 1000)

proc inputArgs*(source: VideoSource, waitMs = 0, formats = PlaylistFreeFormats): seq[string] =
  ## The options before `-i`: what may be opened, the headers, the timeouts
  ## (`waitMs` of silence when the caller states a wait, else 15 s).
  let silence = if waitMs > 0: waitMs * 1000 else: NetworkTimeoutMicros
  result = @["-protocol_whitelist", protocolWhitelist(source.scheme)]
  case source.scheme
  of "http", "https":
    let headers = source.headerBlock()
    if headers.len > 0:
      result.add @["-headers", headers]
    result.add @["-rw_timeout", $silence,
      "-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5"]
  of "rtsp", "rtsps":
    result.add @["-rtsp_transport", "tcp", "-timeout", $silence]
  else:
    discard
  if source.denyActive or source.scheme.len == 0:
    result.add @["-format_whitelist", formats]

proc frameSize*(width, height: int, fit: VideoFit, srcWidth, srcHeight: int): (int, int) =
  ## The size of the frames ffmpeg makes for a `width` x `height` box: the
  ## picture's own when it is contained and its size is known (`srcWidth` x
  ## `srcHeight`, as it is shown: a phone's turned video turned), the box
  ## itself otherwise (cover crops to it, fill stretches to it). The player
  ## puts a contained picture in the middle of a black box once (take), so
  ## the bars are never scaled, padded, piped or copied a frame.
  let
    w = clamp(width, 1, MaxFrameEdge)
    h = clamp(height, 1, MaxFrameEdge)
  if fit != vfContain or srcWidth <= 0 or srcHeight <= 0:
    return (w, h)
  if srcWidth * h >= srcHeight * w:
    # As wide as the box or wider: its width, bars above and below.
    (w, clamp(int(round(w.float * srcHeight.float / srcWidth.float)), 1, h))
  else:
    (clamp(int(round(h.float * srcWidth.float / srcHeight.float)), 1, w), h)

proc scaleFlags*(fast: bool, srcWidth, srcHeight, width, height: int): string =
  ## The scaler: bilinear; a decoder that is behind (a Pi Zero from its first
  ## frame) the fast bilinear, and the nearest pixel when it makes a picture
  ## smaller, which reads only the source's rows it keeps: what costs a Pi
  ## Zero most is reading the VideoCore's frames, which the CPU sees uncached.
  ## There, its VideoCore decoding (2026-11-24), 1080p into 720x405 was 157
  ## ms of ffmpeg a frame with the fast bilinear and 98 with the nearest
  ## pixel; 720p 107 and 92. A picture made bigger keeps the fast bilinear:
  ## the nearest pixel would be blocks there, and saves little.
  if not fast: "bilinear"
  elif srcWidth > width and srcHeight > height: "neighbor"
  else: "fast_bilinear"

proc fitFilter*(width, height: int, fit: VideoFit, fast = false, srcWidth = 0, srcHeight = 0): string =
  ## Scaled to the frame's size (frameSize): a contained picture of a known
  ## size to its own, else exactly `width` x `height` whatever the fit
  ## (contain pads with black, a still's way; cover crops). `fast`: a
  ## decoder that is behind's scaler (scaleFlags).
  let
    w = clamp(width, 1, MaxFrameEdge)
    h = clamp(height, 1, MaxFrameEdge)
    flags = scaleFlags(fast, srcWidth, srcHeight, w, h)
  case fit
  of vfFill:
    "scale=" & $w & ":" & $h & ":flags=" & flags & ",setsar=1"
  of vfContain:
    if srcWidth > 0 and srcHeight > 0:
      let (fw, fh) = frameSize(w, h, fit, srcWidth, srcHeight)
      "scale=" & $fw & ":" & $fh & ":flags=" & scaleFlags(fast, srcWidth, srcHeight, fw, fh) & ",setsar=1"
    else:
      "scale=" & $w & ":" & $h & ":force_original_aspect_ratio=decrease:flags=" & flags & "," &
        "pad=" & $w & ":" & $h & ":(ow-iw)/2:(oh-ih)/2:color=black,setsar=1"
  of vfCover:
    "scale=" & $w & ":" & $h & ":force_original_aspect_ratio=increase:flags=" & flags & "," &
      "crop=" & $w & ":" & $h & ",setsar=1"

proc v4l2Decoder*(codec: string): string =
  ## ffmpeg's V4L2 mem2mem decoder for a codec as ffprobe names it.
  case codec
  of "h264", "hevc", "vp8", "vp9", "vc1", "h263", "mpeg4": codec & "_v4l2m2m"
  of "mpeg2video": "mpeg2_v4l2m2m"
  of "mpeg1video": "mpeg1_v4l2m2m"
  else: ""

proc pickDecode*(codec: string, caps: DecodeCaps, fast: bool, software: bool): VideoDecode =
  ## The decoder for a source of `codec`: the machine's V4L2 decoder for it
  ## (a Pi 0 to 4's VideoCore), else VA-API (Intel, AMD), else ffmpeg's own.
  ## `software`: the hardware failed for it before (player.nim falls back).
  result.fast = fast
  if software or codec.len == 0:
    return
  let v4l2 = v4l2Decoder(codec)
  if v4l2.len > 0 and v4l2 in caps.v4l2Decoders:
    result.decoder = v4l2
  elif caps.vaapi and codec in ["h264", "hevc", "vp8", "vp9", "av1", "mpeg2video", "vc1"]:
    result.hwaccel = "vaapi"

proc decodeName*(decode: VideoDecode): string =
  ## What a status says decodes it.
  if decode.zeroCopy: decode.decoder & "+plane"
  elif decode.ispPlane: decode.decoder & "+isp+plane"
  elif decode.isp: decode.decoder & "+isp"
  elif decode.decoder.len > 0: decode.decoder
  elif decode.hwaccel.len > 0: decode.hwaccel
  else: "software"

proc hardwareBusy*(said: string): bool =
  ## ffmpeg's stderr says a hardware decoder could not take this video now,
  ## not that it cannot decode it: it got no buffers ("output VIDIOC_REQBUFS
  ## failed: Cannot allocate memory": a VideoCore's are CMA, which every
  ## player and the display share), or no decoder of its own ("...: Invalid
  ## argument", the kernel saying "failed to create component
  ## ril.video_decode": a VideoCore busy with other videos, 2026-11-24).
  ## Another player, or this one later, may have the room. A machine without
  ## the device says "Could not find a valid device" instead.
  "Cannot allocate memory" in said or "Out of memory" in said or "VIDIOC_REQBUFS failed" in said

proc parseDecoderList*(text: string, suffix = "_v4l2m2m"): seq[string] =
  ## Names from `ffmpeg -decoders` that end in `suffix`.
  for line in text.splitLines():
    let parts = line.strip().splitWhitespace()
    if parts.len >= 2 and parts[0].len == 6 and parts[0][0] == 'V' and parts[1].endsWith(suffix):
      result.add parts[1]

proc parseHwaccels*(text: string): seq[string] =
  ## Names from `ffmpeg -hwaccels` (a heading, then one a line).
  for line in text.splitLines():
    let name = line.strip()
    if name.len > 0 and not name.endsWith(":") and ' ' notin name:
      result.add name

proc fpsText(fps: float): string =
  ## A rate ffmpeg reads exactly: 29.97 as 2997/100.
  let hundredths = max(1, int(round(fps * 100)))
  if hundredths mod 100 == 0: $(hundredths div 100) else: $hundredths & "/100"

proc planeFrameSize*(srcWidth, srcHeight: int): (int, int) =
  ## A plane's frames (video/planes.nim): the source's own size, the display
  ## scaling it, made even for 4:2:0 (an odd one loses its last row or column).
  (max(srcWidth - srcWidth mod 2, 2), max(srcHeight - srcHeight mod 2, 2))

proc decodeArgs*(source: VideoSource, width, height: int, fit: VideoFit, pixels: VideoPixels,
    startAt, fps: float, loopFile: bool, threads: int, decode = VideoDecode(),
    srcWidth = 0, srcHeight = 0, plane = false, fromPipe = false): seq[string] =
  ## ffmpeg playing `source` from `startAt` seconds as raw frames on stdout:
  ## for a `width` x `height` box (frameSize: a contained picture of a known
  ## `srcWidth` x `srcHeight` comes at its own size), `pixels`, `fps` a
  ## second. `loopFile`: a file plays again from its start for ever
  ## (`-stream_loop`, no gap); anything else is started again by the player.
  ## `decode`: a hardware decoder, and the shortcuts of a decoder that is
  ## behind (pickDecode). `plane`: for a display plane, YUV420 at the
  ## source's own size (planeFrameSize), no scaler, no colour conversion: the
  ## display does both as it shows it. `fromPipe`: the picture's packets
  ## come on stdin from the ffmpeg that read the source (relayDemuxArgs: one
  ## read, docs/audio.md), their times the source's, so the start is cut
  ## here (the fps filter's `start_time`) and the loop is that one's.
  result = @["-hide_banner", "-loglevel", "error", "-nostats"]
  if not fromPipe:
    result.add "-nostdin"
  if threads > 0 and decode.decoder.len == 0:
    result.add @["-threads", $threads]
  if fromPipe:
    result.add @["-protocol_whitelist", "pipe", "-copyts", "-f", "nut"]
  else:
    if isLiveScheme(source.scheme):
      result.add ProgressArgs # how far it got (live_lag.nim)
    result.add source.inputArgs()
  if decode.hwaccel.len > 0:
    # Frames come back to memory for the scaler: no -hwaccel_output_format.
    result.add @["-hwaccel", decode.hwaccel]
  if decode.decoder.len > 0:
    result.add @["-c:v", decode.decoder]
    if decode.decoder.endsWith("_v4l2m2m"):
      result.add @["-num_output_buffers", $V4l2OutputBuffers, "-num_capture_buffers", $V4l2CaptureBuffers]
  if decode.fast:
    # No deblocking filter (a tenth of a Pi Zero's 720p frame, 2026-11-24):
    # what it smooths is hardly seen on a frame's panel.
    result.add @["-skip_loop_filter", "all", "-flags2", "fast"]
  if not fromPipe and startAt > 0.001:
    result.add @["-ss", formatFloat(startAt, ffDecimal, 3)]
  if not fromPipe and loopFile and source.scheme.len == 0:
    result.add @["-stream_loop", "-1"]
  let input = if fromPipe: "pipe:0" else: source.input
  # From the pipe the frames before the start are dropped (and a picture
  # that starts after its sound is padded to it): frame 0 is `startAt`.
  let rate = "fps=" & fpsText(fps) & (if fromPipe: ":start_time=" & formatFloat(max(startAt, 0), ffDecimal, 3) else: "")
  if plane and srcWidth > 0 and srcHeight > 0:
    let (w, h) = planeFrameSize(srcWidth, srcHeight)
    let size = if w == srcWidth and h == srcHeight: "" else: "scale=" & $w & ":" & $h & ":flags=neighbor,"
    result.add @["-i", input, "-an", "-sn", "-dn",
      "-vf", rate & "," & size & "setsar=1",
      "-f", "rawvideo", "-pix_fmt", "yuv420p", "pipe:1"]
    return
  result.add @["-i", input, "-an", "-sn", "-dn",
    "-vf", rate & "," & fitFilter(width, height, fit, decode.fast, srcWidth, srcHeight),
    "-f", "rawvideo", "-pix_fmt", pixels.pixFmt, "pipe:1"]

proc soundOutputArgs*(fd: cint): seq[string] =
  ## A second output of the ffmpeg that reads a video: its sound as the
  ## frame's mixer takes it (SoundRate, s16le, stereo) into the pipe `fd`
  ## the runtime gave it (process.nim childPipe; docs/audio.md "One read").
  @["-map", "0:a:0", "-vn", "-sn", "-dn", "-ac", "2", "-ar", $SoundRate, "-f", "s16le", "pipe:" & $fd]

proc relayDemuxArgs*(source: VideoSource, startAt: float, loopFile: bool, soundFd: cint): seq[string] =
  ## The ffmpeg that reads a video with a sound for a decode (docs/audio.md
  ## "One read"): the picture's packets as they are, in NUT with the
  ## source's own times (from 0: `-start_at_zero`), on stdout for the
  ## decoding ffmpeg (decodeArgs `fromPipe`), and the sound into `soundFd`,
  ## from `startAt` exactly. The picture's packets start at the keyframe
  ## before it; the decode drops what comes before.
  result = @["-hide_banner", "-loglevel", "error", "-nostdin", "-nostats"]
  if isLiveScheme(source.scheme):
    result.add ProgressArgs
  result.add source.inputArgs()
  if startAt > 0.001:
    result.add @["-ss", formatFloat(startAt, ffDecimal, 3)]
  if loopFile and source.scheme.len == 0:
    result.add @["-stream_loop", "-1"]
  result.add @["-copyts", "-start_at_zero", "-i", source.input, "-map", "0:v:0", "-an", "-sn", "-dn",
    "-c:v", "copy", "-f", "nut", "pipe:1"]
  result.add soundOutputArgs(soundFd)

proc soundArgs*(source: VideoSource, startAt: float, loopFile: bool): seq[string] =
  ## ffmpeg playing a sound alone (`frameos.audio`: any container of sound)
  ## from `startAt` seconds as PCM on stdout, as the frame's mixer takes it
  ## (SoundRate, s16le, stereo); the mixer reads its length off ffmpeg's
  ## `Duration:` line. A video's sound is its picture's ffmpeg's
  ## (soundOutputArgs). `loopFile` as for a picture: a file plays again from
  ## its start for ever. A source with no sound fails at once: "matches no
  ## streams".
  # Every line tagged with its level: its tags and a radio's song are read
  # off the "[info]" dump and the http reader's "[verbose]" updates, its
  # reason off "[error]" (audio/fos_sound_rules.c fos_sound_log_line).
  result = @["-hide_banner", "-loglevel", "level+verbose", "-nostdin", "-nostats"]
  result.add source.inputArgs(formats = SoundFormats)
  if startAt > 0.001:
    result.add @["-ss", formatFloat(startAt, ffDecimal, 3)]
  if loopFile and source.scheme.len == 0:
    result.add @["-stream_loop", "-1"]
  result.add @["-i", source.input, "-map", "0:a:0", "-vn", "-sn", "-dn",
    "-ac", "2", "-ar", $SoundRate, "-f", "s16le", "pipe:1"]

proc soundless*(error: string): bool =
  ## What ffmpeg says of a source that has no sound to play.
  "matches no streams" in error or "does not contain any stream" in error

proc stillArgs*(source: VideoSource, at: float, width, height: int, fit: VideoFit,
    pixels: VideoPixels, waitMs = 0): seq[string] =
  ## One frame `at` seconds in, as raw pixels on stdout.
  result = @["-hide_banner", "-loglevel", "error", "-nostdin", "-nostats"]
  result.add source.inputArgs(waitMs)
  if at > 0.001:
    result.add @["-ss", formatFloat(at, ffDecimal, 3)]
  result.add @["-i", source.input, "-an", "-sn", "-dn", "-frames:v", "1",
    "-vf", fitFilter(width, height, fit),
    "-f", "rawvideo", "-pix_fmt", pixels.pixFmt, "pipe:1"]

proc wholeStillArgs*(source: VideoSource, at: float, waitMs = 0): seq[string] =
  ## One frame `at` seconds in at the video's own size, as a BMP on stdout:
  ## raw pixels would not say what size they are.
  result = @["-hide_banner", "-loglevel", "error", "-nostdin", "-nostats"]
  result.add source.inputArgs(waitMs)
  if at > 0.001:
    result.add @["-ss", formatFloat(at, ffDecimal, 3)]
  result.add @["-i", source.input, "-an", "-sn", "-dn", "-frames:v", "1",
    "-f", "image2", "-c:v", "bmp", "pipe:1"]

# ------------------------------------------------- the ISP path (video/isp.nim)

const
  IspMinEdge* = 32
    ## The VideoCore's ISP makes no picture smaller than this a side.
  V4l2MaxEdge* = 1920
    ## ... and its decoder takes none bigger (bcm2835-codec).

proc demuxArgs*(source: VideoSource, startAt: float, loopFile: bool, soundFd: cint = -1): seq[string] =
  ## ffmpeg only taking the video's H.264 out of its container, as an Annex
  ## B stream on stdout, for the VideoCore's decoder (video/isp.nim): what
  ## may be opened is the same as for a decode (inputArgs). A start that is
  ## not a keyframe starts at the keyframe before it (a stream copy cannot
  ## cut): the player drops the frames up to it (startSkip).
  result = @["-hide_banner", "-loglevel", "error", "-nostdin", "-nostats"]
  if isLiveScheme(source.scheme):
    result.add ProgressArgs
  result.add source.inputArgs()
  if startAt > 0.001:
    result.add @["-ss", formatFloat(startAt, ffDecimal, 3)]
  if loopFile and source.scheme.len == 0:
    result.add @["-stream_loop", "-1"]
  result.add @["-i", source.input, "-map", "0:v:0", "-an", "-sn", "-dn",
    "-c:v", "copy", "-bsf:v", "h264_mp4toannexb", "-f", "h264", "pipe:1"]
  # With `soundFd` its sound too, from `startAt` exactly (docs/audio.md "One
  # read"): the picture's frames before it are dropped (startSkip).
  if soundFd >= 0:
    result.add soundOutputArgs(soundFd)

proc ispFits*(caps: DecodeCaps, decode: VideoDecode, fit: VideoFit, width, height: int,
    probe: ProbeResult): bool =
  ## Whether a launch goes through the VideoCore's decoder and ISP (the
  ## player's own V4L2, video/isp.nim) rather than ffmpeg's decode and
  ## scale: an H.264 source the VideoCore decodes (ffmpeg's `h264_v4l2m2m`
  ## picked for it), both devices there, a source of a known size it takes,
  ## and a frame the ISP makes. A turned picture too: the ISP does not turn
  ## one, the copy out of it does (video/turn.nim).
  if decode.decoder != "h264_v4l2m2m" or caps.v4l2Device.len == 0 or caps.ispDevice.len == 0:
    return false
  if probe.codec != "h264":
    return false
  if probe.width < IspMinEdge or probe.height < IspMinEdge or probe.width > V4l2MaxEdge or
      probe.height > V4l2MaxEdge:
    return false
  let (fw, fh) = frameSize(width, height, fit, probe.width, probe.height)
  fw >= IspMinEdge and fh >= IspMinEdge

proc ispSize*(width, height: int, fit: VideoFit, srcWidth, srcHeight: int): tuple[width, height, x, y: int] =
  ## What the ISP makes of a `srcWidth` x `srcHeight` picture for a `width` x
  ## `height` box, and where in it the frame is: contain and fill are the
  ## frame itself (frameSize); cover is the picture scaled to cover the box,
  ## the box's part of it taken from the middle as it is copied (the ISP
  ## crops from a picture's corner only, 2026-11-24).
  let (fw, fh) = frameSize(width, height, fit, srcWidth, srcHeight)
  if fit != vfCover or srcWidth <= 0 or srcHeight <= 0:
    return (fw, fh, 0, 0)
  let
    w = clamp(width, 1, MaxFrameEdge)
    h = clamp(height, 1, MaxFrameEdge)
  var sw, sh: int
  if srcWidth * h >= srcHeight * w:
    # Wider than the box: its height, the sides cut off.
    sh = h
    sw = max(w, int(round(h.float * srcWidth.float / srcHeight.float)))
  else:
    sw = w
    sh = max(h, int(round(w.float * srcHeight.float / srcWidth.float)))
  (sw, sh, (sw - w) div 2, (sh - h) div 2)

proc codedSize*(probe: ProbeResult): tuple[width, height: int] =
  ## The size of the frames in the stream: a turned picture's turned back
  ## (`probe` has it as it is shown).
  turnedSize(probe.width, probe.height, probe.rotation)

proc ispPlaneSize*(width, height: int, fit: VideoFit, srcWidth, srcHeight: int): tuple[width, height: int] =
  ## A turned picture's frames on a display plane (the ISP's, turned as they
  ## are copied: video/turn.nim): the whole picture at the size it is shown
  ## for a `width` x `height` box (ispSize: cover's covering the box, the
  ## plane taking its middle), never bigger than the source (the display
  ## scales it up, the CPU turns fewer pixels), made even for 4:2:0.
  let s = ispSize(width, height, fit, srcWidth, srcHeight)
  var (w, h) = (s.width, s.height)
  if srcWidth > 0 and srcHeight > 0 and (w > srcWidth or h > srcHeight):
    if fit == vfFill:
      w = min(w, srcWidth)
      h = min(h, srcHeight)
    else:
      let k = min(srcWidth / w, srcHeight / h)
      w = int(round(w.float * k))
      h = int(round(h.float * k))
  (max(w - w mod 2, 2), max(h - h mod 2, 2))

proc ispPlaneFits*(caps: DecodeCaps, decode: VideoDecode, fit: VideoFit, width, height: int,
    probe: ProbeResult): bool =
  ## Whether a launch for a display plane goes through the VideoCore's
  ## decoder and ISP, its pictures turned as they are copied onto the plane:
  ## a turned picture (zeroCopyFits shows a picture as it is), where the ISP
  ## path would take it (ispFits) and its frames are ones the ISP makes. The
  ## other way, ffmpeg turns each frame at its full size on the CPU.
  if probe.rotation == 0 or not ispFits(caps, decode, fit, width, height, probe):
    return false
  let (w, h) = ispPlaneSize(width, height, fit, probe.width, probe.height)
  w >= IspMinEdge and h >= IspMinEdge

proc zeroCopyFits*(caps: DecodeCaps, decode: VideoDecode, probe: ProbeResult): bool =
  ## Whether a launch for a display plane shows the VideoCore decoder's own
  ## frames (player.nim's zero-copy launch): an H.264 source the VideoCore
  ## decodes (ffmpeg's `h264_v4l2m2m` picked for it), its decoder there, a
  ## size it takes, not turned (a plane shows a picture as it is). Nothing is
  ## scaled: the display does that, so the box's size does not matter.
  decode.decoder == "h264_v4l2m2m" and caps.v4l2Device.len > 0 and probe.codec == "h264" and
    probe.rotation == 0 and probe.width >= IspMinEdge and probe.height >= IspMinEdge and
    probe.width <= V4l2MaxEdge and probe.height <= V4l2MaxEdge

type LaunchFlags* = object
  ## What has given way for one player, and on this machine, so far.
  onPlane*: bool         ## the launch is for a display plane
  zeroCopyOff*: bool     ## the zero-copy launch gave way for this player
  zeroCopyBroken*: bool  ## ... on this machine (player.nim's zeroCopyFailed)
  ispOff*: bool          ## the ISP path gave way for this player
  ispBroken*: bool       ## ... on this machine (ispFailed)

proc pickLaunch*(decode: VideoDecode, caps: DecodeCaps, flags: LaunchFlags, fit: VideoFit, width, height: int,
    probe: ProbeResult): VideoDecode =
  ## `decode` (pickDecode's) as one launch takes it (docs/video.md "Which way
  ## a video plays"). For a display plane: the decoder's frames on it (zero
  ## copy), for a turned picture the ISP's turned onto it, else ffmpeg's YUV
  ## on it. For the canvas: the VideoCore's decoder and ISP, else ffmpeg's
  ## decode and scale. Each gives way to the next when it fails (player.nim's
  ## readerMain).
  result = decode
  result.zeroCopy = flags.onPlane and not flags.zeroCopyOff and not flags.zeroCopyBroken and
    zeroCopyFits(caps, decode, probe)
  result.isp = not flags.onPlane and not flags.ispOff and not flags.ispBroken and
    ispFits(caps, decode, fit, width, height, probe)
  # A turned picture on a plane: the ISP's, turned as it is copied there.
  result.ispPlane = flags.onPlane and not result.zeroCopy and not flags.ispOff and not flags.ispBroken and
    ispPlaneFits(caps, decode, fit, width, height, probe)

proc keepFrame*(index: int64, srcFps, outFps: float): bool =
  ## Whether the `index`th decoded frame (from 0) is one of `outFps` a
  ## second out of a source of `srcFps`: what ffmpeg's fps filter keeps of a
  ## 60 frames a second video at the app's 30. All of them when the source
  ## is not faster (or does not say).
  if srcFps <= 0 or outFps <= 0 or srcFps <= outFps * 1.001:
    return true
  let ratio = outFps / srcFps
  int64(floor(float(index + 1) * ratio)) > int64(floor(float(index) * ratio))

proc startSkip*(keyframeAt, startAt, srcFps: float): int =
  ## Frames from the keyframe a stream copy starts at to the time asked for:
  ## decoded and dropped for an exact start.
  if srcFps <= 0 or startAt <= keyframeAt:
    return 0
  int(round((startAt - keyframeAt) * srcFps))

proc probeArgs*(source: VideoSource): seq[string] =
  ## Every stream (the picture's, and whether there is a sound: one read).
  result = @["-v", "error", "-print_format", "json",
    "-show_entries", "format=duration:format_tags=title,artist" &
      ":stream=codec_type,codec_name,width,height,avg_frame_rate,r_frame_rate" &
      ":stream_tags=rotate:stream_side_data=rotation"]
  result.add source.inputArgs()
  result.add source.input

proc keyframeArgs*(source: VideoSource, at: float): seq[string] =
  ## ffprobe answering with the time of the keyframe at or before `at`: the
  ## first packet read after seeking there.
  result = @["-v", "error", "-select_streams", "v:0", "-read_intervals",
    formatFloat(max(at, 0), ffDecimal, 3) & "%+#1", "-show_entries", "packet=pts_time", "-of", "csv=p=0"]
  result.add source.inputArgs()
  result.add source.input

proc parseKeyframe*(text: string, at: float): float =
  ## What keyframeArgs printed; `at` itself when it says nothing usable (no
  ## keyframe before it, or after it).
  for line in text.splitLines():
    let value = line.strip().strip(chars = {','})
    if value.len == 0: continue
    try:
      let t = parseFloat(value)
      return if t >= 0 and t <= at + 0.001: t else: at
    except ValueError:
      return at
  at

proc jsonFloat(node: JsonNode): float =
  if node.isNil: return -1
  case node.kind
  of JFloat: node.getFloat()
  of JInt: node.getInt().float
  of JString:
    try: parseFloat(node.getStr())
    except ValueError: -1.0
  else: -1.0

proc parseProbe*(text: string): ProbeResult =
  ## ffprobe's JSON (probeArgs) as what a player needs.
  result.duration = -1
  var root: JsonNode
  try:
    root = parseJson(text)
  except CatchableError:
    result.error = "the video could not be read"
    return
  let streams = root{"streams"}
  if streams.isNil or streams.kind != JArray:
    result.error = "no video in it"
    return
  # The first picture (an older answer names no type: its first stream), and
  # whether a sound is there.
  var stream: JsonNode
  for item in streams:
    if item.kind != JObject:
      continue
    let kind = item{"codec_type"}.getStr()
    if kind == "audio":
      result.audio = true
    elif stream.isNil and kind in ["video", ""]:
      stream = item
  if stream.isNil:
    result.error = "no video in it"
    return
  result.codec = stream{"codec_name"}.getStr()
  result.width = stream{"width"}.getInt()
  result.height = stream{"height"}.getInt()
  result.fps = parseRate(stream{"avg_frame_rate"}.getStr())
  if result.fps <= 0:
    result.fps = parseRate(stream{"r_frame_rate"}.getStr())
  # Clockwise, as ffmpeg's autorotate turns it: the display matrix's angle
  # (ffprobe's side data) is counterclockwise, the old `rotate` tag clockwise.
  # A phone held upright says -90 there, 90 here.
  var rotation = 0.0
  let sideData = stream{"side_data_list"}
  if not sideData.isNil and sideData.kind == JArray:
    for item in sideData:
      if item.kind == JObject and item.hasKey("rotation"):
        rotation = -jsonFloat(item["rotation"])
  let tags = stream{"tags"}
  if rotation == 0 and not tags.isNil and tags.kind == JObject and tags.hasKey("rotate"):
    rotation = jsonFloat(tags["rotate"])
  result.rotation = ((int(round(rotation)) mod 360) + 360) mod 360
  if result.rotation mod 180 == 90:
    swap(result.width, result.height)
  let duration = jsonFloat(root{"format"}{"duration"})
  if duration > 0 and duration.classify notin {fcNan, fcInf}:
    result.duration = duration
  # Its tags, whatever their case (an MKV's TITLE).
  let formatTags = root{"format"}{"tags"}
  if not formatTags.isNil and formatTags.kind == JObject:
    for key, value in formatTags.pairs:
      if value.kind == JString and value.getStr().len > 0:
        case key.toLowerAscii()
        of "title": result.title = value.getStr()[0 ..< min(value.getStr().len, 95)]
        of "artist": result.artist = value.getStr()[0 ..< min(value.getStr().len, 95)]
        else: discard
  result.ok = result.width > 0 and result.height > 0
  if not result.ok:
    result.error = "no video in it"
