## When a camera that fell behind now is opened again (live_lag.nim).

import std/[strutils, unittest]
import ../args
import ../live_lag

proc play(l: var LiveLag, now: var float, media: var float, seconds, pace: float): bool =
  ## Reports twice a second for `seconds`, the stream coming in at `pace`
  ## times its own rate; whether it was to be opened again.
  for i in 0 ..< int(seconds * 2):
    now += 0.5
    media += 0.5 * pace
    if l.behind(now, media):
      return true

suite "a camera behind now":
  test "one that keeps up, or starts late, is left alone":
    var l = initLiveLag(100, ReopenWaitLeast)
    var now = 104.0 # four seconds to connect: not behind
    var media = 0.0
    check not l.play(now, media, 600, 1.0)

  test "a short stall, and one the link makes up for, are left alone":
    var l = initLiveLag(0, ReopenWaitLeast)
    var now, media = 0.0
    check not l.play(now, media, 60, 1.0)
    now += 2
    check not l.play(now, media, 60, 1.0) # two seconds behind
    now += 6
    check not l.play(now, media, 2, 5.0) # eight, made up for in two
    check not l.play(now, media, 60, 1.0)

  test "a stall the link does not make up for: opened again once it comes in":
    var l = initLiveLag(0, ReopenWaitLeast)
    var now, media = 0.0
    check not l.play(now, media, 60, 1.0)
    # Nothing comes: a new connection would wait too.
    check not l.play(now, media, 12, 0)
    let resumed = now
    check l.play(now, media, 10, 1.1)
    check now - resumed <= LiveBehindFor + 1

  test "a network too slow for the camera is not opened over and over":
    var wait = ReopenWaitLeast
    var now, media = 0.0
    var opened = 0
    while now < 600:
      var l = initLiveLag(now, wait)
      let at = now
      media = 0
      if l.play(now, media, 600 - now, 0.5):
        inc opened
        check now - at >= wait
        wait = nextReopenWait(wait, now - at)
    check opened in 8 .. 12
    check wait == ReopenWaitMost
    check nextReopenWait(ReopenWaitMost, 300) == ReopenWaitLeast

  test "the reports are read out of ffmpeg's words, cut anywhere":
    let said = "frame=12\nfps=0.0\nstream_0_0_q=-1.0\nout_time_us=N/A\nprogress=continue\n" &
      "[rtsp @ 0x55] method DESCRIBE failed: 404 Not Found\nframe=20\nout_time_us=1500000\n" &
      "out_time=00:00:01.500000\nspeed=1x\nprogress=continue\nrtsp://cam/?a=b: Input/output error"
    for cut in [1, 3, 17, said.len]:
      var r: ProgressReader
      var words = ""
      var at = 0
      while at < said.len:
        let last = min(at + cut, said.len) - 1
        r.add(said.toOpenArray(at, last), words)
        at = last + 1
      check r.reports == 1 and r.outTime == 1.5
      r.finish(words)
      check words == "[rtsp @ 0x55] method DESCRIBE failed: 404 Not Found\nrtsp://cam/?a=b: Input/output error\n"

  test "a camera alone is asked for reports":
    let camera = VideoSource(input: "rtsps://cam/stream", scheme: "rtsps")
    let file = VideoSource(input: "/clip.mp4")
    check "-progress pipe:2" in demuxArgs(camera, 0, false).join(" ")
    check "-progress pipe:2" in decodeArgs(camera, 100, 100, vfFill, vpRgba, 0, 10, false, 1).join(" ")
    check "-progress" notin demuxArgs(file, 0, false)
    check "-progress" notin decodeArgs(file, 100, 100, vfFill, vpRgba, 0, 10, false, 1)
