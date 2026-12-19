## A video's sound on a Linux frame (docs/audio.md "A video's soundtrack").
##
## A second ffmpeg beside the picture's (video/args.nim soundArgs), its PCM
## mixed with the frame's other sounds (sound.nim). The picture keeps the
## clock it had before it had sound, and the sound is moved to it: the render
## thread looks after each take of the picture (`follow`), and the rule of
## what to do is C (audio/fos_sound_rules.c `fos_av_look`): start it again
## where the picture is, hold it back, skip it forward, or play it a little
## slower or faster. A live stream is no timeline the two connections share:
## its sound only keeps little buffered, so it is as late as the picture.
##
## The sound plays while its picture is taken (a render draws it): one not
## drawn for KeepSeconds goes quiet, and a scene switched away from pauses it
## at once (js_video.nim pauseSceneSounds).

import std/math
import frameos/sound
import frameos/video/args
from frameos/video/player import ffmpegCommand, nowSeconds

const
  KeepSeconds = 2.5
    ## Heard this long after its picture's last take: a plane's picture is
    ## taken once a second (PlaneCopySeconds), a canvas's every frame.
  RetrySeconds = 10.0
    ## A sound that would not start, or ended before its picture, is tried
    ## again after this, not at every frame.
  FirstLookSkips = 10.0
    ## The first look after a start skips it forward as far as this: a
    ## network source's sound comes a second or two after its picture.
  LiveKeepSeconds = 0.3
  LiveTrimTo = 0.12
    ## A live stream's sound buffered past the first is cut to the second.

type
  CAv {.importc: "fos_av_t", header: "fos_sound_rules.h".} = object
    smoothed: cdouble
    outside: cint
    rate_q16: uint32
    primed: bool

  CAvStep {.importc: "fos_av_step_t", header: "fos_sound_rules.h".} = object
    action: cint
    amount: cdouble

  Soundtrack* = object
    player: SoundPlayer
    startedAt: float   ## the source's time its ffmpeg started at
    loopFile: bool
    av: CAv
    looked: bool       ## a look since the start
    retryAt: float     ## not started again before this (monotonic seconds)
    none*: bool        ## the source has no sound: never tried again
    error*: string     ## why the last one stopped, if it failed
    source*: string    ## its key in the frame's mixer, "<scene id>/<video key>"

proc fos_av_init(av: ptr CAv) {.importc, header: "fos_sound_rules.h".}
proc fos_av_look(av: ptr CAv, soundAt, pictureAt, duration: cdouble): CAvStep {.importc,
  header: "fos_sound_rules.h".}

const
  AvKeep = 0
  AvShift = 1
  AvRestart = 2

proc playing*(track: Soundtrack): bool =
  ## Its sound is going to an output.
  not track.player.isNil and track.player.state in {spLoading, spPlaying} and track.player.routed

proc stop*(track: var Soundtrack) =
  track.player.stop()
  track.looked = false

proc pause*(track: Soundtrack) =
  ## Quiet until its picture's next take says otherwise.
  track.player.pause(true)

proc start(track: var Soundtrack, source: VideoSource, at: float, loop: bool, share: float) =
  track.stop()
  track.loopFile = loop and source.scheme.len == 0
  track.startedAt = max(at, 0)
  var error = ""
  track.player = startSound(ffmpegCommand(), soundArgs(source, track.startedAt, track.loopFile), skMedia,
    share, paused = false, error, source = track.source, sourceKind = sourceVideo)
  fos_av_init(addr track.av)
  if track.player.isNil:
    track.error = error
    track.retryAt = nowSeconds() + RetrySeconds

proc follow*(track: var Soundtrack, source: VideoSource, pictureAt: float, playing, live: bool,
    duration: float, loop: bool, share: float, muted: bool) =
  ## After a take of its picture: `pictureAt` the source's time on show,
  ## `playing` whether the picture moves (not paused, loading or ended).
  if muted or track.none:
    track.stop()
    return
  let now = nowSeconds()
  if track.player.isNil:
    if playing and now >= track.retryAt and soundCanPlay(skMedia):
      track.start(source, pictureAt, loop, share)
    return
  case track.player.state
  of spFailed:
    let said = track.player.error
    track.error = if said.len > 0: said else: "the sound could not be played"
    track.none = soundless(said)
    track.stop()
    track.retryAt = now + RetrySeconds
    return
  of spEnded:
    # Its sound is over and its picture not (a URL played again, a
    # soundtrack shorter than the picture): again where the picture is.
    track.stop()
    if playing:
      track.retryAt = now + 1.0
    return
  else:
    discard
  track.player.pause(not playing)
  track.player.keepalive(KeepSeconds)
  track.player.setShare(share)
  if not playing:
    return
  if live:
    # Two connections to a live stream share no clock: keep the sound as
    # near now as its picture.
    let held = track.player.buffered
    if held > LiveKeepSeconds:
      track.player.shift(-(held - LiveTrimTo))
    return
  if not track.player.settled:
    return
  let soundAt = track.startedAt + track.player.heard
  let around = if track.loopFile and duration > 0: duration else: 0.0
  if not track.looked:
    # The first look: a network source's sound starts a second or two late,
    # which is skipped, not started again (it would be as late again).
    track.looked = true
    var diff = soundAt - pictureAt
    if around > 0: diff = diff - around * round(diff / around)
    if diff < -0.05 and diff > -FirstLookSkips:
      track.player.shift(diff)
      return
  let step = fos_av_look(addr track.av, soundAt, pictureAt, around)
  track.player.setRate(track.av.rate_q16)
  case step.action
  of AvShift:
    track.player.shift(step.amount.float)
  of AvRestart:
    track.start(source, pictureAt, loop, share)
  else:
    discard
