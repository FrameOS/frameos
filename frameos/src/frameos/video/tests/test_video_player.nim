## The player against a real ffmpeg (skipped where there is none): a clip
## made with lavfi, played at a box's size in each pixel format, paced by
## its clock, sought, looped, ended, failed and closed. The deadlines only
## bound a wait (each loop stops as soon as what it waits for happens): a
## loaded machine drops frames and starts ffmpeg later, which is no failure.

import std/[os, osproc, strutils, unittest]
import pixie
import ../player

let dir = getTempDir() / "frameos-video-test-" & $getCurrentProcessId()
createDir(dir)
let clip = dir / "clip.mp4"
let haveFfmpeg = findExe("ffmpeg").len > 0 and findExe("ffprobe").len > 0

if haveFfmpeg:
  # Two seconds of a test pattern at 10 frames a second, red for the first
  # second and blue for the next.
  let made = execCmdEx("ffmpeg -hide_banner -loglevel error -y -f lavfi -i color=c=red:size=320x180:rate=10:duration=1 " &
    "-f lavfi -i color=c=blue:size=320x180:rate=10:duration=1 -filter_complex \"[0:v][1:v]concat=n=2:v=1[v]\" " &
    "-map \"[v]\" -pix_fmt yuv420p -c:v mpeg4 " & quoteShell(clip))
  doAssert made.exitCode == 0, made.output

# Six seconds, red to 3 and blue after, a keyframe every 2 seconds (mpeg4's
# -g 20 at 10 a second) and none where the colour changes: a slow decoder's
# start goes to the one before.
let keyed = dir / "keyed.mp4"
if haveFfmpeg:
  let made = execCmdEx("ffmpeg -hide_banner -loglevel error -y -f lavfi -i color=c=red:size=320x180:rate=10:duration=3 " &
    "-f lavfi -i color=c=blue:size=320x180:rate=10:duration=3 -filter_complex \"[0:v][1:v]concat=n=2:v=1[v]\" " &
    "-map \"[v]\" -pix_fmt yuv420p -c:v mpeg4 -g 20 -sc_threshold 1000000000 " & quoteShell(keyed))
  doAssert made.exitCode == 0, made.output

# The same two seconds in H.264, where ffmpeg can make it (libx264): the
# codec the ISP path takes.
let h264Clip = dir / "clip-h264.mp4"
let haveH264 = haveFfmpeg and execCmdEx("ffmpeg -hide_banner -loglevel error -y -f lavfi -i " &
  "color=c=blue:size=320x180:rate=10:duration=2 -pix_fmt yuv420p -c:v libx264 " & quoteShell(h264Clip)).exitCode == 0

proc fileSource(path: string): VideoSource =
  VideoSource(input: path)

proc playUntil(player: VideoPlayer, width, height: int, fit: VideoFit, like: Image,
    seconds: float, stopWhen: proc(p: VideoPlayer): bool = nil): int =
  ## Renders as a scene would, at the times the player asks for: frames taken.
  let deadline = nowSeconds() + seconds
  while nowSeconds() < deadline:
    if player.take(width, height, fit, like):
      inc result
    if not stopWhen.isNil and stopWhen(player):
      return
    let wait = player.nextFrameIn()
    sleep(int(clamp(if wait < 0: 0.02 else: wait, 0.001, 0.1) * 1000))

proc red(image: Image): bool =
  let c = image[image.width div 2, image.height div 2].rgba
  c.r > 200 and c.b < 60

proc blue(image: Image): bool =
  let c = image[image.width div 2, image.height div 2].rgba
  c.b > 200 and c.r < 60

suite "video player":
  test "plays a file at the box's size, paced by its clock":
    if not haveFfmpeg:
      skip()
    else:
      let player = newVideoPlayer(fileSource(clip), "clip.mp4", loop = false, maxFps = 30, startAt = 0)
      let started = nowSeconds()
      let taken = player.playUntil(200, 100, vfContain, nil, 30,
        proc(p: VideoPlayer): bool = p.state == "ended")
      let elapsed = nowSeconds() - started
      check player.state == "ended"
      # Never a frame the clip does not have (late ones are dropped).
      check taken >= 1 and taken <= 20
      # Paced by the clock: two seconds of video take two seconds at least.
      check elapsed > 1.8
      check player.image.width == 200 and player.image.height == 100
      check player.image.blue
      # Contained: a 16:9 picture in a 2:1 box has black bars at its sides.
      let edge = player.image[2, 50].rgba
      check edge.r < 20 and edge.g < 20 and edge.b < 20
      let status = player.status
      check status.duration > 1.9 and status.duration < 2.1
      check status.width == 320 and status.height == 180
      check status.fps > 9.9 and status.fps < 10.1
      player.close()

  test "a 565 canvas gets 565 frames, a seek starts where it says":
    if not haveFfmpeg:
      skip()
    else:
      let like = newImage565(4, 4)
      let player = newVideoPlayer(fileSource(clip), "clip.mp4", loop = false, maxFps = 30, startAt = 1.2)
      discard player.playUntil(160, 90, vfCover, like, 20,
        proc(p: VideoPlayer): bool = not p.image.isNil)
      check not player.image.isNil
      check player.image.format == pfRgb565
      check player.image.blue
      player.seek(0.1)
      discard player.playUntil(160, 90, vfCover, like, 20,
        proc(p: VideoPlayer): bool = p.image.red)
      check player.image.red
      check player.status.time < 0.9
      player.close()

  test "loops a file, and a new size starts ffmpeg again where it was":
    if not haveFfmpeg:
      skip()
    else:
      let player = newVideoPlayer(fileSource(clip), "clip.mp4", loop = true, maxFps = 30, startAt = 1.5)
      var sawBlue, sawRedAfter = false
      discard player.playUntil(120, 60, vfFill, nil, 30,
        proc(p: VideoPlayer): bool =
          if p.image.isNil: return false
          if p.image.blue: sawBlue = true
          elif sawBlue and p.image.red: sawRedAfter = true
          sawRedAfter)
      check sawBlue and sawRedAfter
      check player.state == "playing"
      discard player.playUntil(64, 32, vfFill, nil, 20,
        proc(p: VideoPlayer): bool = p.image.width == 64)
      check player.image.width == 64 and player.image.height == 32
      player.close()

  test "pausing holds the picture, and the first frame shows while paused":
    if not haveFfmpeg:
      skip()
    else:
      let player = newVideoPlayer(fileSource(clip), "clip.mp4", loop = false, maxFps = 30, startAt = 0)
      player.setPaused(true)
      discard player.playUntil(100, 50, vfFill, nil, 20,
        proc(p: VideoPlayer): bool = not p.image.isNil)
      check player.state == "paused"
      check player.image.red
      check player.nextFrameIn() < 0
      let taken = player.playUntil(100, 50, vfFill, nil, 1.5)
      check taken == 0
      check player.status.time < 0.2
      player.setPaused(false)
      discard player.playUntil(100, 50, vfFill, nil, 30,
        proc(p: VideoPlayer): bool = p.image.blue)
      check player.image.blue
      player.close()

  test "a source that loops and failed is opened again until it plays":
    if not haveFfmpeg:
      skip()
    else:
      retrySeconds = 0.3
      defer: retrySeconds = 10.0
      let later = dir / "later.mp4"
      let player = newVideoPlayer(fileSource(later), "later.mp4", loop = true, maxFps = 30, startAt = 0)
      discard player.playUntil(100, 50, vfFill, nil, 30,
        proc(p: VideoPlayer): bool = p.state == "error")
      check player.state == "error"
      check player.nextFrameIn() > 0 # it is tried again: a render now and then shows it
      copyFile(clip, later)
      discard player.playUntil(100, 50, vfFill, nil, 30,
        proc(p: VideoPlayer): bool = p.state == "playing" and not p.image.isNil)
      check player.state == "playing"
      check player.image.red or player.image.blue
      player.close()

  test "a camera whose frames come faster than the renders stays at now, and is asked for fewer":
    check liveRate(6.4, 18.5, 30) == 10 # a doorbell on a Zero 2 W
    check liveRate(6, 10, 10) == 10 # near enough: no new connection
    check liveRate(1, 30, 30) == 5
    check liveRate(15, 20, 30) == 14 # shown enough of, but not kept up with
    if not haveFfmpeg:
      skip()
    else:
      # A camera: 30 frames a second as they happen, each as bright as the
      # seconds it has run (20 a second), whatever address it is given.
      let fake = dir / "ffmpeg-camera"
      let launches = dir / "camera-launches"
      writeFile(fake, "#!/bin/sh\nfps=$(echo \"$*\" | sed -E 's/.*fps=([0-9]+).*/\\1/')\necho $fps >> " &
        quoteShell(launches) & "\nexec " & quoteShell(findExe("ffmpeg")) & " -hide_banner -loglevel error -nostdin -re " &
        "-f lavfi -i \"color=black:size=300x300:rate=$fps,format=gray,geq=lum='min(255,T*20)'\" " &
        "-f rawvideo -pix_fmt rgba pipe:1\n")
      let probe = dir / "ffprobe-camera"
      writeFile(probe, "#!/bin/sh\necho '{\"streams\": [{\"codec_type\": \"video\", \"codec_name\": \"h264\", " &
        "\"width\": 300, \"height\": 300, \"avg_frame_rate\": \"30/1\"}], \"format\": {}}'\n")
      for script in [fake, probe]:
        setFilePermissions(script, {fpUserRead, fpUserWrite, fpUserExec})
      putEnv("FRAMEOS_FFMPEG", fake)
      putEnv("FRAMEOS_FFPROBE", probe)
      setDecodeCapsForTest(DecodeCaps())
      defer:
        delEnv("FRAMEOS_FFMPEG")
        delEnv("FRAMEOS_FFPROBE")
      proc launched(): seq[string] =
        if fileExists(launches): readFile(launches).strip().splitLines() else: @[]
      let player = newVideoPlayer(VideoSource(input: "rtsp://camera/one", scheme: "rtsp"), "rtsp://camera",
        loop = true, maxFps = 30, startAt = 0)
      # Renders twice a second: a full ring that made the camera wait would
      # hold it to its few frames a render, further behind at each.
      var first, behind = 0.0
      let deadline = nowSeconds() + 30
      # On a busy computer the source itself is slow, and is first opened again
      # at the same rate with the fast decode flags: that one is not counted.
      while nowSeconds() < deadline and (launched().len == 0 or launched()[^1] == "30"):
        if player.take(300, 300, vfFill, nil) and launched().len == 1:
          if first == 0: first = nowSeconds()
          behind = max(behind, (nowSeconds() - first) - float(player.image[150, 150].rgba.r) / 20)
        sleep(500)
      check behind < 1
      let rates = launched()
      checkpoint "asked for " & rates.join(", ")
      check rates[0] == "30" and parseInt(rates[^1]) in 5 .. 12
      check rates.len <= 3
      player.close()

  test "a camera a stalled network left behind is opened again at now":
    if not haveFfmpeg:
      skip()
    else:
      # A connection says it is five seconds behind from its second report on,
      # the frames coming all the while; the one after it had the ten seconds
      # it is left alone for keeps up. Not "the first is late": a loaded
      # machine's player starts a camera again for being slow to come, before
      # the lateness is due.
      let fake = dir / "ffmpeg-late"
      let launches = dir / "late-launches"
      writeFile(fake, "#!/bin/sh\nnow=$(($(date +%s%N) / 1000000))\n" &
        "before=$(tail -n 1 " & quoteShell(launches) & " 2>/dev/null)\necho $now >> " & quoteShell(launches) & "\n" &
        "if [ $((now - ${before:-$now})) -lt 9500 ]; then ( echo out_time_us=20000000; i=0; while [ $i -lt 60 ]; do sleep 0.5; " &
        "i=$((i+1)); echo out_time_us=$((15000000 + i * 500000)); done ) >&2 & fi\n" &
        "exec " & quoteShell(findExe("ffmpeg")) & " -hide_banner -loglevel error -nostdin -re " &
        "-f lavfi -i color=c=blue:size=300x300:rate=10 -f rawvideo -pix_fmt rgba pipe:1\n")
      let probe = dir / "ffprobe-late"
      writeFile(probe, "#!/bin/sh\necho '{\"streams\": [{\"codec_type\": \"video\", \"codec_name\": \"h264\", " &
        "\"width\": 300, \"height\": 300, \"avg_frame_rate\": \"10/1\"}], \"format\": {}}'\n")
      for script in [fake, probe]:
        setFilePermissions(script, {fpUserRead, fpUserWrite, fpUserExec})
      putEnv("FRAMEOS_FFMPEG", fake)
      putEnv("FRAMEOS_FFPROBE", probe)
      setDecodeCapsForTest(DecodeCaps())
      defer:
        delEnv("FRAMEOS_FFMPEG")
        delEnv("FRAMEOS_FFPROBE")
      proc launched(): int =
        if fileExists(launches): readFile(launches).countLines() - 1 else: 0
      let player = newVideoPlayer(VideoSource(input: "rtsp://camera/late", scheme: "rtsp"), "rtsp://camera",
        loop = true, maxFps = 10, startAt = 0)
      var reopened = 0
      discard player.playUntil(300, 300, vfFill, nil, 60, proc(p: VideoPlayer): bool =
        reopened += p.playback().reopened
        reopened > 0)
      check reopened == 1
      # The picture stays while it is opened, and goes on after.
      check player.state == "playing" and player.image.blue
      var frames = 0
      discard player.playUntil(300, 300, vfFill, nil, 30, proc(p: VideoPlayer): bool =
        let seen = p.playback()
        frames += seen.frames
        reopened += seen.reopened
        launched() >= 2 and frames > 5)
      check launched() >= 2 and frames > 5
      check reopened == 1
      player.close()

  test "a camera that could not be asked at first is asked again before it is opened":
    if not haveFfmpeg:
      skip()
    else:
      # A frame that started before its network: the first check fails.
      let fake = dir / "ffmpeg-unasked"
      let launches = dir / "unasked-launches"
      let checks = dir / "unasked-checks"
      writeFile(fake, "#!/bin/sh\nwc -l < " & quoteShell(checks) & " >> " & quoteShell(launches) & "\n" &
        "exec " & quoteShell(findExe("ffmpeg")) & " -hide_banner -loglevel error -nostdin -re " &
        "-f lavfi -i color=c=blue:size=300x300:rate=10 -f rawvideo -pix_fmt rgba pipe:1\n")
      let probe = dir / "ffprobe-unasked"
      writeFile(probe, "#!/bin/sh\necho x >> " & quoteShell(checks) & "\n" &
        "if [ $(wc -l < " & quoteShell(checks) & ") -lt 3 ]; then echo 'Network is unreachable' >&2; exit 1; fi\n" &
        "echo '{\"streams\": [{\"codec_type\": \"video\", \"codec_name\": \"h264\", " &
        "\"width\": 300, \"height\": 300, \"avg_frame_rate\": \"10/1\"}], \"format\": {}}'\n")
      for script in [fake, probe]:
        setFilePermissions(script, {fpUserRead, fpUserWrite, fpUserExec})
      putEnv("FRAMEOS_FFMPEG", fake)
      putEnv("FRAMEOS_FFPROBE", probe)
      setDecodeCapsForTest(DecodeCaps())
      let retryWas = retrySeconds
      retrySeconds = 1
      defer:
        retrySeconds = retryWas
        delEnv("FRAMEOS_FFMPEG")
        delEnv("FRAMEOS_FFPROBE")
      let player = newVideoPlayer(VideoSource(input: "rtsp://camera/unasked", scheme: "rtsp"), "rtsp://camera",
        loop = true, maxFps = 30, startAt = 0)
      discard player.playUntil(300, 300, vfFill, nil, 20, proc(p: VideoPlayer): bool = p.state == "error")
      check player.state == "error" and "unreachable" in player.status.error
      check player.nextFrameIn() > 0 # it is looked at again
      discard player.playUntil(300, 300, vfFill, nil, 20, proc(p: VideoPlayer): bool = p.state == "playing")
      check player.state == "playing" and player.image.blue
      check player.status.error == ""
      check player.status.width == 300 and player.status.fps == 10
      # Opened once, and only after the check that answered.
      check readFile(launches).strip() == "3"
      player.close()

  test "a file that is not a video fails with ffmpeg's reason":
    if not haveFfmpeg:
      skip()
    else:
      writeFile(dir / "notes.txt", "not a video")
      let player = newVideoPlayer(fileSource(dir / "notes.txt"), "notes.txt", loop = false, maxFps = 30, startAt = 0)
      discard player.playUntil(100, 50, vfFill, nil, 30,
        proc(p: VideoPlayer): bool = p.state == "error")
      check player.state == "error"
      check player.status.error.len > 0
      check player.nextFrameIn() < 0
      player.close()

  test "a missing ffmpeg says so":
    putEnv("FRAMEOS_FFMPEG", dir / "no-ffmpeg-here")
    putEnv("FRAMEOS_FFPROBE", dir / "no-ffprobe-here")
    check not videoAvailable()
    let player = newVideoPlayer(fileSource(clip), "clip.mp4", loop = false, maxFps = 30, startAt = 0)
    discard player.playUntil(100, 50, vfFill, nil, 20,
      proc(p: VideoPlayer): bool = p.state == "error")
    check player.state == "error"
    check "not installed" in player.status.error
    player.close()
    delEnv("FRAMEOS_FFMPEG")
    delEnv("FRAMEOS_FFPROBE")

  test "a still at a time, and a probe":
    if not haveFfmpeg:
      skip()
    else:
      var error = ""
      let still = videoStill(fileSource(clip), "clip.mp4", 1.5, 64, 36, vfCover, nil, error)
      check error == ""
      check not still.isNil and still.blue
      let first = videoStill(fileSource(clip), "clip.mp4", 0, 64, 36, vfCover, nil, error)
      check not first.isNil and first.red
      let past = videoStill(fileSource(clip), "clip.mp4", 30, 64, 36, vfCover, nil, error)
      check past.isNil
      check error.len > 0
      let probe = probeVideo(fileSource(clip), "clip.mp4")
      check probe.ok
      check probe.width == 320 and probe.height == 180

  test "a hardware decoder that fails gives way to ffmpeg's own, which plays it, and is not tried again":
    if not haveFfmpeg:
      skip()
    else:
      # This machine says it has the VideoCore's MPEG-4 decoder (the clip's
      # codec); there is no such device, so ffmpeg fails with it.
      setDecodeCapsForTest(DecodeCaps(v4l2Decoders: @["mpeg4_v4l2m2m"]))
      defer: setDecodeCapsForTest(DecodeCaps())
      check not hardwareFailed("mpeg4")
      let player = newVideoPlayer(fileSource(clip), "clip.mp4", loop = false, maxFps = 30, startAt = 0)
      discard player.playUntil(200, 100, vfContain, nil, 30,
        proc(p: VideoPlayer): bool = p.state == "ended")
      check player.state == "ended" # not "error": ffmpeg's own played it
      check player.image.blue
      check player.status.decoder == "software"
      check hardwareFailed("mpeg4")
      let fallback = player.lastFallback()
      check fallback.count == 1 and player.fallbacks() == 1
      check fallback.decoder == "mpeg4_v4l2m2m"
      check fallback.reason.len > 0 and not fallback.busy
      player.close()
      # The next player of this codec starts with ffmpeg's own.
      let next = newVideoPlayer(fileSource(clip), "clip.mp4", loop = false, maxFps = 30, startAt = 0)
      discard next.playUntil(200, 100, vfContain, nil, 30, proc(p: VideoPlayer): bool = not p.image.isNil)
      check next.status.decoder == "software"
      next.close()

  test "a hardware decoder that cannot take it now gives way for this player only":
    if not haveFfmpeg:
      skip()
    else:
      # An ffmpeg that fails a V4L2 launch as a Pi Zero W's did with its CMA
      # taken, and is the real one otherwise.
      let fake = dir / "ffmpeg-short"
      writeFile(fake, "#!/bin/sh\ncase \"$*\" in\n  *_v4l2m2m*)\n" &
        "    echo '[mpeg4_v4l2m2m @ 0x1] output VIDIOC_REQBUFS failed: Cannot allocate memory' >&2\n" &
        "    echo '[vost#0:0/rawvideo @ 0x2] Error initializing a simple filtergraph' >&2\n" &
        "    echo 'Error opening output file pipe:1.' >&2\n    exit 1;;\nesac\nexec " &
        quoteShell(findExe("ffmpeg")) & " \"$@\"\n")
      setFilePermissions(fake, {fpUserRead, fpUserWrite, fpUserExec})
      putEnv("FRAMEOS_FFMPEG", fake)
      setDecodeCapsForTest(DecodeCaps(v4l2Decoders: @["mpeg4_v4l2m2m"]))
      defer:
        delEnv("FRAMEOS_FFMPEG")
        setDecodeCapsForTest(DecodeCaps())
      let player = newVideoPlayer(fileSource(clip), "clip.mp4", loop = false, maxFps = 30, startAt = 0)
      discard player.playUntil(200, 100, vfContain, nil, 30,
        proc(p: VideoPlayer): bool = p.state == "ended")
      check player.state == "ended"
      check player.image.blue
      check player.status.decoder == "software"
      let fallback = player.lastFallback()
      check fallback.count == 1
      check fallback.busy
      check fallback.reason == "output VIDIOC_REQBUFS failed: Cannot allocate memory"
      # Not the hardware's fault: the codec's hardware stays on, and the next
      # player tries it first.
      check not hardwareFailed("mpeg4")
      player.close()
      let next = newVideoPlayer(fileSource(clip), "clip.mp4", loop = false, maxFps = 30, startAt = 0)
      discard next.playUntil(200, 100, vfContain, nil, 30, proc(p: VideoPlayer): bool = p.fallbacks() > 0)
      check next.fallbacks() == 1 and next.lastFallback().busy
      next.close()

  test "a hardware decoder that makes no frame is stopped and gives way":
    if not haveFfmpeg:
      skip()
    else:
      # A V4L2 launch that waits on its device for ever, as one did on a Pi
      # Zero W with part of its buffers; the real ffmpeg otherwise.
      let fake = dir / "ffmpeg-hangs"
      writeFile(fake, "#!/bin/sh\ncase \"$*\" in\n  *_v4l2m2m*) exec sleep 60;;\nesac\nexec " &
        quoteShell(findExe("ffmpeg")) & " \"$@\"\n")
      setFilePermissions(fake, {fpUserRead, fpUserWrite, fpUserExec})
      putEnv("FRAMEOS_FFMPEG", fake)
      setDecodeCapsForTest(DecodeCaps(v4l2Decoders: @["mpeg4_v4l2m2m"]))
      hardwareFirstFrameSeconds = 1.0
      defer:
        delEnv("FRAMEOS_FFMPEG")
        setDecodeCapsForTest(DecodeCaps())
        hardwareFirstFrameSeconds = 20.0
      let started = nowSeconds()
      let player = newVideoPlayer(fileSource(clip), "clip.mp4", loop = false, maxFps = 30, startAt = 0)
      discard player.playUntil(200, 100, vfContain, nil, 30,
        proc(p: VideoPlayer): bool = p.state == "ended")
      check player.state == "ended"
      check player.image.blue
      check player.status.decoder == "software"
      check nowSeconds() - started < 20 # the sleep was stopped, not waited out
      let fallback = player.lastFallback()
      check fallback.count == 1 and not fallback.busy
      check "made no frame" in fallback.reason
      check hardwareFailed("mpeg4") # ffmpeg's own played it: the hardware's fault
      player.close()

  test "the ISP path, its devices not there, gives way to ffmpeg's decoders and is not blamed":
    if not haveH264:
      skip()
    else:
      # What the clip is, said at once: an ffprobe a loaded machine did not
      # answer from in time leaves the codec unknown, and a video of no known
      # codec goes to ffmpeg's own decoder with nothing to give way.
      let probe = dir / "ffprobe-h264"
      writeFile(probe, "#!/bin/sh\necho '{\"streams\": [{\"codec_type\": \"video\", \"codec_name\": \"h264\", " &
        "\"width\": 320, \"height\": 180, \"avg_frame_rate\": \"10/1\"}], \"format\": {\"duration\": \"2.0\"}}'\n")
      setFilePermissions(probe, {fpUserRead, fpUserWrite, fpUserExec})
      putEnv("FRAMEOS_FFPROBE", probe)
      setDecodeCapsForTest(DecodeCaps(v4l2Decoders: @["h264_v4l2m2m"], v4l2Device: dir / "no-video10",
        ispDevice: dir / "no-video12"))
      defer:
        delEnv("FRAMEOS_FFPROBE")
        setDecodeCapsForTest(DecodeCaps())
      let player = newVideoPlayer(fileSource(h264Clip), "clip-h264.mp4", loop = false, maxFps = 30, startAt = 0)
      discard player.playUntil(200, 100, vfContain, nil, 30,
        proc(p: VideoPlayer): bool = p.state == "ended")
      check player.state == "ended"
      check player.image.blue
      check player.status.decoder == "software"
      # The ISP path (no decoder device to open), then ffmpeg's V4L2 decoder
      # (none either), then ffmpeg's own.
      check player.fallbacks() == 2
      let last = player.lastFallback()
      check last.decoder == "h264_v4l2m2m" and last.to == "software"
      # ffmpeg's hardware decoder did not play it either: the path is not to
      # blame for this runtime, the codec's hardware is.
      check not ispFailed()
      check hardwareFailed("h264")
      player.close()

  test "a slow decoder starts at the keyframe before the time asked for, and says that time":
    if not haveFfmpeg:
      skip()
    else:
      startFastForTest = true
      defer: startFastForTest = false
      # 3.5 s in is blue; the keyframe before it, at 2 s, is red.
      let player = newVideoPlayer(fileSource(keyed), "keyed.mp4", loop = false, maxFps = 30, startAt = 3.5)
      discard player.playUntil(200, 100, vfContain, nil, 20, proc(p: VideoPlayer): bool = not p.image.isNil)
      check player.image.red
      check player.status.fast
      check player.status.time >= 1.9 and player.status.time < 2.6
      discard player.playUntil(200, 100, vfContain, nil, 20, proc(p: VideoPlayer): bool = p.image.blue)
      check player.image.blue
      player.close()

  test "closed players are joined once their reader ends":
    if not haveFfmpeg:
      skip()
    else:
      for i in 0 ..< 3:
        let player = newVideoPlayer(fileSource(clip), "clip.mp4", loop = true, maxFps = 30, startAt = 0)
        discard player.playUntil(80, 40, vfFill, nil, 0.4)
        player.close()
      let deadline = nowSeconds() + 30
      while closingPlayers() > 0 and nowSeconds() < deadline:
        reapClosedPlayers()
        sleep(20)
      check closingPlayers() == 0

removeDir(dir)
