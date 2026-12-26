# Sound

*Written 2026-12-19, FrameOS 2026.12.7.*

Until now a frame made two kinds of sound: the ESP32's beeps (a tap, a key,
the voice chat's cues, a scene's `frameos.tone()`: docs/tones.md) and nothing
else. A Raspberry Pi made none: no ALSA in the image, no tone sink, a video
without its soundtrack (docs/video.md). This is the model every host follows
from here: what a frame can sound through, where each sound goes, one volume
and one mute that everything obeys, the commands that change them, and what a
scene may ask for. What is built is at the end of this page ("What is
built"); the rest is decided here so that it lands without a redesign.

## The model

- A frame has a **list of outputs**, each `{id, kind, name, present}`. The
  host makes the list; the planes and the scenes read it.
- A sound is one of **two kinds**: `feedback` (short signals: a tap, a key, a
  chirp, the voice chat's cues, a scene's tones) or `media` (a soundtrack, a
  radio, a podcast, later a spoken reply).
- **Where each kind goes** is a choice the frame keeps (`sound_route`:
  `{media, feedback}`, "" for automatic), and one rule turns the choice and the
  list into an output: `fos_sound_route` (`frameos/src/frameos/audio/fos_sound_rules.c`).
- **One volume and one mute for the frame** (`volume` 0 to 100, `muted`),
  applied last, to every sound of every kind on every output, by one curve
  (`fos_volume_gain`, `audio/fos_volume.c`).
- A scene asks for **a share** of the frame's volume (0 to 1), never more:
  the frame's volume is the ceiling.
- Four **device commands** change the volume and the mute
  (`volumeUp`, `volumeDown`, `setVolume`, `toggleMute`), from a key, a
  schedule, a plane, the MCP or a phone. A scene cannot send them.
- **Every sound that plays is a source** of the frame's mixer ("The mixer"):
  a scene's `frameos.audio` and a video's soundtrack by scene and key, the
  frame's own signals as one more. Each has a volume and a mute of the
  owner's, kept by its key, under the frame's. A sound with no picture plays
  on in the background until it is stopped; it belongs to the mixer, not to
  the scene's interpreter.
- **One core mixes them**, portable C every host compiles
  (`audio/fos_mix.c`): the levels, a 10-band equalizer and a balance a
  source, and what is heard of it for a meter, a spectrum and a wave.
- A frame also has a **list of inputs** (microphones), each
  `{id, kind, name, present}`, one rule for which one hears
  (`fos_input_route`), one gain, and one **microphone off** switch that
  nothing gets past ("Inputs"). A scene records with `frameos.record`, a red
  permission, and the frame draws its recording mark while it does
  ("Recording").

## Outputs

| kind | what it is | where | id |
|---|---|---|---|
| `buzzer` | a buzzer on a PWM pin: one pitch at a time, and on the reTerminal Sticky speech and music too ("Playing on a buzzer") | ESP32 (`buzzer_pin`) | `buzzer` |
| `speaker` | a codec's DAC and amplifier (ES8311) | ESP32 PhotoPainter, 13.3E6, RLCD-4.2, AMOLED 1.75 and 2.06, ESP-Mosaico | `speaker` |
| `hdmi` | a monitor's or TV's speakers over HDMI | Pi (`vc4hdmi0`, `vc4hdmi1` under KMS; `b1`, `b2`, the firmware's, on a Buildroot Pi 0 to 4) | `alsa:vc4hdmi0` |
| `headphones` | the Pi's 3.5 mm jack (PWM audio) | Pi 1 to 4 (`dtparam=audio=on`) | `alsa:Headphones` |
| `i2s` | a DAC or amplifier HAT on the I2S pins | Pi with its overlay | `alsa:<card id>` |
| `usb` | a USB sound card or speaker | Pi | `alsa:<card id>` |
| `bluetooth` | a paired speaker (later) | Pi, ESP32-S31 (later) | `bt:<address>` |
| `android` | Android's media audio, wherever Android plays it (its name the route: "Speaker", "Bluetooth: ...") | Android frame | `android` |
| `browser` | the page's Web Audio | the browser preview, the playground | `browser` |

- **The id is stable**: on a Pi it is ALSA's card id (`/proc/asound/cards`,
  the name in brackets), not its number, which moves when a USB card comes
  first at a boot. The name is what a person reads ("HDMI 1", "Headphone
  jack", the card's own name for a HAT or a USB card).
- **Present** is whether it can be heard now. A Pi's HDMI is present while
  something is plugged into that port (its DRM connector's `status`,
  `/sys/class/drm/card*-HDMI-A-<n>/status`, `connected`: `vc4hdmi0` is
  HDMI-A-1); whether that monitor has speakers is not read yet (its ELD,
  later), so a monitor without them is a present output that stays silent.
  A Pi without KMS (Buildroot's Pi 0 to 4 images) has no connector to ask:
  its HDMI is present but unsure, and the automatic route puts it after the
  jack. A HAT and a USB card are present while their card is there; the jack
  is always present (it has no detect). An output that would not open is
  taken as gone for 30 s, so the sound falls back rather than going nowhere.
  An output that was chosen and is gone stays on the list, not present, so a
  person sees what the frame waits for.
- **How a host says so.** To the planes: `hardware.soundOutputs` in the hello
  and the state (each output with `media: true` / `feedback: true` where that
  kind goes now), `hardware.volume`, `hardware.muted`, and on Linux
  `hardware.soundRoute` (the choices). To a
  scene: `app.frame.sound` (below). To a backend: the same facts in a
  `sound:outputs` log line at start and whenever the list changes (it learns a
  Linux frame's other facts the same way).
- A Pi's list is read again every 5 s while anything sounds, at the start of
  every sound, and every 10 s by the runner (a few small files), which says
  a `sound:outputs` line when it moved, so an HDMI monitor plugged in or a
  USB card pulled is seen within seconds.

## Where sounds go

Two kinds, not one and not more:

- **One choice for everything** fails the frame that has both a buzzer and a
  speaker that should do different work: the taps on the buzzer and a film on
  the TV. On a Pi with a TV on HDMI and a small speaker on the jack, a
  reminder's chime belongs on the small speaker, near the frame, and the film
  on the TV.
- **A choice per sound** (per scene, per tone) is more than anyone sets, and
  it moves the choice into scenes, which should not decide where a frame's
  sound goes.
- **Two** covers what differs: signals are short, near the frame and fine on
  a piezo; media needs a speaker that plays a waveform. A spoken voice reply
  (later) is media: it needs a speaker.

The settings (both planes, the frame page, the phone apps):

`sound_route`, one setting of two fields (one key, so the Linux-only part of
the contract grows by one):

| field | what | default |
|---|---|---|
| `media` | the output id media plays on | "" automatic |
| `feedback` | the output id signals sound on | "" automatic |

**The rule** (`fos_sound_route`, one C function, host-tested):

1. The chosen output, when it is on the list and present.
2. Else the automatic one for the kind, among the present outputs:
   - `feedback`: the buzzer, then the codec's speaker, then what media gets
     (with media's choice), but never a Bluetooth speaker of itself: a tap's
     click there comes late (then the next output media would take).
   - `media`: a Bluetooth speaker (later), the codec's speaker, a USB card,
     an I2S HAT, HDMI with a monitor, the jack, HDMI that cannot tell, the
     Android frame, the browser, in that order (what a person added beats
     what the board came with; the jack has no detect).
3. Else none: the sound is not heard, and nothing fails (`frameos.tone()`
   answers false, a video plays without its soundtrack).

The rule runs when a sound starts and whenever the list changes, so a sound
on the fallback moves back to the chosen output when it returns (an HDMI TV
switched on again, a USB card put back, later a Bluetooth speaker in range),
mid-film. The player's clock does not care which output plays it.

An ESP32 board has one output that sounds (its buzzer or its codec's
speaker; the status LED follows the notes but is no sound), so there is
nothing to choose: it reports that one and the two keys are Linux's
(`parity` in the contract says so). A board with both a buzzer and a speaker
would take `sound_route` as a row in its settings store.

## One volume, one mute

- `volume`, 0 to 100, default **100**: an update changes nothing a person
  hears. 100 is the source as it was made (a PCM sample unchanged, the buzzer
  at half duty as before); the output's own level (a TV's, an amplifier's,
  ALSA's mixer) is where loudness is set once. FrameOS never writes a
  hardware mixer in this slice: what the image or the owner set stays.
- `muted`, default false: nothing is heard; the level is kept for the unmute.
  The status LED still lights with the notes (it is not a sound).
- **One for the frame, not one per output.** "Turn it down" means the frame,
  and a knob, a schedule or a voice says it without naming an output. A
  per-output trim (the TV always louder than the jack) is a later field the
  frame keeps for itself, under the one volume.
- **The curve** is cubic, `gain = (volume / 100)^3` (`fos_volume_gain_q16`,
  the same on every host: 50 is -18 dB, 20 is -42 dB). A buzzer has no
  sample to scale: its PWM duty is the one whose fundamental has that gain
  (`fos_volume_duty`: `asin(gain) / pi`, half duty at 100).
- **Everything obeys it**: a scene's tones, the tap and click sounds, the
  loading chirp, the voice chat's cues, a video's soundtrack, an audio
  source, later a spoken reply. On the ESP32 that is `fos_buzzer.c` (duty)
  and `fos_codec.c` (the tone ring's amplitude); on a Pi it is the mixer's
  last step; in the browser the preview's gain node.
- **Tap and click sounds** (`click_sounds`) stay what they are: the switch
  for the press sounds alone (silent or normal). Mute is above them and above
  everything. A frame can be loud for a film and silent to the touch.
- A scene's share multiplies: `frameos.video(..., {volume: 0.5})` at frame
  volume 60 plays at `gain(60) * 0.5`. A scene can make itself quieter,
  never louder than the frame.

Where it lives:

| place | volume | muted |
|---|---|---|
| contract (`docs/cloud-frames-contract.json`) | `volume` | `muted` |
| ESP32 (settings store row, NVS) | `volume` (`vol`) | `muted` (`muted`) |
| Linux frame.json | `deviceConfig.volume` | `deviceConfig.muted` |
| backend row | `device_config.volume` | `device_config.muted` |
| cloud | the contract settings mirror | |
| SPA, phone apps | Frame settings, "Sound" | |
| on the frame | the frame page's Sounds section: a bar, live as the finger moves, and a Mute switch | |

`sound_route` goes the same ways, Linux only (frame.json
`deviceConfig.soundRoute`).

A backend keeps them in `device_config` beside `cpuMode`, `brightness` and
`clickSounds`, as it keeps every device setting a deploy carries
(`app/utils/sound.py`), and sends an ESP32 `volume` and `muted` off its
settings pull and over the USB console. What a frame reports of its outputs
is no setting: a `sound:outputs` line is kept in the row's `sound` column
(`{outputs, route, at}`), which no deploy sends back and no settings write
touches. The cloud keeps the same report as `hardware.soundOutputs`. The
Pi's frame.json keeps the settings in `deviceConfig`, where a cloud push of
`cpu_mode` lands too (`server/api.nim`), and none of the three restarts the
runtime: a reload applies them.

**Set on the frame, adopted by the plane**, like the rotation: the frame page,
a key bound to a volume command or a schedule changes the frame's own value,
which it keeps (frame.json, NVS) and says in one line, `{"event":
"sound:volume", "volume": 40, "muted": false, "origin": "eventMap"}`, and a
route chosen on a Pi's frame page in another, `{"event": "sound:route",
"soundRoute": {"media": "alsa:Headphones", "feedback": ""}, "origin":
"panel"}`. A backend adopts both into the row's `device_config` and its
deploy baseline (`sound_log_changes`, `frame_settings_adopt.py`); the cloud
follows `hardware.volume`, `hardware.muted` and `hardware.soundRoute` in the
state the frame sends after (`settingsWithReported`). A plane's own push is
no news and logs nothing of the kind.

## Commands

Device commands in `docs/events-contract.json`, carried out by the host,
never delivered to a scene:

| event | payload | does |
|---|---|---|
| `volumeUp` | `step` (1 to 100, default 10) | the volume up by a step, and unmuted |
| `volumeDown` | `step` | down by a step, to 0 at least (0 is not mute) |
| `setVolume` | `volume` (0 to 100), `muted` (true, false) | either or both; mute and unmute are this |
| `toggleMute` | | muted when it is not, unmuted when it is |

- **Who may send them**: the frame's event map (a key, a knob, a gesture), a
  schedule, the HTTP API (a backend's event route and Home Assistant), the
  frame page (`panel`) and the system. A plane changes the volume as the
  `volume` and `muted` settings (the cloud's `set_settings`, a backend's
  deploy of `device_config`), which the MCP's `frame_settings_update` and the
  phone apps go through too: `scene_event` refuses every device command, and
  stays so. **Not a scene**: a store scene that
  could turn the frame up could wake a bedroom. A scene sets its own share.
- After a change the frame sounds one short signal at the new level on the
  feedback output (unless muted, or on a board whose tap and click sounds are
  silent), so a person turning it hears how loud it is now.
- **A knob is never taken from a scene.** No preset's map binds a volume
  command, and the button standard (docs/buttons.md) is unchanged: every key
  plays its five roles as before. A frame-map rule that binds a knob or a key
  to `volumeUp` takes it from every scene, which is the owner's choice and
  says so in the Button actions dialog. A media scene that wants the knob for
  its own volume or seek keeps hearing it, and turns its own share: the frame
  volume stays the owner's. Binding the volume by default to keys the
  standard already uses (Next and Prev held walk the scenes) would take a
  role away from every board for a sound most boards do not make: not done.
- **Quiet hours** are two schedule rows already: `setVolume {muted: true}` at
  22:00 and `setVolume {muted: false}` at 07:00. The Schedule panel has the
  entry for it, "Set the volume": Mute, Unmute or a level, a new one at 22:00
  on Mute, never a scene change. A Quiet hours setting with its own words is
  later.
- **Button actions** (both planes, the phone apps) offer Volume up, Volume
  down, Set volume (a whole percent, 50 to start) and Mute on/off where the
  frame makes sounds; a rule with a `step`, or a mute beside a volume, is the
  owner's own and kept as written (`docs/button-map-fixtures.json`).

### Volume keys on a board rendered on the server

On an ESP32 whose scenes its plane renders (docs/server-rendering.md) the
dispatcher is the plane's: a key's `gpio` edges are relayed, and the plane
makes the press and runs the frame's map. A volume key would go there and
back to change the board's own volume, and do nothing without a network, so
the board keeps such a key:

- A key is a volume key when the first rule of the frame's map that matches
  the `button` its press or long press makes emits `volumeUp`,
  `volumeDown`, `setVolume` or `toggleMute` (`fos_voice_binding_volume`,
  host-tested beside the voice keys: values compared in their string form,
  as `event_map.nim` compares them). The board knows the key's label, role,
  pin and the action; a rule that names anything else (a role the board does
  not give the key, `durationMs`) leaves the key to the plane, and so does a
  key whose double or triple press a rule binds (its press waits for a
  second there).
- Its down waits on the board (`fos_buttons.c`); at its up the board takes
  the press (or the long press, held `longPressMs`) as the map says: logged
  `event:mapped` (scope `frame`, the rule's index and `as`) and dispatched
  from the origin `eventMap`, so it is kept, logged and heard as any
  `volumeUp` is. When the map says something else for that action, the down
  and the up go to the plane as they came, stamped, and make the same press
  there. Another key down at the same time (Back, the lock), a voice hold
  or a locked screen: the plane's.
- The crown's detents and the toggle key (presses the board makes whole)
  go the same way.
- A board that renders its own scenes needs none of this: its dispatcher
  runs the map.

## A scene's API

Kept small, one native for the player (`jsVideo`, as before):

- **`frameos.video(key, {..., volume, muted})`**: the soundtrack plays with
  the picture, at the frame's volume times `volume` (0 to 1, default 1);
  `muted: true` plays the picture alone and starts no sound at all. A scene
  that says neither plays its sound: every video scene written before this
  plays its soundtrack with no change. What it returns says `audio` (true
  while its sound plays: the source has a sound and the frame has a media
  output).
- **`frameos.audio(key, {src, storage, loop, paused, start, background, stopAt, volume, muted, eq, balance, bars, wave, headers})`**:
  a sound with no picture (an internet radio, a podcast, an alarm sound): the
  same sources and the same network guard as a video. It returns
  `{ __frameosType: "audio", id, audio, source, src, state, time, duration,
  live, volume, muted, audible, background, stopAt, mixer, meta, bars, wave,
  peak, error }` and draws nothing (`audible`: an output takes it). It is a source
  of the mixer, `<scene id>/<key>`, and plays in the background by default
  ("Background play"); `background: false` pauses it while its scene does
  not show, as 2026.12.7 did. Called with the key alone it is what plays
  under that key. A sibling, not a video with no picture: an author looking
  for a radio looks for `audio`, and an image ref that is never an image is
  a trap (an `<img>` of it draws nothing, silently). `seekVideo` and
  `releaseVideo` take it too: they act on the app's player of that key,
  whichever it is. 4 at most an app, as for videos.
- **`eq`, `balance`, `bars`, `wave`** on both calls ("Equalizer, balance and
  what is heard"); **`meta`** in what both return ("What a sound says of
  itself").
- **`frameos.record(key, {...})` and `frameos.stopRecord(key)`**: a
  recording into the frame's assets, under the red permission `microphone`
  ("Recording").
- **`frameos.tone()`** plays on a Pi now: the same notes as a triangle wave
  (the browser preview's) on the feedback output, at the frame's volume.
  `app.frame.tone` is true there when a feedback output is present.
- **`app.frame.video`**: true where `frameos.video` plays (a Linux frame
  with ffmpeg), false on an ESP32, in the preview, on an Android frame and
  on a Pi without ffmpeg. A scene asks it before it offers a film, never an
  error's words. `frameos.audio` plays where `app.frame.sound?.media` names
  an output: a Pi with ffmpeg, the browser ("The browser") and an Android
  frame ("The Android frame").
- **`app.frame.sound`**: `{ volume, muted, feedback, media, record,
  microphoneOff, sources }`, the frame's volume and mute, the KIND of output
  each kind of sound goes to now (`buzzer`, `speaker`, `hdmi`, `headphones`,
  `i2s`, `usb`, `browser`, "" where none), the kind of input a recording
  hears with (`usb`, `i2s`, `pdm`, `codec`; "" none or the microphone off),
  and the mixer's sources now: `{source, scene, key, kind, state,
  background, volume, muted, output, label, stopAt, peak, meta}` each, `kind` one of `audio`,
  `video`, `feedback`, `record`, `volume` and `muted` the owner's level for
  it, `meta` its title, artist, stream title and station name where it has
  them. Never a source's `src`: a URL may hold a token. Undefined on a
  runtime before it. A scene asks `app.frame.sound?.media` before it offers
  a soundtrack, and a player lists what plays in the background from
  `sources`. Read when read: a volume changed while a scene shows is the
  next read's.
- **A need, not a permission.** Sound reaches nothing of the owner's (no
  data, no network, no device but the speaker), and the frame's volume, mute
  and outputs are the owner's ceiling, so there is nothing to grant. What
  matters is whether a frame can play it: `sound` is a store need
  (`utils/sceneNeeds.ts`: a call to `frameos.audio`), "Plays sound: a
  frame with a speaker", left out of the store of an ESP32 with no codec's
  speaker (`without=sound`, from `app.frame.sound.media`). A video's
  soundtrack adds no need: a video plays without it.

## The mixer

Every sound that plays is a **source**: a scene's `frameos.audio` (kind
`audio`), a video's soundtrack (`video`), the frame's own signals, its taps,
keys, cues and a scene's tones (`feedback`, one source for all of them), and
a recording, which is heard nowhere but has a meter (`record`). The frame
lists them (`app.frame.sound.sources`, the frame page's Sounds section), and
each has its own level.

- **A source's key is stable**: `<scene id>/<key>` for a scene's sound (the
  key its app named), `feedback` for the frame's. The owner's level for it
  (0 to 100, and a mute) is kept by that key, so a radio comes back at the
  level it had, after a restart too: a Linux frame keeps the last 64 keys
  heard in `state/sound_sources.json`, an ESP32 in NVS.
- **How loud** is the frame's volume, times the owner's level for the source
  (the same curve, `fos_volume_gain_q16`), times the app's share (`volume`,
  0 to 1): `fos_mix_gain`. The frame's mute, the owner's mute of the source
  and the app's `muted` each silence it. No app sets the owner's level or
  another source's.
- **The frame page's Sounds section** lists them under **Playing now**,
  right under the frame's Volume and Mute (shown once anything but the
  frame's own signals plays): each by its scene's name (and its key, where
  that scene plays more than one), what it plays (a radio's song as it
  changes, else a file's artist and title, else its `label`: a file's name,
  a radio's host) and, on a line of its own, when it stops by itself, with a bar of its own, Mute and,
  for a background source, Stop. A host hands them over as `soundSources` (the
  same objects as `app.frame.sound.sources`) and takes `sourceLevel:
  {source, volume, muted, live}` (a bar being dragged is `live`: set, not
  kept) and `stopSource: "<key>"` (docs/scene-settings.md).
- **Stop** on the frame page ends a background source now. It stays stopped
  for its scene's calls with the same `src` (state `stopped`, so the app
  shows it stopped), and starts again when the app asks anew: another `src`,
  or `seekVideo` on its ref (a player's Play; 0 for a radio).
- **The core is one file of portable C**, `frameos/src/frameos/audio/fos_mix.c`
  (header `fos_mix.h`): no allocation, no threads, no I/O, no ALSA, no
  FreeRTOS. The host owns the memory (one `fos_mix_t`, each source's ring and
  history), takes its lock round each call, writes each source's PCM in
  (`fos_mix_write`, at the source's own rate: the core resamples) and takes
  each output's mix out (`fos_mix_take`, an ALSA period, an I2S buffer). The
  Linux engine (`fos_audio_linux.c`) is its first host and the ESP32's
  player its second. 12 sources at once, the feedback included.

### Background play

A sound with no picture is the frame's once it plays, not its scene's.

- `frameos.audio` plays on when its scene is switched away from, when its
  window loses the focus, and when its scene's interpreter goes (an ESP32 lets
  interpreters go; a Pi when memory is short). It stops at `releaseVideo`, at
  a new `src`, at its end (without `loop`), at Stop on the frame page, and
  when its scene leaves the frame (removed, or a new set without it).
- **Its scene finds it again by key**: the host keeps the playing source
  under `<scene id>/<key>`, and the app's next `frameos.audio(key, ...)` in
  any interpreter is that source (the same `src` goes on where it is). With
  the key alone (`frameos.audio(key)`) it is what plays, or `id` 0 and state
  `stopped`: a player shows the radio that plays when its scene comes back
  without starting one.
- `background: false` ties it to its scene: it pauses while its scene does
  not show and goes on when it does (2026.12.7's only way).
- **A video's soundtrack is never in the background**: it plays only while
  its picture is drawn (a picture of a film nobody sees is no radio).
- At most 8 sources of scenes play at once on a frame; a ninth stops the
  background one started first.

### A stop time

A sleep timer, an alarm that rings for ten minutes: `stopAt`, the time it
ends, in milliseconds since 1970 (`Date.now() + 30 * 60e3`).

- **The host keeps it, not the app.** The mixer ends the source at that time
  whether its scene shows or not and whether its interpreter is alive or not,
  faded out over the 2 s before it (`STOP_FADE_MS`, `fos_mix_fade`). Then it
  is `stopped`, as after Stop on the frame page: the same `src` stays
  stopped, and `seekVideo` or another `src` starts it again.
- **A time, not a length** (`stopAt`, never a `stopAfter` of seconds):
  options apply on every call, so a length would start again at every render
  and never come; a time is the same on every call, in any interpreter, and
  across a restart of the scene. A time already gone stops it at once.
- **Left out, it stays as it is; `null` or `0` clears it.** A scene that
  finds its radio again with the key alone, or calls without it, does not
  cancel a timer someone set.
- It is in the ref (`stopAt`, null when none) and in `app.frame.sound.sources`,
  so the frame page says "Stops 21:30" beside the source, and a player its
  own countdown.

### Equalizer, balance and what is heard

For the music players (a Winamp, a radio), the same options on
`frameos.audio` and `frameos.video`:

- **`eq: {preamp, bands}`**: Winamp's ten bands (60, 170, 310, 600 Hz, 1, 3,
  6, 12, 14, 16 kHz), each -12 to 12 dB, and a preamp in dB before them. A
  band is a peaking filter (a biquad, Q about 1.4) in the core; a flat one is
  not run. Changed at once; the filters keep their state, so a change does
  not click.
- **`balance`**: -1 the left alone, 0 both, 1 the right alone (the other side
  turned down, never panned across).
- **`bars: n`** (up to 75) asks for the spectrum of what is heard now, `n`
  bars from 40 Hz to 16 kHz on a log scale, 0 to 1 (a 512-point FFT of the
  source's history); **`wave: n`** (up to 576) for its wave, -1 to 1, and
  `peak` (each channel, 0 to 1) for a meter. They are what the speaker plays
  now (what the device still holds is taken off), before the frame's volume:
  a quiet frame still shows the music. One analysis is a few hundred
  microseconds on a Pi Zero, so a player that draws 25 times a second asks
  25 times.

### What a sound says of itself

`meta` in what `frameos.audio` returns, where the source says it: a file's
tags (ID3, Vorbis comments, MP4: `title`, `artist`, `album`, `genre`,
`date`, `track`), a radio's `name` and `genre` (icy-name, icy-genre) and its
current song (`stream`, the ICY `StreamTitle`, as it changes), and the
`codec`, `bitrate` (kbit/s), `rate` and `channels`. `duration` is on the ref
as before. `frameos.video` has its file's `title` and `artist` (ffprobe's
format tags, read with its probe).

- On a Pi a sound's ffmpeg logs with `-loglevel level+verbose`, every line
  tagged with its level, and one C reader (`fos_sound_log_line`,
  `fos_sound_rules.c`, host-tested) takes the tags, codec, rate and channels
  off the "[info]" dump of its input (its first sound stream's tags fill
  what the input left empty: an Ogg file's), a radio's song off the http
  reader's "[verbose] Metadata update for StreamTitle" (said at each
  metadata block, every few seconds), and its reason for failing off the
  "[error]" and "[fatal]" lines (the first fatal one, else the last error).
  Nothing is downloaded or parsed twice.
- A sound with no tags has no `meta`.
- Its source in `app.frame.sound.sources` has the `title`, `artist`,
  `stream` and `name` of it (never its src), and the frame page's Sounds
  says under each source a radio's song as it changes, else a file's
  artist and title, else its name.

### One read

A video's source is read once (`video/player.nim`): the ffmpeg that reads it
for its picture writes its sound too, decoded to PCM (`-map 0:a:0 -ac 2 -ar
48000 -f s16le`) into a second pipe the runtime gives it (`pipe:<fd>`,
`utils/process.nim` `childPipe` and `passFd`, under the spawn lock). A URL is
downloaded once, a camera is one session.

- **The VideoCore's launches** (the ISP and the zero-copy plane: ffmpeg only
  demuxes, `-c:v copy -f h264`) gain the sound's output and nothing else,
  and read the picture's packets up to 8 MB ahead of the decoder, not 1 MB,
  whatever its frames wait for.
- **Every other launch** is two ffmpegs: one reads the source (`-ss X
  -copyts -start_at_zero`, the picture's packets as they are, in NUT, the
  source's own times), the other decodes them from its stdin (`-copyts -f
  nut -i pipe:0`, `fps=…:start_time=X`), and a relay in the runtime
  (`video/fos_relay.c`, a thread, a buffer of 1 MB doubled up to 8 MB as it
  fills) holds the packets between the two. The decoder's frames waiting for
  a render never stop the reading ffmpeg, so a file whose sound lies seconds
  after its picture (a Matroska cluster) never stops the sound. The sound
  starts at X to the sample, and so does the picture: its frames before X
  (from the keyframe before) are dropped by the filter.
- Each launch hands its sound to the mixer **paused** (`adoptSound`,
  `fos_audio_player_adopt`), from the reader thread; the render thread takes
  it at its next look (`takeSound`) and lets it play with its picture. A
  launch's sound and picture start at the same place, so the A/V rule
  ("A video's soundtrack") rarely has more than a few frames to do.
- **The pipe is read to its end**, whatever the sound does: ffmpeg fails
  with all its outputs on a broken one, the picture too. A sound stopped,
  closed by a newer one under its key, or that the mixer had no room for
  (`drain_detached`) is read and dropped.
- **Muted**, a launch carries no sound (no audio decoded at all). A video
  unmuted while it plays starts its launch again where it is, with its
  sound: a moment's pause of the picture.
- A source with no sound (ffprobe lists none: `ProbeResult.audio`) is one
  ffmpeg as before.

Turned down:

- **One ffmpeg decoding the picture and writing the PCM**: a ring full of
  pictures stops ffmpeg, and with it the sound, whenever the file's sound
  comes later than its picture. Packets read ahead are small; decoded
  pictures are not.
- **The sound behind its own pipe size alone** (no relay, a big pipe): a
  pipe holds 1 MB on Linux at most without root, a second of 1080p.

Known: a looped file started part way in (`-ss` with `-stream_loop`) drops a
second or two of picture at its first seam, in ffmpeg's own timing, with or
without one read; the A/V rule moves the sound to it.

## Inputs

What a frame hears through, beside what it sounds through.

| kind | what it is | where | id |
| --- | --- | --- | --- |
| `pdm` | a PDM microphone | ESP32: the reTerminals, the Sticky, the CrowPanels (`fos_mic.c`) | `pdm` |
| `codec` | a codec's ADC: an ES7210, an ES8311's own | ESP32: the Waveshare boards, the ESP-Mosaico (`fos_codec.c`) | `codec` |
| `usb` | a USB microphone, a webcam's | a Pi (ALSA capture) | `alsa:<card id>` |
| `i2s` | a microphone HAT on the I2S pins | a Pi (ALSA capture) | `alsa:<card id>` |
| `browser` | the computer's microphone, through the page | the browser's preview ("The browser") | `browser` |
| `bluetooth` | a headset (HFP) | later | |
| `android` | the Android frame's (it needs `RECORD_AUDIO`) | later | |

- A Pi lists every ALSA card with a capture device (`/proc/asound/pcm`,
  "capture 1"), with the same `dlopen` of libasound as the outputs: none, no
  inputs. An ESP32 lists the one its board has.
- **Which input hears** is one rule, `fos_input_route` (`fos_sound_rules.c`),
  for each use: `record` (a scene's recording) and `voice` (the voice chat).
  The chosen one (`sound_route.record`, `sound_route.voice`: an input's id,
  "" automatic) when present, else a USB microphone, an I2S HAT, a codec, a
  PDM microphone: what a person added beats what the board came with.
- **One gain** (`input_gain`, -12 to 24 dB, default 0), after the board's own,
  for every use.
- **Microphone off** (`microphone_off`, both profiles, default off): nothing
  on the frame hears anything, no voice chat and no recording; a recording
  that runs ends, its file whole. It is the switch over the voice chat's own
  (`voice_chat`, an ESP32's): microphone off means no voice chat and no
  recording, voice chat off means no voice chat. Set on the frame page, from
  either plane and the phone apps; reported as `hardware.microphoneOff`.
- The frame page's Sounds section has them as a group of their own, last:
  the switch **Microphone** (on while it works: the host's `microphoneOff`
  turned round), the gain (-12 to +24 dB in 6 dB steps) and, where there is
  more than one input, **Records with**
  (Automatic saying the one that records now). It opens no microphone of its
  own: a recording that runs is listed under **Playing now** as "Recording",
  and its meter is the scene's (`bars`, `peak`). A meter on the page would
  be a microphone open with nobody recording, under the mark, for a level
  nobody asked for.

### Recording

`frameos.record(key, {to, storage, format, rate, channels, maxSeconds, paused, bars, wave})`
records from the frame's input into a file in its assets, and the Assets
panel lists it like any other file.

- It starts at the first call and goes on while the app calls it every
  render, with the options as they are now (`paused` holds it). It ends at
  `frameos.stopRecord(key)` (the file is whole when that returns), at
  `maxSeconds` (300 by default, 3600 at most), when its scene stops showing,
  when the microphone is turned off, and when the frame's storage is full. A
  recording is never in the background.
- **The format rule: WAV is what every host makes and plays.** `format:
  "wav"` (the default) is 16-bit PCM WAV on a Pi and IMA ADPCM WAV on an
  ESP32 (a quarter of the bytes: an SD card's write speed and room), and the
  ref says which (`wav`, `wav-adpcm`). ffmpeg plays both on a Pi, the
  ESP32's player plays both, a browser plays PCM. `opus` (Ogg Opus) and `m4a`
  (AAC) are a Pi's (ffmpeg encodes them): a host that cannot make one writes
  WAV and the ref's `format` and `to` say so. 16 kHz mono by default
  (speech), 8 to 48 kHz. The header: `audio/fos_wav.h`, one writer for every
  host.
- **Where it goes**: `to` is a path in the assets, its extension the
  format's; left out, `recordings/<key> <date> <time>.wav`, and on an
  ESP32's internal storage, whose names are 28 bytes at most,
  `recordings/YYMMDD-HHMMSS.wav` (a `to` longer than that is refused at
  the start, with the reason). A recording under
  `recordings/` needs only `microphone`; anywhere else needs `assets-write`
  too.
- It returns `{ __frameosType: "recording", id, record, to, storage, format,
  state, time, bytes, input, bars, wave, peak, error }`, with `bars`, `wave`
  and `peak` for a meter as for a sound; it is a source of kind `record` while
  it runs.
- One microphone, one listener: while the voice chat listens a recording
  waits (state `starting`), and while a scene records the voice key is
  declined.

### Privacy

Sound out reaches nothing of the owner's; a microphone does. So:

- **`microphone` is a red permission** (`utils/sceneAccess.ts`, detected on
  save from `frameos.record(` / `frameos.stopRecord(`, the permission column
  of docs/frameos-api.json, the generator refuses a mismatch). An app
  without it gets `id` 0 and state `error`.
- **The frame's own store says it** like the other red tags ("This scene can
  record sound", over its Install), and `microphone` is a store need
  beside `sound` (`utils/sceneNeeds.ts`, both planes' filters: a frame with
  no input is not offered such a scene).
- **The recording mark**: while anything hears (a recording, the voice chat
  listening), the runtime
  draws a red dot in a white ring in the picture's top right (on a round
  panel, whose corner is off the glass, on the diagonal toward it, a dot's
  radius in from the rim: `recordingMarkAt`), after the
  scene's render is stored (so no snapshot or image route has it) and over
  everything, where no scene can cover or hide it, and lights the LED on a
  board with one. A Pi's runner draws it on every pass while `recording()`
  says so, and a recording that ends between passes asks for a render, which
  takes it away (`drawRecordingMark`, `recordingMarkDrawn` in runner.nim).
  The browser's preview draws it the same way on the copy of the picture it
  hands the page (`frameos_wasm_buffer`), never into the canvas a board
  keeps between renders, and renders again when a recording ends; the
  painting is one proc for both (`recording_mark.nim`), the browser's own
  sign that a page listens besides. An ESP32 draws the same mark, the same size and place, into the packed
  panel buffer after the snapshot is copied (`fos_panel_draw_record_mark`,
  `record_mark_begin` in fos_client.c, beside the local network access
  code), red where the panel has a red (an LCD, the 7-color and Spectra 6
  palettes, a red accent plane) and black elsewhere, and puts it away before
  anything reads the buffer as an image. It is drawn while the microphone is
  open (`fos_mic_active`: a scene's recording, the voice chat's hold, the
  console's `mic`), and whoever opens or shuts it says so
  (`fos_client_hearing_changed`). What the panel does then is one rule,
  `fos_record_mark_step` (`fos_panel_draw.c`, host-tested): an LCD or an
  e-paper that updates partially puts the last image up again with the mark,
  or without it, at once; an e-paper that refreshes whole and slowly (the
  PhotoPainter's 7-color, a Spectra 6, the E1002) gets no refresh for the
  mark alone: it comes with the next render the scene makes, and the LED says
  the microphone is on meanwhile. Once such a glass shows it, one render
  takes it off when the microphone shuts, and a frame never goes to deep
  sleep with it on the glass.
- Nothing hears while the microphone is off, and nothing a scene can do
  turns it on.

### The voice key and a recording scene

The voice key stays the voice chat's (docs/buttons.md): a recording scene
starts and stops with a tap, its own keys, or the Action key's press, never
its hold. While it records, holding the voice key is declined with the dull
cue. An owner who wants a key's hold to record maps it in the scene's "Map
buttons" on a key the frame's map leaves free.

## Linux

### ALSA in the images

- **Buildroot**: `alsa-lib` (the library the runtime opens), `alsa-utils`'
  `aplay` and `amixer` (to check a frame by hand and for the bench; not
  `alsamixer`, which pulls in ncurses), the kernel's USB sound
  (`CONFIG_SND_USB_AUDIO`) on every image and bcm2835's
  (`CONFIG_SND_BCM2835`) on a Pi 0 to 4's, with `dtparam=audio=on` in their
  `config.txt` for the jack and the firmware's HDMI sound
  (`backend/app/tasks/buildroot_image.py`, `buildroot_platforms.py`). Those
  images have no KMS overlay, so their HDMI card is bcm2835's (`b1`, `b2`,
  no connector to ask: "Outputs"); a Pi 5's HDMI sound is vc4's, from its
  KMS overlay. A HAT needs its overlay (`dtoverlay=hifiberry-dac`,
  `iqaudio-dacplus`, `max98357a`): a hardware preset's `config.txt` lines,
  as a display's are, when there is one; until then the owner adds it on
  the boot partition. Cost: alsa-lib about 1 MB on the image, alsa-utils'
  two programs 0.3 MB. The base images take the packages at the next
  release's base-image build.
- **Raspberry Pi OS** has `libasound2` already, and `alsa-utils` on the
  desktop image. A backend's deploy installs `ffmpeg` when a scene plays video
  or calls `frameos.audio` (`_scenes_use_ffmpeg`), which brings libasound
  with it. A cloud-managed Pi OS frame needs `sudo apt install ffmpeg`, as
  for video.
- **No library at link time.** The runtime opens `libasound.so.2` with
  `dlopen` when a sound first needs it (`fos_audio_linux.c`): a frame
  without it runs, lists no output and answers every sound "not heard". No
  new dependency for the release binary, the wasm build or the Android frame.

### One mixer, in the runtime

`frameos/src/frameos/audio/fos_audio_linux.c`, in C (docs/greenfield.md:
a new native subsystem with no untrusted input is C), its rules in
`fos_sound_rules.c` and `fos_volume.c`:

- **A stream** is one sound: a scene's tone, a video's soundtrack, an audio
  source. It has a kind, a share (gain), a pause, and a ring of PCM: 48 kHz,
  16-bit, stereo, 2 s at most (384 KB). Its producer writes into it and
  blocks when it is full; the mixer takes from it.
- **An output in use is a thread** that opens the device
  (`default:CARD=<id>`, so ALSA's own config converts for HDMI's IEC958 and a
  HAT's rate) before it takes anything from a stream, mixes every stream
  routed to it, scales by the frame's volume, clips, and writes 10 ms at a
  time. ALSA's blocking write paces it. Four at most. No `dmix`: the runtime
  is the only thing that sounds, and one mixer in the runtime knows each
  stream's position, which a video needs.
- **Quiet for 3 s, the device closes**: a TV's amplifier sleeps, another
  program may use the card, and the next sound opens it again (about 50 ms).
- **What a stream has been heard to** is the frames the mixer took less what
  the device still holds (`snd_pcm_delay`), so a stream's clock is what came
  out of the speaker, a Bluetooth speaker's delay included later.
- An underrun (the mixer late, a busy core) is ALSA's `-EPIPE`, recovered with
  `snd_pcm_recover` and counted in the log once a minute at most.

### A video's soundtrack

The picture keeps the clock it had before it had sound, and the sound is
moved to it (`video/soundtrack.nim`, the rule `fos_av_look` in
`fos_sound_rules.c`, host-tested).

- **Its sound comes from its picture's launch** ("One read" above): a media
  stream of the mixer (`fos_audio_player_adopt`: a thread of the mixer's
  module reads the pipe; no Nim, no ref), taken by the render thread at its
  first look after the launch, from the launch's start.
- **Kept together** after each take of the picture: where the sound is heard
  (`heard`: what the mixer took, less what the device still holds,
  `snd_pcm_delay`) against the picture's time plus half a frame. More than
  0.2 s twice running, it is held back (ahead) or skipped forward (behind);
  more than 2 s, all of it at once (the sound has no ffmpeg of its own to
  start again); more than 40 ms on average, it plays 0.5 % slower or faster
  (a resample in the mixer, not heard) until it is within 10 ms. It is looked
  at only while the mixer takes from it freely (no hold or skip pending, a
  take in the last 250 ms). The first look skips the moment between the
  picture's first frame and the sound's release.
- **Pause** pauses the stream with the picture, read at each take; the
  ffmpeg blocks on the sound's full pipe, and the picture is paused too.
- **Seek, a loop, a new size**: a new launch, and its sound with it. A file
  that loops is read with `-stream_loop -1` and compared round its end.
- **Not drawn** (a list over it, another scene): every take renews a
  keep-alive of 2.5 s (longer than a plane's once-a-second take); past it
  the stream is silent, and a scene switched away from pauses it at once.
- **A live source** (a camera, a live stream: no duration): its sound keeps
  at most 0.3 s buffered, as near now as its newest frame.
- **A source with no sound** plays its picture alone. `muted: true` carries
  no sound in its launches, and neither does a frame with no media output.

Turned down:

- **The sound's clock as the master** (the picture's frames due by what was
  heard): the usual way, but it changes every path the picture has (the
  canvas, the ISP, the zero-copy plane, a plane's reader) and their tests,
  to be decided on hardware. Moving the sound to the picture leaves all of
  them as they were, and what it costs (a hold or a skip now and then, a
  0.5 % pitch change while it closes in) is not heard. It can be turned the
  other way later without a change to any scene.
- **ffmpeg writing to ALSA itself** (`-f alsa`, a second output of the same
  child): no live volume (a filter fixed at launch), no clock to take the
  frames by, and two videos would fight for the device. It is the simplest and
  the worst.
- **A second ffmpeg for the sound** (the first version): two downloads of a
  URL, two sessions of a camera. "One read" replaced it.

### What it costs a Pi Zero W

Measured on a laptop (an Apple M-series core, ffmpeg 9.1; a 720p H.264 film
with AAC sound, 50 s of it, as fast as it goes; CPU seconds of every
ffmpeg, three runs), and scaled to a Pi Zero W (one ARM11 core at 1 GHz,
no NEON: 30 to 50 times slower) as an estimate the hardware test plan
checks:

| | laptop | a Zero W's core, estimated |
| --- | --- | --- |
| The sound alone (AAC to 48 kHz PCM) | 0.08 to 0.09 s | 5 to 9 % |
| The VideoCore's demux alone | 0.02 to 0.03 s | 1 to 2 % |
| VideoCore: two reads (demux + the sound's ffmpeg) | 0.13 to 0.14 s | 8 to 13 % |
| VideoCore: one read | 0.10 to 0.11 s | 6 to 11 % |
| Decoding the picture (ffmpeg's own, 800x450) | 5.3 to 5.7 s | far past the core |
| Decoding: two reads / one read (NUT and the relay) | 5.5 to 5.7 / 5.4 to 5.8 s | the same, within the noise |

- **One read saves the second demux and the second process**: 1 to 3 % of a
  Zero W's core and 6 to 10 MB of memory. The sound's own decode stays, the
  cost of having sound at all.
- **The network is what it saves most**: a URL is downloaded once, not
  twice. A 1080p film at 8 Mbit/s was 16 over a Zero W's 2.4 GHz Wi-Fi,
  which carries 20 to 25 on a good day; it is 8 now. A camera is one
  session.
- The relay copies the packets once (a 720p film is 0.3 MB a second) and
  holds what the sound is ahead of the picture, a few seconds at most.
- The mixer: one thread, 10 ms a period, about 1 % of the core for one
  stream (a multiply and a clip a sample). The ring: 384 KB a stream.

### Tones on a Pi

`frameos.tone()` writes its notes as today (`tones.nim`), and the Linux host's
`toneSink` (`sound.nim`) synthesizes them into a feedback stream: a triangle
wave at each pitch (`fos_tone_synth`, the browser's `tones.ts` shape) with
4 ms ramps at each edge, so no note clicks. A new call replaces the notes
sounding, as on a board. A frame with no feedback output answers false, as
before.

## ESP32

- **The volume and the mute**: rows of the settings store, applied to
  everything that sounds: the buzzer's duty (`fos_volume_duty`, 12-bit), the
  codec's tone ring (its amplitude, `fos_volume_gain_q16`), the mixer
  (`fos_mix_frame`), and silence when muted (the LED still follows). The four
  commands in `fos_events.c`, the frame page's bar and switch in
  `fos_frame_settings.c`, the report (`hardware.volume`, `hardware.muted`,
  `hardware.soundOutputs`, `hardware.soundInputs`; a backend gets the last
  two from a `sound:outputs` line at boot).
- **The buzzer boards stay tones, but for the reTerminal Sticky**, whose
  buzzer plays sounds too ("Playing on a buzzer" below). The others' store
  leaves out scenes that need `sound`.

### Playing on a codec board

A board with a codec's speaker (the ES8311 boards: the Waveshare
PhotoPainter, 13.3E6, RLCD 4.2, AMOLED 1.75 and AMOLED 2.06, the ESP-Mosaico) plays
`frameos.audio`: its speaker is the `media` output and
`app.frame.sound.media` says `speaker`.

- **What it plays**: MP3 (MPEG-1, 2 and 2.5 Layer III, any bitrate, mono or
  stereo) through minimp3 (CC0, `components/minimp3`,
  `docs/licenses/minimp3`), and WAV as it is: PCM of 8, 16 or 24 bits and IMA
  ADPCM (what an ESP32 records), 8 to 48 kHz. A file in the assets (the SD
  card, the flash; `storage` as `readAsset` takes it) or an http(s) URL: a
  radio's Icecast or SHOUTcast stream with its ICY titles (`meta.stream`)
  and name (`meta.name`), an ID3 tag's title, artist and album, a `.pls` or
  `.m3u` followed to its stream. AAC and HLS answer an error that says so
  (most radio stations offer MP3 beside their AAC), and so do MP1 and MP2
  (minimp3 is built with Layer III alone: no station of Radio Browser's
  sends either). Not Ogg, FLAC or Opus.
  **AAC is not planned on an ESP32**: MP3 only, the owner's call
  (2026-12-19). A decoder (PV AAC, Apache 2.0) would be about 98 KB of the
  slot with SBR and PS; do not add it.
- **The mixer is the core every host compiles** (`audio/fos_mix.c`): each
  sound a source under `<scene id>/<key>`, the owner's level and mute kept in
  NVS by that key (namespace `fos_sound`), the app's share, balance, the
  equalizer, and the buzzer's notes in the same mix while a sound plays (the
  source `feedback`, a square wave at the note's pitch). The codec has one
  channel: the mix's two are averaged.
- **The tasks.** Each sound has a reader, a task on an internal stack (6 KB
  for a file, 8 KB for a URL: the flash is read with the cache off and
  mbedTLS wants one) that reads its bytes into a ring of its own (64 KB of
  PSRAM, 4 s of a 128 kbps radio). One player task, priority 10 on a 28 KB
  stack in PSRAM (an MP3 frame's scratch is 16 KB of it, the mixer's 4 KB),
  is woken by the codec's DMA interrupt as each of its eight buffers of 512
  samples is played (11.6 ms at 44.1 kHz): it fills the played ones from the
  mix, then decodes ahead into each source's PCM ring (16384 frames) for at
  most 8 ms, then the buffers again. The speaker's buffers come first: a
  render, a tap or a scene's JavaScript on the render task (priority 5) never
  holds them up, and a decode never holds up a render longer than its 8 ms.
  The CPU is at its full clock while the player decodes (a waiting S3 is at
  80 MHz, `fos_cpu.c`).
- **The network**: a stream is a connection of its own (`fos_audio_net.c`,
  esp-tls, HTTP/1.0, the certificate bundle), never the JavaScript I/O
  task's one TLS session, and every hop (a redirect, a playlist's stream)
  goes through the network guard (`fos_netguard_check_url_pinned`, pinned
  for the connect): a cloud frame's local network access holds for a radio
  as for a fetch. A radio that drops is opened again (six times, waiting 2 to
  16 s); a sound waits for half a second read ahead to start, and one that
  ran dry for two (`fos_audio_pace`), so a slow link stops for a moment
  rather than stuttering. A TLS stream holds about 40 KB of PSRAM for its
  buffers beside its ring; the player task's 28 KB stack is in PSRAM too.
- **The microphone and the speaker share the codec's I2S**: while anything
  hears (a recording, the voice chat) the I2S runs at 16 kHz for the
  microphone, and a sound waits (state `loading`) until it is done.
- **What it costs**: see "What it costs an S3" below.
- **The frame stays awake while a sound plays or a recording runs**: a deep
  sleep would end them (`fos_client.c`, a `sound:awake` line when that holds
  the frame and when it lets go). A sound that is paused lets it sleep, and
  so does one with `background: false` while its scene does not show (it is
  paused then, as on a Pi). Held awake by a sound alone, the frame renders
  on its scene's own interval, never a render a second as after a tap, and
  sleeps the moment the sound ends; a sound that a render started holds that
  pass's sleep as well.
- **What is heard** (`bars`, `wave`, `peak`) is worked out on the scene's own
  task, the render task, when the scene asks, never on the player's: the
  FFT and its `logf` are the scene's time, and a scene that asks nothing
  costs nothing.
- **A stop time** (`stopAt`) is the player's, as on a Pi: faded over the 2 s
  before (`fos_mix_fade`), stopped at it whether the scene shows or not.
- **The frame page's Sounds section**: the frame's volume and mute, every
  source at its own level with its mute and Stop, and on a board with a
  microphone its switch and gain (`fos_frame_settings.c`; the sources are
  the list `app.frame.sound.sources` has, written once in
  `sound_embedded.nim`). A board has one microphone, so no choice of which
  records or which the voice chat hears. A change of the switch or the gain
  is a `sound:input` line for a backend and a report for the cloud.
- Two sounds at once (`FOS_PLAYER_SOUNDS`); a third stops the one started
  first. The console's `audio` says what plays, how far it has read ahead,
  how many of the speaker's buffers were late, and the decoder's time a
  frame; `audio play <url|path>` plays one on the bench.

### Playing on a buzzer

The reTerminal Sticky's 5 mm buzzer plays `frameos.audio` as a codec's
speaker does: the same player, files, streams, mixer, clock and Sounds page,
with another output under them. `app.frame.sound.media` says `buzzer`. It
sounds like a small telephone: speech is understood, music is thin.

- **Which boards** is a column of `fos_board.c`'s buzzer table
  (`fos_board_buzzer_plays`), true once somebody listened to that board's.
  A codec's speaker comes first where a board has both.
- **The output** (`fos_buzzer_pcm.c`, the ESP32-S3's alone): the buzzer's PWM
  at a 78 kHz carrier, 10 bits, its duty the sample. A timer's interrupt
  writes one each sample, 16000 to 24000 a second. It is in internal RAM
  with its eight buffers of 256 (4 KB, held only while it plays), so a flash
  write does not stop it. The player task fills them every 20 ms.
- **The shaping** (`fos_piezo.c`, pure, host-tested): 44.1 and 48 kHz are
  halved behind a low-pass; what is under 450 Hz, which the buzzer cannot
  give, goes; and the level is held up, so that a quiet memo is heard. That
  would undo the volumes in the mix, so the frame's volume and the loudest
  source's own gain are applied after it. With two sounds at once the
  quieter one keeps its place under the louder.
- **Silence draws nothing**: the coil's current follows the mean duty, which
  rises as a sound starts and falls to 0 after 1.5 s without one, both over
  tens of ms, so neither is a click.
- **Notes** while a sound plays (taps, keys, a scene's tones) go into its mix.
- **The microphone** hears the buzzer, so a sound waits (state `loading`)
  while a recording or the voice chat has it.

### Recording on an ESP32

`frameos.record` on a board with a microphone (a PDM microphone: the
reTerminals, the Sticky, the CrowPanels; a codec's ADC: the Waveshare
boards, the ESP-Mosaico) writes IMA ADPCM WAV (`format: "wav-adpcm"`), 16 kHz
mono, 8 KB a second: 4 MB is about eight minutes, so the default
`maxSeconds` (300) is 2.4 MB.

- `fos_record.c`: a task on an internal stack (it writes the file) reads the
  microphone (`fos_mic.c`, the same one the voice chat opens), applies
  `input_gain`, encodes blocks of 1017 samples (`audio/fos_wav.c`, the shared
  encoder) and writes them 4 KB at a time (half a second) through the asset
  writer (a temporary file, renamed when whole); the header is written again
  with the sizes when it ends. On a board with no card the assets are the
  state partition, the scenes' too: a recording there takes half of what is
  free when it starts at most (beside the 128 KB every file on the flash
  leaves the scene store), and ends there, its file whole. On a board whose assets are the flash each
  write stalls both cores for a few milliseconds, which the microphone's DMA
  ring (190 ms) and the speaker's (93 ms) ride over.
- What it hears is a source of kind `record` in the mixer, for its meter
  (`bars`, `wave`, `peak` on the ref), listed in `app.frame.sound.sources`
  and on the frame page, and the LED is on and the recording mark on the
  panel while it records.
- One microphone, one listener: while the voice chat listens a recording
  waits (state `starting`); while a scene records, holding the voice key is
  declined with the dull cue and the recording goes on. `microphone_off` ends
  a recording (its file whole) and refuses the voice key as on a board with
  no microphone.
- A board that records and has no speaker (the reTerminal E1001, the Sticky)
  records; playing it back is a codec board's, a Pi's or the browser's.

### What it costs an S3

Measured 2026-12-19 on the generic S3 image (docs/esp32-image-size.md
"Sound on the codec boards"); the CPU numbers are instructions counted in
Espressif's QEMU (`rsr.ccount` × 25 with `-icount shift=0`), so a board's
cycles are these and the FPU's and PSRAM's stalls on top: the bench's
`audio` line is the board's own number.

- **Flash: +64.4 KB** (3,261,120 to 3,325,488 bytes, 90.5% to 92.3% of the
  3520 KB slot): minimp3 19.1 KB, the player, readers and stream parsers 16
  KB, the mixer core 5.4 KB, the recorder 2.4 KB, the Nim bridge 8.4 KB, libm
  3.4 KB (`powf`, `expf`, `logf`, `log10f`: the equalizer's and the
  analysis's; `sinf` and `cosf` were in already). The frame page's Sounds
  section, the stop time and the recording mark came to 6.2 KB more
  (3,331,920 bytes, 92.4%), and the recording's flash cap and the mark for
  the voice chat with its slow e-paper rule 0.8 KB (3,332,720 bytes, 92.5%).
- **Internal RAM: 0.7 KB** of static data. While a sound plays, the codec's
  eight DMA buffers (8 KB) and a reader's stack (6 KB for a file, 8 KB for a
  URL) are internal; both go back when it stops.
- **PSRAM while a sound plays**: 64 KB read ahead, 64 KB of decoded PCM in
  the mixer, 18 KB of history (what is heard is 3584 frames behind the mix,
  the codec's ring, and the peak looks 1024 frames back from there), 8 KB of
  the MP3's input and 6.6 KB of its decoder, and with a URL about 40 KB of
  TLS buffers (mbedTLS's dynamic buffers in PSRAM): about 200 KB for a radio,
  160 KB for a file. What stays after the first sound: the
  player's stack, the mixer (7 KB) and its buffers (about 14 KB).
- **CPU**: an MP3 of 128 kbps at 44.1 kHz is about 17 million instructions a
  second (7 to 11% of one core at 240 MHz); the mix of one source about 5
  million, two (one resampled) 13 million, and one with the equalizer on 23
  million (ten biquads a channel: more than the decoder). The analysis runs
  on the render task when a scene asks: 310,000 instructions for 75 bars
  (about 1.5 ms; a quarter of it the Hann window's 512 `cosf`), 86,000 for a
  wave of 576, 55,000 for the peaks alone.
- **Recording**: a 4 KB internal stack, 2 KB of PCM and 4 KB of encoded
  blocks; 8 KB a second to the card, written 4 KB at a time.

## Bluetooth audio, later

Not built. The model takes it as one more output kind (`bluetooth`, id
`bt:<address>`, present while connected), routed by the same rule, so a
speaker out of range falls back and comes back by itself.

- **A Pi**: two ways.
  - **BlueZ and bluez-alsa**: `bluetoothd` and `bluealsa`, about 3 MB on the
    image (BlueZ 2.5, bluez-alsa 0.5, SBC), and 3 to 5 MB of memory running.
    bluez-alsa is an ALSA device (`bluealsa:DEV=<address>`), so the mixer
    opens it as it opens any card: nothing else changes. On a Zero W the
    radio is shared with Wi-Fi (the CYW43438's coexistence): a 2.4 GHz
    network and A2DP together cut both. The first choice.
  - **PipeWire with WirePlumber**: 10 MB or more on the image and 15 to 25 MB
    running, a session manager the runtime would talk to instead of ALSA,
    for what one mixer in the runtime already does. Not for a Zero.
  - **Pairing** is a frame page section, as an ESP32's keyboards and mice
    (`fos_bt.c`, docs/scene-settings.md "Bluetooth"): a switch, the speakers
    in range, a tap to pair; a speaker needs no passkey (Just Works). The
    planes see the result as an output, never the pairing.
  - **Latency**: A2DP with SBC is 100 to 250 ms behind the write. The clock
    already counts what the device holds (`snd_pcm_delay`, which bluez-alsa
    reports with the codec's delay), so a video stays in sync with a
    Bluetooth speaker. Feedback signals arrive that late: a tap's click on a
    Bluetooth speaker is no click, so the automatic feedback route never picks
    one.
- **ESP32**:
  - The **ESP32-S3** (every FrameOS board with a runtime but the
    ESP-Mosaico) and the **C3** have Bluetooth LE alone: no Classic, so no
    A2DP, and no LE Audio (no isochronous channels): **no Bluetooth audio,
    ever**.
  - The **classic ESP32** has Classic and A2DP, and is a thin client with no
    runtime: no.
  - The **ESP32-S31** (the ESP-Mosaico) has Bluetooth 5.4 with Classic
    (BR/EDR, A2DP) and LE Audio, and ESP-IDF 6.1 has both for it: the one
    chip that could, in its 4032 KB slot, after PCM. Read 2026-12-19:
    Espressif's [S31 page](https://www.espressif.com/en/products/socs/esp32-s31)
    and [datasheet](https://documentation.espressif.com/esp32-s31_datasheet_en.pdf),
    Zephyr's [S31 features](https://docs.zephyrproject.org/latest/boards/espressif/common/soc-esp32s31-features.html),
    ESP-IDF's [BR/EDR controller for the S31](https://docs.espressif.com/projects/esp-idf/en/latest/esp32s31/api-guides/classic-bt/esp-bredr-controller-kconfig.html),
    ESP-ADF's [Bluetooth audio](https://docs.espressif.com/projects/esp-adf/en/latest/solution-center/bluetooth-audio.html)
    and the [esp_bt_audio component](https://components.espressif.com/components/espressif/esp_bt_audio/versions/1.1.0/examples/bt_audio).
- The rules of AGENTS.md hold: FrameOS is no Bluetooth-qualified product (no
  logo, no "certified", no "qualified"), and Bluetooth is never a paid plan's
  feature.

## The browser

The editor's live preview and the playground play `frameos.audio` the way a
Pi does, with the same calls and the same answers: files of the preview's
assets and `http(s)` streams (an internet radio), MP3 and whatever else the
browser decodes, each source at its own level and mute, background play
across scene switches, `stopAt`, `eq`, `balance`, and `bars`, `wave` and
`peak` that move with the music. The one output is `browser` ("This
browser"), and `app.frame.sound.media` says so.

**The runtime keeps the sources, the page plays them.** The wasm runtime's
sound host is `audio/fos_audio_remote.c`: the mixer's bookkeeping (`fos_mix`:
the sources, the owner's levels, the shares, the stop fade, the equalizer's
bands, the balance) with no engine of its own. After each render the worker
asks it what should play (`frameos_wasm_sound`: each player's key, `src`,
start, loop, paused, and its gain, preamp, bands (Hz, Q, dB), left and right
as numbers, `sound_remote.nim` `remotePlays`) and posts that to the page,
which plays it (`frameos/wasm/src/sound.ts`, `PageSound`, one per page). The
page has no rule of its own: the bands and the gains are the runtime's,
applied as Web Audio nodes (a gain for the preamp, a peaking biquad per band,
a gain per side). It tells the runtime how each goes about four times a
second (`soundReport`: state, time, duration, errors, `note`, `meta`), and
while a scene asks for `bars`, `wave` or `peak`, about 30 times a second
with what was heard (an `AnalyserNode` per side after the equalizer and the
balance, handed over as stereo s16): `fos_mix_analyse` makes the bars and the
wave from that in the runtime, as on a Pi. A file of the assets goes to the
page once, as a blob, and again only when it changes.

**Where nothing plays the page's sound, nothing sounds.** The page turns the
sound on (`sound: true` in the worker's `init`, which `FrameOSPreview` sends
unless told `sound: false`). A plane's render (the cloud's `scene-render.ts`,
a virtual frame, the backend's `embedded_wasm_render.mjs`, the AI's render
check) never does: there `frameos.audio` answers state `error` with "No
sound here", `app.frame.sound` is undefined, and none of it costs anything.

**No frame volume.** The preview is the editor's page: it plays at the
page's level and the computer's, and `app.frame.sound.volume` is 100. The
frame page's Sounds section lists what plays, each with its bar, Mute and
Stop, and says that there is no frame volume here.

**What a browser allows**, in words a scene can show (the sound's `note`,
`error`):

- **Autoplay.** A page plays nothing until someone clicks or presses a key
  on it. A sound asked for before that waits (state `loading`, `note` "Waiting
  for a click: the browser plays sound only after a click or a key on the
  page."), and starts at the first click or key.
- **CORS.** The equalizer, the balance and the bars read the sound, and a
  browser lets a page read a stream only when its server allows it
  (`Access-Control-Allow-Origin`). Most stations do. One that does not
  plays anyway, straight from the element, at its level and mute, with
  `note` "Plays without its equalizer, balance and bars: its server does not
  let a page's audio read it (no CORS headers)."
- **Mixed content.** An `https` page plays no `http` stream: `error` says to
  try its `https` address. The editor on a backend served over `http` plays
  both.
- **The network.** The preview reaches what the page may reach: no stream
  from the preview's own server, and none on a private address from a
  public page (the same rule as the preview's `fetch`,
  `frameos_library.js` `frameos_wasm_js_media_refusal`). There is no proxy
  for a stream, ever.
- **A radio's song.** The page cannot read the ICY metadata inside the
  stream it plays. Now and then (every 15 s while it plays) it asks the
  stream again with `Icy-MetaData: 1` and reads the first block that names
  the song, then lets that request go; that works where the server allows a
  page to ask for it (CORS that allows the header and shows `icy-metaint`,
  as Icecast and many stations do). Else it reads the server's Icecast
  status page (`/status-json.xsl`) where a page may; else the station has
  its name (`icy-name` where a page may read it) and no song. A file's tags
  are its ID3 tags (MP3).

A video's soundtrack still does not play in the preview (the preview plays
no video).

### Recording in the browser

`frameos.record` records from the computer's microphone, through the page,
with the same calls and answers as on a Pi.

- **The page says whether it has a microphone** (`report.microphone`): it
  has one where the browser offers `getUserMedia` and the page's
  Permissions-Policy allows the microphone. Only then does the runtime list
  an input, `browser` ("This browser"); without one, `frameos.record`
  answers "No microphone here". A browser gives a microphone only to a
  secure page (https, or this computer), so a backend served over plain
  http from elsewhere has none. FrameOS Cloud's pages allow it for
  themselves (`microphone=(self)` in auth-web's `next.config.ts`), so the
  editor's preview, the store's and the playground record.
- **The runtime writes the file**: a 16-bit PCM WAV (`audio/fos_wav.h`, the
  writer every host has) in the preview's assets, `recordings/` by default,
  so the Assets panel and the scene's own player find it like any other
  file. `opus` and `m4a` are written as WAV and the ref's `format` and `to`
  say so. Its rate, channels, `maxSeconds`, pause, gain, meter (`bars`,
  `wave`, `peak`, a source of kind `record`) and the microphone switch are
  the runtime's, as on a Pi (`fos_audio_remote.c`).
- **The page listens while the runtime lists a recording**
  (`frameos_wasm_sound`'s `records`: id, rate, channels, paused): it opens
  the microphone, turns what it hears into the recording's rate and
  channels (`Resampler` in `sound.ts`: the mean of the samples each one
  stands for going down, the line between two going up) and hands it to
  the runtime with its report (`recorded`; the worker calls
  `frameos_wasm_record_samples`). It closes the microphone when the runtime
  lists none, and the browser's own sign that a page listens goes with it.
- **The browser asks first.** The first recording asks the person at the
  computer for the microphone. A refusal ends that recording in state
  `error` with words that say what happened (the page's `MICROPHONE_WORDS`:
  not allowed, no microphone, in use by another program), and an empty file
  is not kept.
- **Nothing leaves the browser.** The file is in the preview's own folder
  (IndexedDB), like every asset of the preview, and no plane hears it. The
  folder is written to IndexedDB once the recording ends, not at every
  render while it grows. A plane's render has no page and no microphone.
- **The mark shows here too**: on the picture the page is handed while
  anything records (Privacy, above).
- **Tests**: `preview-sound.test.ts` (the page's microphone and `Resampler`),
  `preview_worker_files.test.mjs` (the worker), `test_sound_remote.nim` and
  `test_record_remote.nim` (the runtime), and `tools/wasm_record.mjs` in CI:
  Voice memos through the real worker and bundle, a whole WAV of what was
  heard and the mark while it records and not after.

## The Android frame

The Android frame (docs/android-frame.md) plays `frameos.audio` as a Pi
does, through Android: files of the frame's assets and `http(s)` streams,
MP3, AAC, FLAC, Opus and Vorbis (what Android decodes), each source at its
own level and mute, background play, `stopAt`, `eq`, `balance`, `bars`,
`wave`, `peak` and `meta` (a file's tags, a radio's name and song). The one
output is `android`, named for the route Android plays media to ("Speaker",
"Headphones", "Bluetooth: Living room", "USB: ...", "HDMI"), and a new route
(headphones plugged in, a speaker paired) is a new `sound:outputs` line.

**The runtime keeps the sources, the app plays them**, as in the browser:
the runtime's sound host is `audio/fos_audio_remote.c` there too, and the
app is its player, over the socket the touches come in on
(`drivers/androidFrame/sound_link.nim`; the lines are docs/android-frame.md
"The transport"). The runtime says what plays (`P`, `remotePlays`: each
player's key, `src`, start, loop, paused, and its gain, preamp, bands, left
and right), whenever that changes and every 50 ms while something plays (a
stop time's fade). The app (`Sound.java`) decodes each with Android's own
`MediaExtractor` and `MediaCodec`, no library, and mixes them in the
runtime's own mixer core: `fos_mix.c` is compiled into the app's JNI
library (`jni/frameossound.c`), and `fos_mix_shape` makes each source there
sound as `fos_mix_shape_of` said in the runtime (the same gain, the same
peaking filters, the same balance; `test_sound.nim` holds the two cores to
each other). The mix plays through one `AudioTrack` as media
(`USAGE_MEDIA`, at Android's own output rate). The app says how each goes
four times a second (`r`: state, time, duration, errors, `note`, `meta`) and,
while a scene asks for `bars`, `wave` or `peak`, about 30 times a second what
was heard of it (`h`, stereo s16 from the core's history, as late as
Android's buffer), so `fos_mix_analyse` makes the bars in the runtime as on
a Pi. The app gone (the runtime restarted, the app closed), every sound
fails and nothing plays until it is back.

**A stream through the frame's network rules.** A URL goes through the
network guard as a Pi's ffmpeg does (`spawn_guard.nim`): on a cloud frame
whose local network access is off the runtime checks the address and pins
it, and the app connects to that address alone, saying the name in `Host`
and in TLS and checking the certificate against it (`StreamSource.java`, the
app's own small HTTP client, `host` in the play). A redirect to another
host is then refused: the runtime checked one address. A URL written with
an address has no name to pin, so the runtime says the address as the name
and its redirects are held the same way. Elsewhere the app follows up to
five redirects. No proxy, ever. The same client reads a
radio's ICY metadata (`Icy-MetaData: 1`): the song (`StreamTitle`) comes out
of the stream before the decoder sees it, with the station's `icy-name`,
genre and bitrate. A file's tags are Android's (`MediaMetadataRetriever`).
A request's `headers` are not sent (as in the browser).

**Android's media volume is the frame's volume, both ways.** The volume keys
and Android's slider move it (the app keeps the volume keys on media
whatever plays), and the app tells the runtime once it settles (`v`, 300 ms
after the last step, so a held key is one change), which sets the frame's
through the `setVolume` command from the origin `driver`: kept in
frame.json, a `sound:volume` line, adopted by both planes as any change on
the frame. The frame page's bar and Mute, a plane's setting, a command or a
schedule move the frame's, and the runtime tells the app (`V`), which sets
Android's media volume and mute. It is applied once: the app's core mixes at
the frame's 100 and Android scales it. Neither side says back what it was
told. A muted stream reads 0 on newer Android, so the app keeps the volume
it heard last and a mute moves only the frame's mute (`v - 1` when it never
heard one). At the start the app's volume wins: the runtime says the frame's only
after it heard Android's. A device whose volume is fixed (some TV boxes:
`isVolumeFixed`) says so (`v fixed`), and there the frame's volume is
applied in the app's mix instead.

**Audio focus** like any media app: the app asks for it when something
plays, and another app that takes it (a call, a video, a music app) pauses
the frame's sound until it is given back (Android 7 ducks by the app's
hand, later Android by itself). While it waits, `waiting` is true, the
sources are not `audible`, and each says so in its `note`. A frame screen
that comes back asks again.

**No background service.** The frame is the home screen, and its sound
plays while Android keeps the app: a frame shows its scene. A radio that
plays on with the frame app closed would need a foreground service of type
`mediaPlayback` (its permission, a Play Console declaration and a media
notification): not now.

**Not yet**: `frameos.tone` (it answers false and `app.frame.tone` is false;
the runtime's tones could go to the app the same way), a video's soundtrack
(no video plays there), the microphone (an `android` input needs
`RECORD_AUDIO` and the voice chat on the frame), HLS streams (`.m3u8`,
which `MediaExtractor` does not read).

## Other hosts

- **The browser preview and the playground**: above ("The browser"). Tones
  play through Web Audio (`frameos/wasm/src/tones.ts`) as before.
- **A board rendered on its plane** (docs/server-rendering.md): its tones
  ride `X-FrameOS-Tone` as before, and the board plays them at its own volume
  and mute (its settings store row). Nothing else a plane renders sounds.
  Its volume keys are its own ("Volume keys on a board rendered on the
  server").
- **The Android frame**: above ("The Android frame"). Its runtime is the
  Linux one built for `--os:android` with the browser's sound host in
  place of ALSA (no ALSA, and bionic has no `posix_spawn` before API 28).
- **Spoken voice replies**, later: the plane's answer as speech (a TTS's PCM
  or Opus) is a media sound, played where `sound_route.media` goes: on a Pi by the
  mixer, on a codec ESP32 once it plays PCM (WAV first). The words on the
  panel stay.

## Quiet hours and abuse

A frame in a bedroom, and a store scene that sounds at 3 am. This slice:

- The frame's volume and mute are the ceiling, and no scene can move them
  (the commands' origins leave `scene` out). A scene's share is at most 1.
- Mute is one tap on the frame page, one rule on a key, one schedule row.
- Quiet hours are two schedule rows (above).
- A scene that plays sound by itself says `sound` among its needs, and the
  store shows it.

Later: a Quiet hours setting (a time span when the frame is muted whatever
happens, under which a scene's sound is not even started), and a store tag
for scenes that sound by themselves at times nobody is there.

## What is built

- The contract: `volume`, `muted` (both profiles), `sound_route` (Linux);
  the four commands in the events contract; the `microphone` permission and
  store need.
- The rules in C, one place each: `fos_volume.c` (the curve, a step, the
  duty) for every host; `fos_mix.c` (the sources, their levels, the
  equalizer, the balance, what is heard) for every host that mixes;
  `fos_sound_rules.c` (the route, the card list, the synth, the A/V rule,
  ffmpeg's log) for Linux and any host after it.
- The ESP32: the two rows, applied to the buzzer, the codec and the clicks;
  the commands; the frame page; the report; the volume keys of a board
  rendered on the server. On a board with a codec, and on the
  reTerminal Sticky's buzzer, MP3 (minimp3) and WAV
  from the assets and radio streams through `frameos.audio`, `frameos.record`
  as IMA ADPCM WAV, and the recording mark for any open microphone (the
  section "ESP32" above).
- Linux: the mixer and ALSA (`fos_audio_linux.c`), the outputs and the route
  with the fallback, tones, a video's soundtrack in sync and read once,
  `frameos.audio` with background play, a stop time, the equalizer, the
  balance, bars, wave and `meta` (tags, a radio's name and song),
  `app.frame.sound` with its sources, the commands, the frame page's Sounds
  section (the mixer, the outputs, the microphone), the inputs and
  `frameos.record` with its mark; Buildroot's ALSA and the Pi OS install.
- The browser's preview and the playground: `frameos.audio` played by the
  page, its sources on the frame page, and `frameos.record` from the page's
  microphone into the preview's assets ("The browser").
- The Android frame: `frameos.audio` played by the app through Android's
  decoders and the runtime's mixer core, the `android` output named by its
  route, Android's media volume as the frame's both ways, audio focus ("The
  Android frame").
- Both planes: the settings (backend `device_config`, the cloud's contract
  mirror), the output and input lists as hardware facts, the SPA's Sound
  fields, the commands in Button actions, the MCP, the phone apps.

## Next

- A hardware preset for a DAC HAT (its overlay in `config.txt`) and one for a
  USB speaker.
- A per-output trim; Quiet hours; the preview playing a soundtrack; a
  meter on the frame page.
- Spoken voice replies.
- Bluetooth speakers on a Pi (bluez-alsa), then on the S31.
- The Android frame: its tones, a microphone (`RECORD_AUDIO`), play with the
  app closed (a `mediaPlayback` foreground service), HLS.
