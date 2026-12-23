# Buttons: one standard for every board

Every FrameOS board with keys works the same way. A key plays one of five
roles. Each role has a press and a hold, and nothing else: no double or
triple press. This page is the standard, why it is the way it is, and where
it lives in the code. The events are in `docs/events.md` ("Buttons", "Event
map"), the contract in `docs/events-contract.json` (`buttons`).

## The five keys

| Key | Role on the wire | Press | Hold (acts at 1 s, while still held) |
|---|---|---|---|
| **Action** | `primary` | the scene's: Enter on a UI, refresh on a scene with nothing to press | the voice chat on a board with a microphone, else **Home** (with a Home key on the board, the scene's) |
| **Next / Prev** | `next` / `prev` (configured as `left` / `right` / `up` / `down` where a key's place is a direction) | the scene's: the next or previous thing to press on a UI; on a scene with nothing to press, its `forward` / `back` | the next / previous scene (a reader's page keys: the scene's) |
| **Back** | `back` | `back`: a keyboard or list on the screen goes away, then the scene goes back (its page or photo before), the scene list and the settings close | **Home** |
| **Home** | `menu` | the scene list; pressed again, it closes (the X4 Pro's stays, below) | the scene's settings |
| **Screen** | `screen` | the screen off and on (an LCD) | the voice chat where it is the board's only way to talk, else **Home** |

**Home** is the scene list (`sceneSwitcher`, docs/scene-switcher.md). From it
every scene opens, and its gear opens the frame's settings, whose first row is
the settings of the scene it was opened from. A scene's settings opened with
the Home key held have a gear of their own to the frame's.

`refresh` and `secondary` are older role names a frame may still be
configured with: they are read as `primary`.

**A Home pad that only goes home.** The XTEINK X4 Pro's HOME is a touch pad
and easily touched twice, and the second touch closed the list the first had
opened. Its rule is `sceneSwitcher {stay: true}` (`stay` on the key in
`EMBEDDED_BOARD_KEYS`): the scene list from anywhere, a scene's settings and
the frame page included, and nothing at all while the list shows. The list is
left by picking a scene, by a swipe, or by its Close. In "Button actions" it is
"Scene switcher (stays open)", for any key of any board.

## When a board lacks a key

1. **No Back key:** two keys pressed together are Back. Pressed and let go,
   `back`; held, Home. Nobody presses two keys at once by accident, so this
   costs nothing else, and no press waits for it. **Never the page keys of a
   reader held in the hand** (the reTerminal Sticky's UP and DOWN, the XTEINK
   X4 Pro's LEFT and RIGHT): Prev and Next squeezed together to go back is
   nothing anyone would guess. Those readers have a touch screen, so their
   Back is the swipe in from the left edge, and their page keys held
   together are the screen lock (below). A new board held in the hand goes
   the same way.
2. **No microphone:** the Action key held is Home, on a board with no Home
   key. With one (the X4 Pro, the CrowPanel e-papers, the Inky Frames) a
   second way to the same list is no use, and the hold is the scene's.
3. **A touch screen:** a swipe in from the left edge is `back`, from the right
   `forward`, up from the bottom Home, down from the top the frame's
   settings (the frame page, `sceneSettings {page: "frame"}`; its first row
   is the scene's settings). A touch board's keys do what touch cannot: the screen and the
   voice chat.
4. **One key, no glass** (a TRMNL, a C3): pressed, the scene's; held, Home. In
   Home that key walks the tiles, and the hold opens the one it is on.
5. **A crown or a knob:** each detent is one Next or Prev press, and pushing
   it is Action. A turn has no hold.

## Rules

- **A short press belongs to the scene; holds belong to the frame.** The keys
  with one job (Home, Back, Screen) are the frame's pressed too, and Back
  offers itself to the scene first.
- **No double or triple press in any default.** Two presses are two presses:
  the calculator's same digit twice, Next twice is two steps. A press is
  delivered the moment the key comes up, so nothing waits 350 ms for a second
  one. A map of someone's own may still bind a `doublePress` or `triplePress`
  of a key: only that key waits.
- **A reader's page keys turn pages.** On the XTEINK X4 Pro LEFT and RIGHT are
  what a thumb rests on, and holding one is how a person expects pages to keep
  turning, not another scene: so the frame's map leaves their hold alone
  (`page` in `EMBEDDED_BOARD_KEYS`). The scene may listen for it, and in the
  scene list it moves a screenful. The scenes are a press of HOME away.
- **Every frame with keys reaches Home.** The one exception is the Waveshare
  13.3E6, whose one key held is its voice key (the voice chat can switch to
  any scene).
- **Bind by role, not label.** A preset states every key's role
  (`EMBEDDED_BOARD_KEYS`); `roleByLabel` is only the default for a key nobody
  gave one, on a frame configured by hand.
- **Next is towards the right or the bottom of the picture as the frame shows
  it.** A key whose place on the board is a direction is configured as that
  direction, unrotated (`left`, `right`, `up`, `down`), and is delivered as
  `next` or `prev` through the frame's rotation and flip, the same transform a
  touch goes through (`input_state.nim` `facing`). A reTerminal turned upside
  down has its next key on the right, and its printed arrows point the right
  way again. A knob's clockwise stays clockwise, and the keys with no
  direction (Action, Back, Home, Screen) mean the same however the frame
  hangs.
- **Next/Prev and forward/back are two things.** Next and Prev move across
  what is on the screen (the focus). `forward` and `back` move through the
  scene's own history (its pages, its photos). On a scene with nothing to
  focus they are the same, so there the keys are the scene's `forward` and
  `back` (`event_loop.nim`, a press no scene hears).
- **Back never switches the scene.** A frame's scenes sit side by side, not on
  a stack. Back held is Home.
- **A hold acts at the threshold, with a sound, and once.** Whoever holds a
  key knows when to let go.
- **The voice key is the Action key held** (the Screen key on a board without
  one). The firmware finds it by its label in the map.
- **The voice key stays the voice chat's while a scene records**
  (docs/audio.md "The voice key and a recording scene"). A scene that records
  (`frameos.record`, a voice memo) starts and stops with a tap, its own keys
  or the Action key's press; the hold is still the frame's. While a scene
  records, holding the voice key is declined with the dull cue (one
  microphone, one listener), and while the voice chat listens a scene's
  recording waits. An owner who wants the hold to record maps it in the
  scene's "Map buttons" on a key the frame's map leaves free.
- **Motion is no key of the standard.** A frame with an accelerometer (the
  Sticky, the round AMOLED) can bind a flick, a tilt, a shake or laying it
  face down like a key (docs/events.md "Event map", docs/accelerometer.md), but
  no preset does: a motion in the frame's map is taken from every scene, a
  tilting game included. One scene's ("Map buttons": a flick as `forward`
  turns a reader's page) is the place for one.

## Every board

| Board | Action (held) | Prev / Next | Back | Home | Screen |
|---|---|---|---|---|---|
| reTerminal E1001 / E1002 | REFRESH (voice) | RIGHT / LEFT (see below) | both arrows together | both arrows held | — |
| reTerminal E1003 | REFRESH (voice) | RIGHT / LEFT (see below) | both arrows, or a swipe | held, or a swipe | — |
| reTerminal E1004 | REFRESH (Home) | LEFT / RIGHT | both arrows together | REFRESH held, both arrows held | — |
| reTerminal Sticky | AI (voice) | UP / DOWN | a swipe | a swipe (UP and DOWN held: the screen lock) | — |
| CrowPanel 5.79" / 4.2" e-paper | OK (the scene's) | PREV / NEXT | EXIT | HOME; EXIT held | — |
| PhotoPainter | KEY1 (voice) | BOOT is Next | KEY1 and BOOT together | held together | — |
| ESP32-S3-RLCD-4.2 | BOOT (voice) | KEY is Next | BOOT and KEY together | held together | — |
| Good Display ESP32-133C02 | SW3 (Home) | SW2 / SW4 | two keys together | held together | — |
| XIAO ePaper EE02–EE05 | KEY2 (Home) | KEY1 / KEY3 | two keys together | held together | — |
| TRMNL DIY kits | BOOT (Home) | KEY3 or KEY1 is Next | both together | held together | — |
| XTEINK X4 Pro | POWER (the scene's) | LEFT / RIGHT (held, the scene's) | a swipe | HOME (the touch pad), a swipe (LEFT and RIGHT pressed together: the light; held: the screen lock) | — |
| TRMNL OG / BWRY, XIAO 7.5", C3 OLED, XTEINK X4 | the one key (Home) | — | — | the key held | — |
| 13.3E6 | BOOT (voice) | — | — | — | — |
| SenseCAP Indicator, Sunton 7", CrowPanel Advance 7.0" | — | — | swipe | swipe; the key held | BUTTON / BOOT |
| CrowPanel Advance 2.8" | — | — | swipe | swipe | BOOT (held: voice) |
| AMOLED 1.75" | BOOT (voice) | — | swipe | swipe; PWR held | PWR |
| AMOLED 2.06" watch | BOOT (voice) | — | swipe | swipe; PWR held | PWR |
| ESP-Mosaico | AI (Home; the microphone is not used yet) | — | swipe | swipe; BOOT held | BOOT (POWER is the power chip's) |
| CrowPanel 2.01" watch | the crown pushed (voice) | the crown turned | swipe | the power key; BOOT held; swipe | BOOT |
| CrowPanel 1.46" rotary | the knob pushed (Home) | the knob turned | swipe | BOOT held, the knob held; swipe | BOOT |
| Guition 4848S040, every HyperPixel, an HDMI screen with touch, an Android frame | — | — | swipe | swipe | — |
| Inky Frame (Pico) | A (the scene's) | B / C | D | E; D held | — |
| Inky Impression (Pi) | A (Home) | B / C (they point up and down) | D | D held | — |

The E1001-E1003's arrows are printed for someone behind the frame: seen from
the front, the key labelled RIGHT is the left one of the pair and LEFT the one
beside the green REFRESH key. So unrotated RIGHT is Prev and LEFT Next (their
`EMBEDDED_BOARD_KEYS` directions are `left` and `right`), and turned upside
down the other way round. The Sticky's UP and DOWN are up and down in the
portrait it is held in, 270 degrees from its panel, so on the panel unrotated
they are `left` and `right`. The XTEINK X4 Pro is held the same way, its
LEFT and RIGHT under the glass: on the panel unrotated LEFT is `down` and
RIGHT `up`, Prev and Next as it is held. A direction is always where the key
sits on the panel unrotated, seen from the front.

The XIAO ePaper boards' key order, the ESP32-133C02's, the PhotoPainter's and
the RLCD-4.2's (which key is easier to reach) have not been checked on the
hardware yet. The ESP32-133C02's keys connect to 3.3 V and read high while
pressed, the one board's that do (`fos_board_extras`' `keys_high`): nothing
above the firmware's button task knows, a press is level 0 on every board.

## The screen lock

A frame carried about (the Sticky in a pocket, on a fridge within reach of
children) can be locked, so nothing pressed or touched does anything. On the
reTerminal Sticky UP and DOWN, its second and third keys, held together for a
second lock it, with one thumb, and held together again unlock it; on the
XTEINK X4 Pro, a reader held the same way, LEFT and RIGHT do. No other
pair does anything there: two keys pressed at once are hard to hit with one
hand, and the glass has the swipes for Back and Home. That pair is never Back
either (rule 1 of "When a board lacks a key"); let go before the second is up
it does nothing on the Sticky, and on the X4 Pro it is the light (below).

- Two keys a board marks `lock` in `EMBEDDED_BOARD_KEYS` (each with where it
  sits on the panel unrotated, `[x, y]` as shares of its width and height)
  make one rule of the preset's map, and the board gets no pair-is-Back
  rules: the pair held (`label` "DOWN+UP", in byte order, as `input_state.nim`
  names a pair) emits `screenLock` with the keys' places as `keys`. A rule
  that names a pair by its label is what makes two keys one key in
  `input_state.nim` (`chordWanted`) where no rule makes a pair Back; such a
  pair has no role, so its press is nobody's Escape. Any rule
  may emit it (the contract's `screenLock`; Settings > Button actions offers
  "Screen lock" on any key), without `keys` too.
- `screenLock` flips `locked` in the dispatcher (`event_loop.nim`). While
  locked, every key, touch, swipe and motion at the frame (origin driver or
  system) goes nowhere unless the frame's map makes it `screenLock`; what is
  sent over the API acts as ever. On an ESP32 a press shows nothing either
  (the press map is empty), a tap and a swipe make no sound, and the voice key
  held is declined with the dull pair (`fos_screen_locked`, `fos_buttons.c`,
  `fos_touch.c`). The keys click still: two of them unlock.
- **A locked frame sleeps.** The scene under the lock asks for no picture:
  what its own code dispatches (origin `scene`: a `render`, a state it sets
  from a timer or an answer that came) draws nothing, whatever its interval,
  so a bouncing logo stops where it was. A render from outside (the API, a
  plane, the schedule) draws as ever, the lock's picture again. The host
  draws that picture once (`screen_lock.nim`: `lockPictureDue`,
  `finishLockPass`, called by `single_scene_host.nim` and the Pi's
  `runner.nim`) and says its next pass is a day away, and the unlock draws
  the scene's own again.
- The picture is the scene it was locked on, faded half way to white, or the
  **lock screen scene**'s own, unfaded (`scene` in the `screenLock` payload:
  a scene of the frame, by id). That scene is started beside the one
  showing, drawn once and let go; what it fetches it waits for in that
  render, and what it keeps on disk (an album's place) is written. It is
  drawn again at its own pace, what its render asks for (`nextSleep`), else
  its refresh interval, a minute apart at least. A scene that is not on the
  frame, a layout or a built-in one is no lock screen: the scene underneath
  shows, faded. On an ESP32 with room for one scene at a time (the 13.3"
  E1004) the scene underneath is let go for it, and starts again at the
  unlock. The scene showing may be its own lock screen (a clock that stays a
  clock): it is drawn as it draws itself, unfaded, at that same pace, and
  nothing it asks for in between is drawn.
- Over the picture, the **marks**: a black tab at the edge beside each key in
  `keys`, turned with the frame as a touch is, and a black padlock beside the
  tabs (one SVG through the one rasterizer, no words). `icons` in the payload
  says when: `always` (what a payload without it means), `touch`, for four
  seconds after a key or a touch at the frame that did not unlock it
  (`LockHintMs`, counted from when the marks are drawn: the pass that brings
  them may have a whole picture to draw first), or `never`. A lock without
  `keys` has no marks to show, so its `icons` is read as `never` and nothing
  at the frame wakes it for them: only a preset's rule says where its keys
  are, and Button actions offers "Lock marks" on such a row alone. Where the
  canvas is kept between renders (an ESP32's e-paper) the marks are put on
  the picture and taken off it again with the pixels under them kept: no
  scene draws for either, and the panel updates those rectangles alone.
  Elsewhere the picture is drawn again, and so it is for the key or touch
  that wakes a frame from a deep sleep, which keeps no canvas: the scene
  underneath is started for it, or the lock screen scene run again (an
  album's next photo), whatever its pace.
  The marks come with the panel's next refresh and go with the one after:
  at once on a fast e-paper, and on one whose every refresh is a whole one
  (a Spectra 6's twenty-five seconds) `touch` shows them that much late.
  What the canvas holds is no scene's: the pass after an unlock draws
  everything, so a kept canvas is never faded twice.
- **An ESP32 that deep-sleeps does so the moment the lock's picture is
  drawn** (`fos_client.c`): no key or touch at a locked frame keeps it up
  (`awake_after_input_seconds` is for a frame somebody uses), and its
  animation and fast loop stop. **On its cell a locked frame deep-sleeps
  whatever its power settings say** (`fos_power_decide`, the power line's
  `"deepSleep": "locked"`): one set to stay connected, locked for the night,
  ran its cell flat by morning (an XTEINK X4 Pro, 2026-12-19). On USB the
  settings decide (deep sleep off stays up, idle), and a cable pulled from a
  locked frame sends it to sleep within five seconds. A wake check still
  asks the plane what waited. The lock outlives that sleep: the firmware keeps,
  in RTC memory, which rule of the frame's map locked it and the labels of
  that rule's keys (`fos_screen_lock`, the dispatcher's `lockRule`, noted as
  the map emits the lock, and `lockWakes`), arms those keys alone for the
  wake (no touch, no other key: a frame in a pocket is not booted by what
  brushes it), and locks the next runtime by that rule before a key reaches
  it (`frameos_nim_restore_lock`). A map with a second rule that locks has
  the keys of the one it was locked by wake it, and no other's. The keys
  that locked it are often still down when the picture is drawn (an XTEINK
  X4 Pro's partial refresh is 1.4 s), and a key down as the chip sleeps
  cannot be armed: the sleep waits for them to come up, 10 s at most
  (`fos_buttons_arm_wake`; without the wait the X4 Pro slept with neither
  armed and nothing at the frame woke it, 2026-12-20). A frame none
  of whose unlock keys can be armed, both still held after that (a
  frame squeezed in a bag) or on no pin that wakes the chip, is armed as an
  unlocked one is, glass and all (`fos_wake_locked_keys`): its timer alone
  would end that sleep, a day away.
  Nothing is drawn for such a wake, a wake check's included: the scene the
  boot loads asks for no picture (`wokeLocked`), a key that does not unlock
  starts no scene (`lockedFor` in `single_scene_host.nim`: a scene's `open`
  asks for a picture), and the frame is asleep again as soon as its plane
  has answered, three seconds on a reTerminal E1002. The second key of the pair,
  already down when the chip looks, counts from the reset like the first, so
  the two held through the boot unlock. A key pressed while the woken frame
  asks its plane holds the sleep for one more pass, which delivers it and
  draws nothing unless it unlocked; so does an event sent to it then (the
  API, its plane), which draws only if the dispatcher asks. A woken frame
  that something keeps up (a write over its HTTP API, its console) draws the
  lock's picture once: its runtime has none. With `icons: "touch"`, or when what
  locked it is no key the frame's map names by its label (a role, a swipe, a
  motion, the API, a scene's map), anything at the frame wakes it as before.
  The touch that wakes the chip is over before anything can read it, so a
  frame woken locked by its glass stays up ten seconds for the swipe to be
  made again. A frame with a light of its own keeps it out from the boot
  (`main.c` leaves the light to the lock).
  Every other reset unlocks, as it
  always did, and so does a wake that finds the rule it was locked by gone
  from the map (the map changed in the sleep, or did not fit the board's
  NVS): nothing at the frame would unlock it. That wake draws the scene: the
  glass has the lock's picture, and the render the sleep counted to is a day
  away (a reTerminal E1002 woke unlocked and showed its lock until then).
  **Only a rule of the frame's map keeps its look through a deep sleep**: a
  lock sent from elsewhere (the API, a schedule, a scene) is kept as a lock
  alone, and wakes with the scene underneath, faded, and no marks, whatever
  `scene` and `icons` it was sent with.
- A Pi keeps the lock in RAM: a restart unlocks. A board rendered on its
  plane (`render_mode: remote`) does not keep it between pulls.
- Settings > Button actions offers the lock screen scene with "Screen lock"
  on any key, and when the marks show on a row that has them (a preset's).
  The phone apps' add sheets offer the scene alone: a row added there has no
  marks. A preset's own map says neither: the scene underneath, faded, the
  marks always.
- The Pocket reader layout says it on its home screen ("Two keys · Up+Down:
  lock", on the X4 Pro "Left+Right · press: light · hold: lock"), read off the
  frame's map.

## The light

An e-paper with a light of its own (the XTEINK X4 Pro's cool and warm LED
strings, `fos_frontlight.c`) has a key for it: LEFT and RIGHT pressed together
and let go turn it off, and on again at the level it had.

- The pair's press emits `toggleLight`, a device command of the contract that
  an event map may say (Settings > Button actions offers "Light on/off" on any
  key of such a frame). The firmware carries it out (`fos_frontlight_toggle`):
  nothing is drawn, no scene hears of it, and it is saved, so it outlives a
  restart. The level to come back to is the last one that was
  on (`frontlight_last`, 50 % on a board whose light never was); how bright and
  how warm is the frame page's Display section (docs/scene-settings.md).
- It is not `toggleScreen`: that turns the display off, and the next key or
  touch only wakes it. A frame read by daylight with its light off is on.
- The light comes on when the first of the two keys comes up, so a hold that
  becomes the lock never flashes it. **Locking the screen turns it off**, the
  moment the lock takes, and unlocking brings it back if it was on: the level
  set stays as it was (`fos_screen_lock`). While the screen is locked the pair
  pressed does nothing, as any key.
- `default_event_map` makes the rule for a board with a lock pair whose preset
  is in `EMBEDDED_FRONTLIGHT_PRESETS`. A board rendered on its plane
  (`render_mode: remote`) runs no map, so there the light is the frame page's
  alone.

## Where it lives

- **The standard:** `backend/app/utils/button_standard.py` `default_event_map`
  makes a board's map of its keys' roles, its glass and its microphone.
- **The boards:** `EMBEDDED_BOARD_KEYS` in
  `backend/app/tasks/embedded_firmware.py`, every key of every hardware preset
  and its role; a preset's `gpioButtons` and `eventMap` come from it. The Linux
  devices with keys are `DEVICE_GPIO_BUTTON_DEFAULTS` in
  `backend/app/drivers/devices.py` (with the SPA's
  `frontend/src/utils/deviceGpioButtons.ts`).
- **The copies, generated:** `frameos/tools/generate_board_keys.py` writes the
  firmware's table (`embedded/esp32/main/fos_board_keys_gen.h`: each rule once,
  what the rules have in common as one-byte words (`k_rule_words`, put back by
  `fos_board.c`), each board its rules and its keys' roles), the SPA's
  (`frontend/src/generated/boardKeys.gen.ts`) and the Linux devices' maps
  (`frameos/src/frameos/device_event_map_gen.nim`). The backend suite runs
  its `--check` (`test_board_keys.py`). Change a board in the backend, run the
  generator, never edit a copy.
- **A key's role on an ESP32:** the button task sends it with every edge
  (`fos_board_key_role`), so BOOT is Action on one board and Screen on another.
- **The runtime:** `input_state.nim` (a press at its up, two keys together,
  `facing`), `event_loop.nim` (a next or prev press no scene hears is its
  `forward` / `back`; the scene list's way back and its gear),
  `system/apps/sceneSwitcher/app.tsx`.
- **Frames that exist:** the backend's migration `d1b5e7a9c3f2` gives a frame
  whose stored map is still its preset's old one the new map. A map anyone
  changed is kept. `a7e3c5d9f1b4` did the same when the boards with a Home
  key lost the second one and the X4 Pro got its light, and `b4d9f2a6e8c1`
  when the X4 Pro's Home pad stopped closing the list. An ESP32 does the same for itself, for the boards no
  backend holds (set up in the browser flasher, linked to the cloud): every
  board stored the map it came with in its settings, and a stored map that is
  its preset's old one (the `was` hash in `fos_board_keys_gen.h`, from the
  migrations' frozen copies) or today's is the board's own, which the board
  no longer stores (`fos_board_event_map_is_default`, `fos_config.c`): the
  next standard comes with the next update.
