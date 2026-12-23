## How far behind now a camera's picture is (docs/video.md, "A camera that
## fell behind"). A camera is read over TCP, so what a bad network held up
## still comes, in full and in order: a Wi-Fi that stalled for ten seconds
## leaves the picture ten seconds old until the link has room to spare. The
## player opens such a camera again, which starts at now.
##
## ffmpeg says how far into the stream it got twice a second (`-progress`,
## ProgressArgs), by the stream's own times: a camera whose real rate is not
## the one it states is not taken for one that is late. Pure: the reader
## thread owns these and hands in the time.

import std/strutils

const
  ProgressArgs* = ["-progress", "pipe:2"]
  LiveBehindSeconds* = 3.0
    ## A picture this much later than it was is behind ...
  LiveBehindFor* = 2.0
    ## ... once it stayed so for this long with the stream coming in: a link
    ## with room to spare brings what it held up sooner than a new connection.
  ReopenWaitLeast* = 10.0
    ## A connection's first seconds, in which it is not opened again: twice as
    ## long after each one that fell behind again, for a network that is too
    ## slow for the camera, where opening it over and over shows less.
  ReopenWaitMost* = 60.0

type
  ProgressReader* = object
    ## ffmpeg's stderr with `-progress` in it: the reports' times taken out,
    ## its words kept as they are.
    line: string
    outTime*: float ## seconds of the stream it wrote, by its last report
    reports*: int   ## the reports that said a time

  LiveLag* = object
    openedAt: float
    wait: float
    best: float         ## the least a report's time was ever behind the clock
    any: bool
    lastTime: float
    behindSince: float  ## 0: it is not

const ProgressKeys = ["frame", "fps", "bitrate", "total_size", "out_time_us", "out_time_ms", "out_time",
  "dup_frames", "drop_frames", "speed", "progress"]

proc takeLine(r: var ProgressReader, words: var string) =
  let split = r.line.find('=')
  let key = if split > 0: r.line[0 ..< split] else: ""
  if key in ProgressKeys or key.startsWith("stream_"):
    if key == "out_time_us":
      # "N/A" before the first packet.
      try:
        let us = parseBiggestInt(r.line[split + 1 .. ^1].strip())
        r.outTime = us.float / 1e6
        inc r.reports
      except ValueError:
        discard
  else:
    words.add r.line
    words.add '\n'
  r.line.setLen(0)

proc add*(r: var ProgressReader, text: openArray[char], words: var string) =
  ## `text` as it came, cut anywhere; what is not a report goes to `words`.
  for c in text:
    if c == '\n':
      r.takeLine(words)
    else:
      r.line.add c
      if r.line.len > 4096:
        r.takeLine(words)

proc finish*(r: var ProgressReader, words: var string) =
  ## The last line, which may have had no end.
  if r.line.len > 0:
    r.takeLine(words)

proc initLiveLag*(now, wait: float): LiveLag =
  LiveLag(openedAt: now, wait: wait)

proc behind*(l: var LiveLag, now, outTime: float): bool =
  ## A report came at `now` that the stream is at `outTime`: whether the
  ## camera is to be opened again. A report whose time did not move (nothing
  ## came in) decides nothing: a new connection would wait for the same
  ## network, and ffmpeg gives up a silent one by itself.
  if l.any and outTime == l.lastTime:
    return false
  let late = now - outTime
  if not l.any or late < l.best:
    l.best = late
  l.any = true
  l.lastTime = outTime
  if late - l.best < LiveBehindSeconds:
    l.behindSince = 0
    return false
  if l.behindSince == 0:
    l.behindSince = now
  now - l.behindSince >= LiveBehindFor and now - l.openedAt >= l.wait

proc nextReopenWait*(wait, lasted: float): float =
  ## The next connection's wait, after one with `wait` that fell behind
  ## `lasted` seconds after it was opened: from the start again after one that
  ## kept up well past it.
  if lasted > max(ReopenWaitMost, wait * 2): ReopenWaitLeast
  else: min(wait * 2, ReopenWaitMost)
