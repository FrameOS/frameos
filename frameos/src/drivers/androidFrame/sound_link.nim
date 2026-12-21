## The Android frame's sound over the app's socket (docs/audio.md "The
## Android frame", docs/android-frame.md "The transport"): the app is the
## player of `frameos.audio`, through the same interface as the browser's
## page (audio/fos_audio_remote.h, sound_remote.nim), and Android's media
## volume is the frame's volume, both ways.
##
## What the app says, beside its touches:
##
##     o <rate> <name>     it plays, mixing at <rate>, to the output named
##                         <name> (Android's route: "Speaker", "Bluetooth: ...");
##                         said at the start and whenever the route moves
##     r <json>            how each sound goes: remoteHeard's {players: [...]}
##     h <id> <frames>     then <frames> * 4 bytes, stereo s16 little-endian:
##                         what was heard of a sound, for its bars
##     v <volume> <muted>  Android's media volume (0 to 100) and mute (0 or
##                         1): at the start, and when somebody moves it; `-`
##                         for a volume it does not know (muted before the
##                         frame told it one): the frame's stays
##     v fixed             Android's volume is fixed on this device: the app
##                         applies the frame's in its mix, and is told it
##
## What the runtime says back, beside `s`:
##
##     P <json>            what plays now (remotePlays), when it changes
##     V <volume> <muted>  the frame's volume, when the runtime moved it (the
##                         frame page, a plane, a command, a schedule)
##
## The app's volume is the truth when it connects: the runtime says the
## frame's only after it heard the app's, and never says back what it heard.
## A volume the app said becomes the frame's through the `setVolume` command
## (origin `driver`), so it is kept, logged and adopted as a key's would be.
##
## Pure but for sound_remote's calls: the driver's input thread reads the
## socket and writes what this says (androidFrame.nim). Values only, no ref
## kept between calls (frameos/driver_abi). Tests: tests/test_sound_link.nim.
##
## Linked only where the runtime's sound is the app's (`Linked`: sound.nim's
## `remoteSound`, the Android runtime this driver is compiled into). Every
## Linux release also builds the driver as drivers/androidFrame.so, where the
## runtime plays through ALSA: sound_remote there would be a second mixer in
## the library that nobody hears, and its C (the remote player's header,
## frameos/types and QuickJS through sound.nim) is not in a driver's build.
## There the app's sound lines are taken and nothing plays.

import std/strutils

const Linked* = defined(android) or defined(frameosRemoteSound)

when Linked:
  import std/json
  import frameos/sound_remote

const
  BlockFramesMax* = 16384
    ## The most frames one `h` block holds: more are read and dropped.
  PlayingPollMs* = 50
    ## How often the plays are looked at while a sound plays: a stop time's
    ## fade moves at this pace.
  QuietPollMs* = 250
    ## ... and while none does: a new sound, or the frame's volume moved,
    ## reaches the app within it.
  IdlePollMs* = 1000
    ## No app that plays: only touches to read.

type
  AppSaid* = object
    ## One thing the app said: a line, or a block of what it heard.
    line*: string       ## "" for a block
    id*: uint32         ## a block's sound
    frames*: seq[int16] ## a block's samples, stereo

  AppReader* = object
    ## The app's bytes as lines and blocks, across reads.
    line: string
    blockId: uint32
    blockLeft: int      ## bytes of the block still to come
    blockKeep: int      ## of them, the bytes kept
    blockBytes: seq[byte]

  SoundLink* = object
    ## One connection's sound.
    on*: bool              ## the app said `o`
    heardVolume*: bool     ## the app said its volume: the frame's goes to it from now on
    sayVolume: bool        ## the app's is fixed: the frame's is said to it once at least
    volumeSeen: uint32     ## the runtime's count of volume changes last looked at
    exchanged: tuple[volume: int, muted: bool] ## the volume last said, either way
    playsSent: string

  VolumeSetter* = proc (volume: int, muted: bool) {.nimcall, gcsafe.}
    ## How a volume the app said becomes the frame's (the driver: the
    ## `setVolume` command, origin `driver`). `volume` -1: the mute alone.

proc feed*(r: var AppReader, data: openArray[char], said: var seq[AppSaid]) =
  ## What `data` completes, in order. A line `h <id> <frames>` starts a block
  ## of the bytes that follow it.
  var i = 0
  while i < data.len:
    if r.blockLeft > 0:
      let n = min(r.blockLeft, data.len - i)
      let keep = min(n, max(r.blockKeep - r.blockBytes.len, 0))
      for k in 0 ..< keep:
        r.blockBytes.add byte(data[i + k])
      r.blockLeft -= n
      i += n
      if r.blockLeft == 0:
        var frames = newSeq[int16](r.blockBytes.len div 2)
        for k in 0 ..< frames.len:
          frames[k] = cast[int16](uint16(r.blockBytes[k * 2]) or (uint16(r.blockBytes[k * 2 + 1]) shl 8))
        said.add AppSaid(id: r.blockId, frames: frames)
        r.blockBytes.setLen(0)
      continue
    let c = data[i]
    inc i
    if c == '\r':
      continue
    if c != '\n':
      r.line.add c
      continue
    let line = r.line
    r.line.setLen(0)
    if line.startsWith("h "):
      let parts = line.splitWhitespace()
      var id, frames = 0
      if parts.len >= 3:
        try:
          id = parseInt(parts[1])
          frames = parseInt(parts[2])
        except ValueError:
          frames = 0
      if frames > 0 and id >= 0:
        r.blockId = uint32(min(int64(id), int64(high(uint32))))
        r.blockLeft = frames * 4
        r.blockKeep = min(frames, BlockFramesMax) * 4
        r.blockBytes.setLen(0)
      continue
    said.add AppSaid(line: line)

proc number(text: string, fallback = 0): int =
  try: parseInt(text) except ValueError: fallback

proc hear*(link: var SoundLink, line: string, setVolume: VolumeSetter): bool =
  ## A line of the app's about sound, taken: true. Any other line is not
  ## this one's (a touch, the accelerometer).
  if line.len < 2 or line[1] != ' ' or line[0] notin {'o', 'r', 'v'}:
    return false
  when Linked:
    case line[0]
    of 'o':
      let parts = line.split(' ', 2)
      if parts.len >= 2:
        remoteSoundStart(number(parts[1], 48000), OutputAndroid, if parts.len > 2: parts[2].strip() else: "")
        if not link.on:
          link.playsSent = ""
        link.on = true
    of 'r':
      if link.on:
        try:
          remoteHeard(parseJson(line[2 .. ^1]))
        except CatchableError:
          discard
    of 'v':
      let parts = line.splitWhitespace()
      if parts.len == 2 and parts[1] == "fixed":
        link.heardVolume = true
        link.sayVolume = true
      elif parts.len >= 3:
        let volume = if parts[1] == "-": -1 else: clamp(number(parts[1], -2), -2, 100)
        if volume >= -1:
          let muted = parts[2] == "1"
          link.exchanged = (volume, muted)
          # Whatever the runtime held before is older than this.
          link.volumeSeen = remoteVolume().generation
          link.heardVolume = true
          if not setVolume.isNil:
            setVolume(volume, muted)
    else:
      discard
  true

proc heard*(link: SoundLink, said: AppSaid) =
  ## A block: what was heard of one sound, its meters' history.
  when Linked:
    if link.on and said.frames.len >= 2:
      remoteSamples(said.id, unsafeAddr said.frames[0], said.frames.len div 2)

proc due*(link: var SoundLink, nowMs: int64): seq[string] =
  ## The lines to send the app now: the plays when they changed, the frame's
  ## volume when the runtime moved it.
  when Linked:
    if not link.on:
      return
    let plays = $remotePlays(nowMs)
    if plays != link.playsSent:
      link.playsSent = plays
      result.add "P " & plays
    if link.heardVolume:
      let held = remoteVolume()
      if held.generation != link.volumeSeen or link.sayVolume:
        link.volumeSeen = held.generation
        if (held.volume, held.muted) != link.exchanged or link.sayVolume:
          link.sayVolume = false
          link.exchanged = (held.volume, held.muted)
          result.add "V " & $held.volume & " " & (if held.muted: "1" else: "0")

proc pollMs*(link: SoundLink): int =
  ## How long the driver may wait for the app before it looks again.
  if not link.on: IdlePollMs
  elif link.playsSent.len > 2: PlayingPollMs # "[]" is none
  else: QuietPollMs

proc gone*(link: var SoundLink) =
  ## The app went: every sound fails, and nothing plays until it is back.
  when Linked:
    if link.on:
      remoteSoundStop()
  link = SoundLink()
