## A video's sound on a Linux frame (docs/audio.md "A video's soundtrack").
##
## The ffmpeg that reads the video for its picture writes its sound too, on
## a second pipe (docs/audio.md "One read"; video/player.nim), and each
## launch hands it to the frame's mixer, paused, for this to take
## (`takeSound`): the source is read once. The picture keeps the clock it
## had before it had sound, and the sound is moved to it: the render thread
## looks after each take of the picture (`follow`), and the rule of what to
## do is C (audio/fos_sound_rules.c `fos_av_look`): hold it back, skip it
## forward, or play it a little slower or faster. Both start where the
## launch starts, so a look past the rule's restart is a shift of all of it.
## A live stream's sound only keeps little buffered, as near now as its
## picture.
##
## The sound plays while its picture is taken (a render draws it): one not
## drawn for KeepSeconds goes quiet, and a scene switched away from pauses it
## at once (js_video.nim pauseSceneSounds). Muted, its launches carry none,
## and one unmuted while it plays starts again where it is, with it.

import std/math
import frameos/sound
import frameos/video/args
from frameos/video/player import VideoPlayer, wantSound, takeSound, soundless

const
  KeepSeconds = 2.5
    ## Heard this long after its picture's last take: a plane's picture is
    ## taken once a second (PlaneCopySeconds), a canvas's every frame.
  FirstLookSkips = 10.0
    ## The first look after a launch skips it forward as far as this: its
    ## sound is let go when the picture is first taken, a moment after the
    ## picture's clock started.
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
    dropped: bool      ## the running launch's sound let go for being unwanted (muted)
    none*: bool        ## the source has no sound
    error*: string     ## why the last one stopped, if it failed
    source*: string    ## its key in the frame's mixer, "<scene id>/<video key>"
    label*: string     ## what the frame page says it plays (the video's name)
    preamp*: float     ## frameos.video's eq and balance, as frameos.audio's
    bands*: array[10, float]
    balance*: float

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

proc heardNow*(track: Soundtrack, bars, wave: int): SoundHeard =
  ## What is heard of it now (sound.nim heardNow): nothing while none plays.
  track.player.heardNow(bars, wave)

proc kept*(track: Soundtrack): bool =
  ## It did not let the running launch's sound go for being unwanted: one
  ## that ended by itself is no reason to start the picture again.
  not track.dropped

proc stop*(track: var Soundtrack) =
  track.player.stop()
  track.looked = false

proc pause*(track: Soundtrack) =
  ## Quiet until its picture's next take says otherwise.
  track.player.pause(true)

proc wrapped(diff, around: float): float =
  ## A difference on a looped timeline, the short way round.
  if around > 0: diff - around * round(diff / around) else: diff

proc follow*(track: var Soundtrack, video: VideoPlayer, source: VideoSource, pictureAt: float,
    playing, live: bool, duration: float, loop: bool, share: float, muted: bool) =
  ## After a take of its picture: `pictureAt` the source's time on show,
  ## `playing` whether the picture moves (not paused, loading or ended).
  let want = not muted and soundCanPlay(skMedia)
  track.none = video.soundless()
  var given: SoundPlayer
  var at = 0.0
  if video.takeSound(given, at):
    # A new launch, and its sound from where it starts.
    track.player.stop()
    track.player = given
    track.startedAt = max(at, 0)
    track.loopFile = loop and source.scheme.len == 0 and duration > 0
    track.looked = false
    track.dropped = false
    track.error = ""
    fos_av_init(addr track.av)
  if not want or track.none:
    if not want and not track.player.isNil:
      track.dropped = true
    track.stop()
  video.wantSound(want, track.kept, track.source, share)
  if track.player.isNil:
    return
  case track.player.state
  of spFailed:
    let said = track.player.error
    track.error = if said.len > 0: said else: "the sound could not be played"
    track.stop()
    return
  of spEnded:
    # Its launch is over (the end, or a new one on its way with its own).
    track.stop()
    return
  else:
    discard
  track.player.pause(not playing)
  track.player.keepalive(KeepSeconds)
  track.player.setShare(share)
  track.player.setEq(track.preamp, track.bands)
  track.player.setBalance(track.balance)
  # Not a background sound: it plays only while its picture is drawn.
  track.player.setLabel(track.label, false)
  if not playing:
    return
  if live:
    # A live stream's sound: kept as near now as its picture.
    let buffered = track.player.buffered
    if buffered > LiveKeepSeconds:
      track.player.shift(-(buffered - LiveTrimTo))
    return
  if not track.player.settled:
    return
  let soundAt = track.startedAt + track.player.heard
  let around = if track.loopFile and duration > 0: duration else: 0.0
  if not track.looked:
    # The first look: the sound started when its picture was first taken,
    # a little after the picture's first frame; skipped, not waited for.
    track.looked = true
    let diff = wrapped(soundAt - pictureAt, around)
    if diff < -0.05 and diff > -FirstLookSkips:
      track.player.shift(diff)
      return
  let step = fos_av_look(addr track.av, soundAt, pictureAt, around)
  track.player.setRate(track.av.rate_q16)
  case step.action
  of AvShift:
    track.player.shift(step.amount.float)
  of AvRestart:
    # Read once, the sound has no ffmpeg of its own to start again: all of
    # the difference is held back or skipped.
    track.player.shift(wrapped(soundAt - pictureAt, around))
  else:
    discard
