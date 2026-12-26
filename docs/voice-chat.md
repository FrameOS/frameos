# Voice chat: talk to a frame

Hold a frame's **voice key** — the key whose long press the frame's event map
binds to `voiceChat` (`docs/events.md` "Event map"; **REFRESH** on the
reTerminal E1001/E1002/E1003 presets, and Settings → Button actions moves it) for a
second: the buzzer plays a short rising sparkle, the microphone opens, and the
frame listens until the key is let go. What was said goes to the frame's
control plane (the self-hosted backend or FrameOS Cloud) **while it is being
said**, is transcribed there, and is answered by the AI chat with that frame in
its context, through a small set of tools that act on the frame: switch to a
scene by name, set a field of the scene it shows, redraw, show a picture, have
the scene AI build or change a scene. The reply is spoken
nowhere (the codec speaker plays tones, not speech); it is **drawn on
the panel** as a notice across the bottom (what was heard, in quotes, and the
answer, or the error in plain words), it lands in the frame's chat in the
workspace and in the frame's log, and the buzzer (or the Waveshare boards'
codec speaker, which plays the same notes) sounds the outcome. The
exchanges are **one conversation per frame** ("The conversation and its log"
below): the next sentence has the earlier ones, with what was done, to refer
to, so "make the text bigger" changes the scene the last sentence built.

Boards: the Seeed reTerminal **E1001, E1002 and E1003**, which carry a PDM MEMS
microphone (MEMSensing MSM261DHP006: clock GPIO42, data GPIO41, power enable
GPIO38 through a TPS22916 load switch), and the Seeed **reTerminal Sticky**
(an MSM261DDB020 on clock GPIO19, data GPIO20 — the S3's USB pads, which its
CH343 UART bridge leaves free — power enable GPIO38; its voice key is the
**Action** key, label `AI`, GPIO4: hold Action to talk). The **E1004 has no microphone** (its schematic has none;
GPIO41/42 are the J2 header's UART there), but a PDM microphone on J2 pins
41/42 works with the same driver once `mic_pins` names it. The Waveshare
**PhotoPainter, 13.3E6 and ESP32-S3-RLCD-4.2** have no PDM microphone but an
**ES7210 codec ADC** on I2S (`codec_pins`, `fos_codec.c`), which the same
session reads; their voice key is KEY1 on the PhotoPainter and BOOT on the
other two, and their ES8311 speaker plays the cues a buzzer would. The Waveshare
**ESP32-S3-Touch-AMOLED-1.75** has the same two codecs (the ES7210's data on
GPIO10, the ES8311's on GPIO8, the amplifier on GPIO46); its voice key is BOOT
(GPIO0). So has the **ESP32-S3-Touch-AMOLED-2.06** watch (the ES7210's two
microphones on GPIO42, the ES8311's data on GPIO40, the amplifier on GPIO46),
and its voice key is BOOT (GPIO0) too. The Espressif **ESP-Mosaico** has one
ES8311 at 0x19 and an analog microphone on its own ADC: with no ES7210 on the
bus, `fos_codec.c` sets the ES8311's ADC up too (esp-bsp's
`es8311_microphone_config`) and the session reads it the same way; its voice
key is the Action key (label `AI`, GPIO7). The Elecrow **CrowPanel 2.01" watch**
carries an LMD3526 PDM microphone (clock GPIO12, data GPIO11, on the board's
peripheral rail); its voice key is the crown (label `OK`, GPIO18): hold the
crown to talk. The Elecrow **CrowPanel Advance 2.8"** carries a PDM
microphone (clock GPIO9, data GPIO10) behind a switch that GPIO45 high turns
from the wireless header to it; it has no Action key, so its voice key is its
Screen key, BOOT (GPIO0). Only the ESP32 runtime has this: a Pi
frame has no key hold and no microphone path (yet).

## On the frame (`embedded/esp32/main`)

- **The voice key** is the frame's event map's to name: a rule
  `{"event":"button","match":{"label":"REFRESH","action":"longPress"},"emit":"voiceChat"}`
  makes REFRESH it. `voiceChat` is a device command of the contract that only
  the `eventMap` origin may emit, and the one emit the firmware acts on
  **before** the dispatcher could: the dispatcher makes a `longPress` at the
  release, and a session has to be listening long before that. So the button
  task reads the bindings off the map (`fos_voice_binding.c`, pure cJSON,
  host-tested by `tests/test_fos_voice_binding.c` through
  `backend/app/tasks/tests/test_esp32_voice_binding.py`; read again whenever
  the config's map changes, so a push or a console `set` holds from the next
  press) and runs each voice key's hold itself (`fos_voice_hold.c`, pure,
  `tests/test_fos_voice_hold.c` through `test_esp32_voice_hold.py`): the key
  down for `FOS_VOICE_HOLD_MS` — the contract's `longPressMs`, 1000, so "long
  press" means one thing on the frame and in Settings — starts a session; up
  before that is an ordinary press, as it always was; up after the start ends
  the session. Within the map the first rule matching a label's long press
  wins, as the dispatcher's own walk has it, so a rule that sends REFRESH held
  somewhere else first keeps it from being a voice key; a rule matching by
  `role` is not read (the firmware knows its keys by label). Every preset's
  map comes from docs/buttons.md's one function: the voice key is the board's
  Action key held (REFRESH on the E1001/E1002/E1003, AI on the Sticky, KEY1 on
  the PhotoPainter, BOOT on the AMOLED 1.75 and 2.06, the crown on the CrowPanel watch), the Screen key on a board with
  no Action key (the CrowPanel Advance 2.8"'s BOOT), and the rule names it by
  label (`backend/app/utils/button_standard.py`, generated into the
  firmware's `fos_board_keys_gen.h`). The E1004, without a microphone, has
  REFRESH held open the scene list instead. A voice key held together with
  another key is no voice hold: the two are the frame's Back key
  (`fos_voice_hold.c`). In Settings
  → Button actions "Voice chat" is offered for a long press on a frame that
  has voice chat at all, and for a long press only: a press (or a double press, where a rule binds one)
  is over before the frame hears of it and has no release to end a sentence
  on (a press-to-start, press-to-stop toggle would leave the microphone open
  until the 30 s cap on a stray press, and start only after the double-press
  window; hold-and-speak is the pattern people know). A saved rule on another
  press is shown with "long press only" and does nothing on the device. A
  `voiceChat` that does reach a dispatcher (a long
  press the firmware did not take, a `button` said over HTTP, a Pi) is a
  device command the host logs as unsupported: a session needs a held key to
  end on.
- **Claimed presses.** Once the hold starts, the key belongs to it: no hold
  sound counts its seconds, no click on its release, and the `gpio` `up`
  edge it produces carries `claimed: true` — the dispatcher
  (`frameos/input_state.nim`) delivers that edge as the line it is and makes
  **no** `button` out of the press (no `press`, no `longPress`, so the
  map's rule never fires for it). The `down` edge was delivered when it
  happened, as every edge is. The contract is `docs/events-contract.json`
  (`gpio.payload.claimed`); the cases are in `docs/event-fixtures.json`
  (`inputState`, and the `dispatcher` case for a `voiceChat` emit).
- **The LED** (`fos_led.c`, `led_pin` / `led_type`): the board's status LED
  follows every note below — lit while one sounds, dark for a rest and after
  the last — so a frame whose buzzer is off (`buzzer_pin -1`), or a board
  without one, shows the listening sparkle, the wait and the answer in light.
  While the microphone is open the LED is held lit, from the sparkle to the
  release (or the full buffer), so a glance says the frame is listening; then
  it goes back to following the notes. A microphone and an LED are a complete
  set of cues; the LED never ends up in the recording. The reTerminal
  E1001/E1002 have one on GPIO6 (lit low), the E1003 on GPIO16 (lit low), the
  E1004 on GPIO48 (lit high).
- **The recording mark** (docs/audio.md "Privacy"): while the microphone is
  open the panel shows the red dot a recording shows, by the same rule: at
  once on an LCD or a partially updating e-paper, with the next render on one
  that refreshes whole (the LED says it meanwhile), and off again when the
  microphone shuts (one render where it reached such a glass).
- **Sounds** (`fos_buzzer.c`, all relative to `buzzer_tone_hz`):
  listening = four rising notes and a held top (the "sparkle", about 300 ms);
  sent = two quick rising notes; then, every two seconds until the answer, a
  tiny tick an octave up (5 ms) while the rest of the recording uploads and
  a low bop an octave down (20 ms) while the plane transcribes and answers —
  so a long wait is audibly a wait, quietly (a piezo an octave below its
  pitch is far softer than one above), never while listening (the
  microphone would hear it);
  the chat did something (a tool ran) = three rising notes; the chat only
  answered = two notes; nothing heard = one low note; error = two low notes;
  busy (a hold while a session is in flight, or no microphone / no Wi-Fi
  saved / no control plane, or voice chat off) = the refused press's dull
  pair at the hold, and the key stays claimed to its release, so nothing else
  comes of the press.
- **A frame with nowhere to talk to says so** (`say_why_not` in
  `fos_voice.c`): a hold refused for want of a network or a plane (not voice
  chat off, no microphone, or a session in flight, which stay the beep alone)
  puts a notice up at once over the last picture, with a `voice:refused
  {error}` log line. No Wi-Fi saved: `Voice chat needs Wi-Fi.` and the way to
  the frame page, which lists the networks (docs/scene-settings.md): the
  frame's own event map's first rule to the scene settings, else to the scene
  switcher, in words (`fos_voice_binding_page_way`, host-tested: `To set it
  up, swipe down from the top.` on every touch preset, whose swipe opens the
  frame page itself, and `..., then tap the gear.` where the rule opens the
  scene's settings;
  a key's rule only where a finger can tap the gear, the Sticky's AI key read
  as the Action key), the setup hotspot's name while it is up, else
  `Set it up over USB at flash.frameos.net.` A session that finds no Wi-Fi
  after the wait says `Voice chat: no Wi-Fi.` with the same way. Wi-Fi saved
  but no backend and no cloud: `Voice chat needs a backend or FrameOS Cloud.
  Link this frame to one to talk to it.` The words are the firmware's, as
  every notice of the voice key's is (the 5x7 notice box).
- **The notice** (`fos_client_show_notice`, drawn by the render task in
  `fos_panel_draw.c`'s notice box): the transcript in quotes and the reply,
  or the error in a sentence (`I didn't catch that…`, `Voice chat: no
  Wi-Fi.` and how to set it up, the plane's own `detail` for an OpenAI
  refusal), word-wrapped
  across the bottom of the panel in the 5x7 font (3 px per font pixel on a
  panel 600 px or wider, 2 below; curly quotes and dashes folded to ASCII).
  **The panel holds still from the hold until the answer**, but for the
  plane's progress over the last image ("Progress on the panel")
  (`fos_client_hold_render` / `fos_client_release_render`): the chat's tools
  arrive one by one — `activate_scene`, then `set_scene_state` for the new
  scene — and each is applied to the scene as it comes (a pulled switch takes
  effect before the next command in the same pull), but no render starts;
  the release draws them all with ONE render that carries the notice, so
  one e-paper refresh shows the new scene, its text and the answer. Without
  the hold the switch started a 45 s render on the E1002 that the state then
  waited out, and the answer showed over the old text. An answer that
  changed nothing is drawn over a copy of the last image instead, without
  rendering the scene again (a photo scene keeps its photo). It stays 30 s
  (`NOTICE_SHOWN_MS`) or until the next render, whichever is sooner: the
  render task then repaints the snapshot without it — the next render used
  to be the scene's own interval, an hour for a photo, and the answer sat
  there all that time. Like the local-network-access code box, it
  is restored before the image is stored, so snapshots never carry it.
- **Taking the notice off.** A tap on it takes it off when the finger lifts,
  and that tap is the notice's alone: the touch task tests where a finger
  lands against the box (`fos_client_notice_takes`, in panel pixels) and
  queues none of its reports, so the scene under it hears no `pointerDown`,
  move, `pointerUp` or gesture, and no edge swipe starts on it. The press
  clicks as one something took. A key takes it off too, on a frame with or
  without touch, but still goes to the scene: a key has no place on the
  picture, so nothing under the notice can be pressed by mistake, and on a
  slow e-paper one press then costs one refresh. Either way the panel goes
  back to the last image once the press is over (the finger lifted, the
  key's `press` delivered), through the partial waveform where the panel has
  one, unless the press asked for a render, which draws the scene without
  the notice anyway; with no snapshot to repaint from, the scene renders.
  `voice:dismissed` in the log. Pointer events from HTTP, the console or a
  plane are the scene's as before: only the glass can tap the notice.
- **Capture** (`fos_mic.c`): I2S0 in PDM RX mode with the hardware
  PDM-to-PCM filter, **16 kHz, 16-bit, mono**, little-endian; the power pin
  high for the session and low after it. Driven on the HAL's register layer
  (`hal/i2s_ll.h`) plus the GDMA driver the panel's SPI already links, not
  ESP-IDF's I2S driver: that one is ~14 KB of flash for a chip whose image
  is 87% of its OTA slot, and the frame asks for exactly one clock
  (PLL 160 MHz / (19 + 17/32) = 8.192 MHz mclk, bclk div 8, DSR 8 →
  16 kHz). The S3 only: a C3 has no PDM-to-PCM filter and no board with a
  microphone.
- **The session** (`fos_voice.c`): two tasks live only while a session runs,
  both above the render task's priority — below it the answer sat unread
  while a render and its e-paper refresh ran, the progress bop going the
  whole time. A
  capture task reads the I2S DMA into a PSRAM buffer (`fos_big_malloc`,
  `FOS_VOICE_MAX_SECONDS` = 30 of audio, 960 KB; a smaller buffer when PSRAM
  is short). The relay task uploads what the capture task has written, a
  chunk at a time, while the user is still talking, and on the release sends
  the rest with `done=1` and waits for the answer. The first 300 ms after the
  sparkle starts are dropped, so the buzzer is not in the recording. Deep
  sleep is held off for the session (`fos_client_keep_awake_ms`). A hold on
  a frame that just woke records at once and uploads when Wi-Fi is up (20 s
  at most). After a reply the frame asks for a commands sync, so a scene
  switch the chat queued on the backend applies now; the cloud delivers its
  own over the socket.
- **Log lines** (`frameos_nim_log_hook`, so both planes' frame logs show
  them): `voice:listening`, `voice:sent {ms, bytes}`, `voice:reply
  {transcript, reply, tools}`, `voice:error {error}`.
- **Config:** `mic_pins` (`clk=42,data=41,pwr=38`; NVS `mic_pins`; no stored
  value → the board's own, `fos_board_mic_pins`, so an E1001/E1002/E1003 gets its
  microphone with the update), `voice_chat` (bool, default on; the switch an
  owner turns off to keep the microphone shut whatever the map binds) and the
  frame's `event_map` for which key (above). Console: `set mic_pins …`, `set
  voice_chat 0|1`, `mic [seconds]` records and prints the level (the bench
  check that the microphone is wired), `status` shows both. From both control
  planes the pins are three contract settings, `mic_clk_pin` / `mic_data_pin`
  / `mic_pwr_pin` (-1 = none; the power pin -1 = always powered), read at
  every session's start so applied live: the backend keeps `micClkPin` /
  `micDataPin` / `micPwrPin` in `device_config` (the E1001/E1002/E1003 presets seed
  42/41/38, a USB provisioning writes them as one `mic_pins` line), the cloud
  pushes them with `set_settings` and shows what the frame reports
  (`hardware.micClkPin` …). Settings → "Buzzer, LED and microphone" has the three
  fields next to the voice chat switch and, under it, the four switches for
  what the voice chat may do ("What the voice chat may do" below) — those are
  the control plane's, never a device setting.

## The upload (one HTTP contract, both planes)

```
POST {base}/voice/{sessionId}?seq={n}&done={0|1}
Authorization: Bearer <the frame's token>
Content-Type: audio/L16; rate=16000; channels=1
<raw PCM: signed 16-bit little-endian mono at 16 kHz; may be empty when done=1>
```

- `base` is `{backend_url}/api/frames/{frameId}/embedded` on the self-hosted
  backend (the frame's `server_api_key` as the bearer, as every `/embedded`
  route) and `{cloud_url}/api/frames/{frameId}` on the cloud (the enrollment
  access token, as the service-settings and firmware routes:
  `authenticateFrameDevice`).
- `sessionId` is 8–64 of `[A-Za-z0-9_-]`, minted by the frame. `seq` starts at
  0 and counts up by one; a gap is `409 seq_mismatch` and the frame gives the
  session up. One connection is kept open across the chunks (keep-alive).
- Every chunk but the last answers `202 {"ok":true,"bytes":<received so
  far>}`. The chunk with `done=1` answers when the turn is over:
  `200 {"ok":true,"transcript":"…","reply":"…","tools":["activate_scene"]}`,
  or `200 {"ok":false,"error":"nothing_heard"|"transcription_failed"|
  "chat_failed"|"ai_unavailable","detail":"…"}` for a problem the frame should
  sound as an error. `4xx` for an unknown or inactive frame, a body over the
  caps, too many sessions. Sent with `Accept: application/x-ndjson` (firmware
  from 2026.11.25), the same `200` comes as it goes: a line per stage of the
  turn before that object, which is the last line ("Progress on the panel"
  below).
- **No microphone or the switch off: no turn.** The frame's token alone is
  not the owner talking, so both planes answer `403 no_microphone` /
  `403 voice_chat_off` before reading a byte, by the same facts the Settings
  panel draws the voice controls by: the backend its own `device_config`
  (`voiceChat` false; the configured pins over the preset's naming no
  microphone, and no codec microphone on the preset: `voice_refusal` in
  `embedded_voice.py`), the cloud what the frame said in its hello
  (`hardware.voiceChat` false, `hardware.microphone` not true: `voiceRefusal`
  in `voice-permissions.ts`). A board whose microphone the backend was never
  told about (pins on a header, no preset) gets its turns once the pins are
  entered in Settings.
- Caps: a chunk is at most 64 KiB (2 s), a session at most 30 s of audio
  (960,000 bytes), 20 sessions per frame per 15 minutes, and a session
  nobody has written to for 60 s is forgotten. Sessions live in the
  process's memory on both planes (like the cloud's AI turns): a restart
  mid-sentence loses the sentence, which the frame reports as an error.
- Transcription: OpenAI `POST /v1/audio/transcriptions`, model
  `gpt-transcribe` (since 2026-12-18; `gpt-4o-mini-transcribe` before it
  shuts down on 2027-02-26), billed by the second of audio and metered on the
  cloud as one input unit a second, the PCM wrapped as a WAV, the frame's scene names
  as the `prompt` (so "the bird journal" is heard as the scene it is). The
  key is the one the plane's AI chat uses (backend: Settings → OpenAI
  `backendApiKey`; cloud: the account's key or the shared operator key
  through `resolveAiAccess`, surface `voice_chat`). The audio is not stored
  anywhere once the turn is over.

## Progress on the panel

A turn can take a while: the transcription a second or two, a picture a few
seconds, a scene the scene AI builds a minute or more. So the frame says what
is happening while it waits, on the panel, in the notice's box over the
picture showing:

```
Transcribing…
"make a clock with big numbers"
Thinking…
"make a clock with big numbers"
Building the scene…
"make a clock with big numbers"
Building the scene… 30 s
```

then the answer's notice in its place, as before.

- **The wire.** The frame sends its closing chunk with `Accept:
  application/x-ndjson`, and a plane that has progress answers it as NDJSON
  (`Content-Type: application/x-ndjson`, `X-Accel-Buffering: no` so a proxy
  passes each line on): `{"progress": <stage>, "text": <what the panel
  says>}` as each stage starts — `transcribing`, `heard` (the transcript is
  in), each tool of the turn that has words (`activate_scene`,
  `create_scene`, `show_image`, …; a listing has none and is no news) — a
  `still` line with the same words and the seconds so far after 15 s without
  news (`VOICE_PROGRESS_EVERY_MS` / `VOICE_PROGRESS_EVERY_SECONDS`), and last
  the answer object the plain response is. A frame that does not ask (older
  firmware) gets the plain response; a plane that does not know the header
  (an older one) answers the one line, which the frame reads as the answer.
  The lines every 15 s also keep a proxy's idle timeout (Cloudflare's 100 s)
  from cutting a long scene build off.
- **The words are the planes'**: `VOICE_PROGRESS_WORDS` and
  `voiceProgressText` in `src/lib/ai/voice.ts`, `VOICE_PROGRESS_WORDS` and
  `voice_progress_text` in `app/utils/voice_chat.py`, pinned to each other by
  both planes' parity tests. The text is the transcript in quotes (160
  characters at most) over the stage's words, the seconds after them once
  they are ten or more. The firmware draws the text it is sent and has no
  words of its own; the stream is `voiceProgressStream` /
  `voice_progress_stream`, which a turn reports its stages to
  (`transcribe_and_answer`'s `progress`, the agent loop's tool `start`
  events) and which runs the turn to its end when the frame goes away, so the
  exchange is stored all the same.
- **On the frame** (`fos_voice.c` `send_chunk`, `fos_client.c`
  `fos_client_voice_progress`): the closing chunk's answer is read a byte at
  a time (`esp_http_client_read` waits to fill what it is asked for), each
  `progress` line's text goes to the render task, and the last line is the
  answer. The render task draws the newest text as the restart notice draws
  its band (`band_over_last_image`): the last image with the text in the
  notice's box, in the fast waveform, and only while the session holds the
  panel; the answer's render or repaint takes it away. Only where that is
  quick: an LCD, and e-paper with a partial waveform (`PARTIAL_PANELS`: the
  reTerminal Sticky's 3.97", the E1003's IT8951); a panel whose every update
  is a full refresh, seconds of flashing (the E1001, the E1002's Spectra 6,
  the Waveshare boards), keeps the buzzer's bops alone. The picture the band put
  up is kept for the next band of the session, which the driver needs as
  what the glass shows after a quick update (a controller that keeps its own
  picture needs none). About 0.9 KB of flash on the S3.

## The chat turn

The transcript is one user message in a chat about the frame — the same chat
the workspace shows under the frame (`docs/ai-chat.md`), one per frame for
voice (its id is derived from the frame's), so "no, the other one" has the
previous turn to refer to. The agent loop is the chat's
(`cloud/apps/auth-web/src/lib/ai/loop.ts`, `backend/app/utils/ai_chat_agent.py`)
with a **voice system prompt** instead of the editor's (short answers, act,
never ask for confirmation: the spoken request is the confirmation; the
transcript may carry recognition errors; this is a conversation, a follow-up
refers to the latest exchange and the scene it left on the frame), the frame's
context block (with the preview standing on the frame, when one does), the
earlier exchanges with their actions ("The conversation and its log"), and
**only the frame-scoped voice tools** the owner's switches allow ("What the
voice chat may do" below), run in-process by the plane:

| tool | does |
|---|---|
| `list_scenes` | the scenes on the frame, which one shows |
| `activate_scene {scene_id}` | queue `set_current_scene` (the cloud re-pushes the assigned set when the device does not hold the scene, as its event route does, here beside any scenes of the frame's own) |
| `set_scene_state {state}` | queue `setSceneState` (a `scene_event` with `render: true`) for the scene showing |
| `render_now` | queue `render` |
| `show_image {query, source?}` | build a one-picture scene (`render` → `render/image` fed by `unsplash` with `search` = query, or `openaiImage` with `prompt` = query; the app bundled in, `refreshInterval` an hour for a photo, a day for a generated one) and push it as the editor's "Preview on frame": the backend sends the frame's saved scenes plus it (`queue_embedded_scene_preview`, and its settings pull now carries what the previewed apps declare), the cloud a `set_scenes` of it alone (the next `activate_scene` re-pushes the assigned set, as its event route does, and that push carries the picture along — `docs/scene-previews.md` "A preview rides along"). The workspace shows the preview for what it is: both planes report the newest scene push as `scene_preview` `{scene_id, name, source: editor|voice, at}` on the frame (backend `frame_commands.scene_preview_info`, cloud `scenePreviewsByFrame`; the push's `preview` metadata outlives its bundle) while a preview is the newest push, and the scene list draws a dashed "preview" row above the saved scenes — named, marked active when the device shows it, with an "Install" button that puts the previewed scene on the frame's saved list (`scenesLogic.installPreviewScene`: the scene JSON from `GET /api/frames/{id}/scene_preview` on the backend, `/scene-preview` on the cloud — the newest preview push keeps the shown scene, older ones lose it when a newer push is queued — added to the form with its id kept, saved and pushed; on the cloud the save mints the private store scene) and a "Discard" button (`scenesLogic.discardPreview`: a DELETE on the preview route, then the saved list pushed; confirmed first). A deploy or a push of the saved list does NOT remove the picture: a scene push carries the standing preview along, so the frame keeps showing what it was asked for until it is installed or discarded. Nothing accumulates: the frame holds its saved scenes plus ONE picture scene (the next `show_image` replaces it), and the control plane keeps one scene bundle per frame — a newer `set_scenes` row empties the older previews' bundles on the backend (`spend_older_scene_pushes`), the cloud drops a `set_scenes` row's `scenes` the moment the device answers it (`spentCommandPayload`). `source` is `photo` or `generated`; omitted, the first the frame has. Only the sources the context lists work: the backend's are the project's keys, the cloud's the service-setting groups the owner already granted this frame's scenes — the voice turn grants nothing |
| `create_scene {request, name?}` | **the scene AI, by voice** (what the workspace's "AI scene" does): the request, in the voice model's own full words, goes to a **sub-turn** of the chat's scene-building loop — the chat's system prompt with the scene guide, the frame's context, and the editor and catalog tools alone (`create_scenes`, `update_scene`, `patch_scene`, `edit_app_source`, `render_scene`; the cloud's `search_apps` / `get_app` / `search_examples` / `get_example` / `search_docs` / `read_doc` through `ToolContext.allowedTools`, the backend's in-process `apps_list` / `app_source_get`): never a tool that saves, installs, reads the account or touches a frame, since the caller is the frame's credential (`cloud/apps/auth-web/src/lib/ai/voice-scene-builder.ts`, `backend/app/utils/voice_scene_builder.py`). What the model "delivers to the editor" is captured instead and **rendered once more at the frame's size in the frame's memory** (`docs/ai-chat.md` "Renders run in the frame's memory"); runtime errors or an out-of-memory go back to the sub-turn as the browser's `[Automatic render check]` would, twice at most, and only a scene that draws is pushed — as the voice preview, like `show_image`'s picture, with the frame's other scenes beside it, for the workspace's Install or Discard. A scene that never draws is reported (`render_failed` / `render_out_of_memory`, the runtime's words) and pushed nowhere. Without a renderer on the plane (no Node or wasm build on a backend) the check is skipped, as the chat's install check is. The sub-turn has 100 s and ten rounds; the frame waits three minutes for the answer (`VOICE_DONE_TIMEOUT_MS`), the buzzer bopping every two seconds meanwhile and the panel saying "Building the scene…" with the seconds so far ("Progress on the panel") |
| `change_scene {request}` | the same sub-turn on **the scene the frame shows**: the standing preview when it is the one showing (or when the device reports no scene of the saved list), else the installed scene the device reports. The preview is replaced in place (same id, the older push's bundle spent); an installed scene is **never overwritten** — its changed copy goes to the sub-turn under a new id (one a saved scene holds would read as installed, `docs/scene-previews.md`) and becomes the preview, installed or discarded in the workspace like any other. The sub-turn gets the scene JSON and is told to use the partial tools (`patch_scene`, `edit_app_source`) for small changes |
| `rotate_frame {degrees}` | the Settings panel's push for `rotate` (0/90/180/270, absolute; the context carries the current rotation so "another 90" adds up): the backend writes the frame row AND queues a pull-backed `set_settings` row — the device fetches its settings only when its commands pull says a deploy waits, and the row is acked by the new ETag (without the row the second spoken rotation never reached the E1002); the cloud validates, mirrors into `frames.settings` and queues `set_settings`. A rotation restarts the device (`fos_settings.c`), which waits for the session, the answer's render and its refresh first. A frame has no render interval to change (its scenes have theirs; a model given the key once invented `interval: 1` next to a rotation) |

Not the MCP server's tools: a frame's own token is a frame's credential, not
the owner's, and must not drive the account's photos, settings or other
frames. The tools above do exactly what the frame's workspace rail can do to
that one frame. Both planes implement them against their own queue
(`enqueueFrameCommand` / `queue_embedded_command`); the voice prompt and the
tool definitions are kept the same on both
(`src/lib/ai/voice.ts`, `app/utils/voice_chat.py`).

The reply (and the transcript) are stored on the chat; the frame gets them
in the `done` response and logs them. On the cloud the turn is metered like
any chat turn (`meterAiUsageInBackground`, surface `voice_chat`, the
transcription's audio tokens as a second record on its own model, and each
scene-building sub-turn's rounds as records of their own).

## The conversation and its log

Every exchange is **three rows** of the frame's voice chat, on both planes
(the backend's `chat_message`, the cloud's `ai_chat_messages`): what was
heard (`user`, tool `voice`), **a `log` row** (`assistant`, tool `log`: one
header line — `Voice chat turn at <UTC time>, session <id>, <seconds> s` —
then one line per tool the turn ran, `name {arguments} -> {outcome}`, a
listing kept as its counts, an outcome as its telling keys) and the reply
(`assistant`, tool `voice`). The workspace's chat drawer lists the chat under
the frame and draws the `log` row as a log bubble, so the owner can read what
each sentence did (`voice_turn_log` / `voiceTurnLog`, `VoiceAction`).

The next turn's model history is built from those rows
(`voice_history_for_model` / `voiceHistoryForModel`): the last six exchanges
(`MAX_VOICE_HISTORY_TURNS`), oldest first, each as the transcript and the
reply, the reply followed by a bracketed note — `[3 minutes ago. Actions:
show_image {"query": "a banana"} -> {"ok": true, "scene": "Voice: a banana",
…}]` — so the model knows how long ago each exchange was and which scene it
left on the frame, and the prompt tells it that a follow-up refers to the
latest one while exchanges from hours ago are background. Rows the workspace's
own chat wrote (no `voice` tool) pass through as plain text; a failed turn
leaves no rows. The context block also names the **preview standing on the
frame** (`- Preview on the frame … from the voice chat, 3 minutes ago`, from
`scene_preview_info` / `scenePreviewsByFrame`) and takes it as the scene
showing when the device reports none of the saved list. While the frame shows a
screen of its own (the scene list, the settings), the line says that instead
(`- Showing now: the scene list, a screen of the frame's own. …`): without it
the model took the scene of the last exchange for the one showing and only
drew the list again.

## What the voice chat may do

Four switches per frame, the owner's, under the voice chat switch in
Settings → "Buzzer and microphone" ("Voice chat may"):

| switch | default | tools |
|---|---|---|
| **Change settings** (`change_settings`) | on | `rotate_frame` |
| **Use installed scenes** (`use_scenes`) | on | `activate_scene`, `set_scene_state`, `render_now` |
| **Create new scenes** (`create_scenes`) | on | `show_image`, `create_scene`, `change_scene`: a picture asked for by voice, a scene built to order and a changed copy of the scene showing are scenes the frame did not hold, so they are new scenes, not a use of an installed one. All three land as the frame's preview, never on its saved list |
| **Access photo albums** (`use_albums`) | on | `list_albums` (the albums shared with this frame, by path, with their photo counts) and `show_album {path, seconds?, order?}` (what the MCP's `photo_album_install` does for this frame, `docs/photos.md` "Installing photo scenes": the frame's own share link to the folder, **looked up and never made here**; the album scene saved next to the frame's scenes — on the cloud as a private scene of the account through the same save the workspace uses, moderation included, published by the frame's linked client; the push with it active — the backend's a fast deploy plus `set_current_scene`, the cloud's one `set_scenes`). The voice request stands for the `confirm` the MCP tool takes. One switch for both, since the listing is what names the folder. **Only albums the frame already has a link of its own to** (`frame_shares` / `framePhotoShares`: put on it with "Install photo scenes", or shared with it in the album's Share dialog), that folder exactly: a frame's token is not the owner's, so a voice turn opens nothing else of the library. Any other path is `album_not_shared`, the same answer whether such an album exists; removing the frame's link takes the album away from the voice chat too |

`list_scenes` answers to none of them: it reads, and it is what the model
names when it has to decline.

Plane-side policy, never a firmware setting: the turn's tool list is built
from the switches (`VoiceTools.definitions`, `voiceTools({permissions})`),
so a tool that is off is **not offered** to the model at all, and is refused
with `not_allowed` when named anyway (a habit from an earlier turn in the
chat's history); the context block carries two lines, `- Voice chat may: …`
and `- Voice chat may not: …`, each naming its tools, and the system prompt
tells the model that a tool it was not given is one the owner switched off,
to be said in a sentence when asked for. Applied from the next spoken
sentence on; nothing is queued to the device.

Where they live: the backend keeps the four in `device_config` as
`voiceChangeSettings` / `voiceUseScenes` / `voiceCreateScenes` /
`voiceUseAlbums` (the snake_case twins are read too; saved with the frame
like the other ESP32 knobs; the device's settings poll never carries them),
the cloud in `frames.voice_permissions` (`{change_settings, use_scenes,
create_scenes, use_albums}`,
written by `POST /api/frames/{id}/voice/permissions` with any subset of the
keys, read back on `GET /api/frames/{id}` as `voice_permissions` with the
defaults filled in; the SPA saves it with the form through its own route,
like the schedule). The table of which tool answers to which switch is
`VOICE_TOOL_PERMISSIONS` (`app/utils/voice_chat.py`) and
`voiceToolPermissions` (`cloud/apps/auth-web/src/lib/voice-permissions.ts`),
pinned to each other by both planes' parity tests; the SPA's reader for both
spellings is `frontend/src/utils/voiceChat.ts`.

**No microphone, no controls.** The voice chat switch and the four switches
are drawn only on a frame with a microphone: a cloud frame that reports
`hardware.microphone` (2026.10.20 firmware) or whose pins field names one, a
backend frame whose `device_config` pins name one (either spelling) or, pins
left to the board, whose preset carries one (E1001/E1002/E1003; the E1004 none).
A clock or data pin of -1 is no microphone on either plane. The pins field
itself stays on every real ESP32 board, because it is how a PDM microphone
on a header is declared; once the clock and data pins are set the controls
appear, and Button actions offers "Voice chat" on the same rule.

## Voice actions: the screen first, the chat when it must

The voice key stays the AI key, and most of what is said needs no chat: it is
something on the screen. Before its audio the frame sends a **screen digest**
(`frameos/voice_screen.nim`, built from the layout's last tree by
`ui/layout.nim` `uiSpots` and `ui/events.nim` `uiScreen`; on the ESP32 read
under the runtime lock as the key goes down, `frameos_nim_voice_screen_copy`,
and POSTed by `fos_voice.c` ahead of chunk 0):

```
POST .../voice/<session>?screen=1&seq=99999   (application/json)
{"v":1,"scene":"to-do","kb":true,"open":["calendar"],"state":{...},
 "t":[{"id":"2:125","do":"type","label":"Add a to-do","focus":true},
      {"id":"2:90428","do":"tap","label":"Mark done","near":"Book the dentist"}, ...]}
-> 202 {"ok": true, "screen": true}
```

`seq=99999` is out of range on purpose: a plane that does not read the digest
refuses it untouched (422 on a backend, a chunk of no session on the cloud)
and the turn goes on as before. Each target is an element a tap, a field or a
scroll reaches, its `id` `<node>:<key>` (and `:<scene>` for the layout's
own), `do` `tap` / `type` / `pick` / `scroll`, and what it says: `text`, a
`label` (`aria-label`, `title`, `alt`, a field's placeholder), `near` (the row
it sits on), `focus` for the field with the keyboard. What the plane holds of
the scene (its custom events, docs/events.md) and of the frame (its other
scenes) it does not send.

The cloud reads the frame's scene set as the digest comes, while the talking
goes on: for a frame with 132 scenes that read was over two of the seconds
between the transcript and the answer (2026-12-23). A backend has the set on
the frame's row.

At the closing chunk, after the transcription, the plane asks **a small
OpenAI model** (`gpt-6-sol`, no reasoning, on the key the turn transcribes
with; metered on the cloud) one request of closed questions (`app/utils/voice_actions.py`,
`src/lib/ai/voice-actions.ts`, pinned together by
`docs/voice-action-fixtures.json`):

- `kind`: dictating into the field with the keyboard, Enter there, words into
  a field, a field cleared, a press, an action (the scene's custom events, `back` / `forward`
  when it hears them, and the frame's own, below), another scene or window, several
  things, something else — and the scene's `fallback` event when it has one;
- `press`, `field`, `action`, `scene`: which one, each with "None of these";
- `words`: which of the utterance's readings is the text to type (the whole
  of it, without "add" in front, without "to the list" behind, a rename's new
  name: `text_candidates`);
- `several` (more than one thing asked), `absent` (about an item that is not on
  the screen), `submit` and `replace`: yes / no.

The answers are a strict JSON object whose schema is the same for every screen:
OpenAI compiles each schema it has not seen, which would make a new screen
slow. An answer that names something offered, and is not "several", "absent" or
"something else", is the turn: the reply carries the frame's **`events`** and no
chat runs. On the eval's 231 decisions (77 requests three times, 2026-12-23) it
had 94% right at a median of 1.0 s; about half the misses were a memo typed into
Text memos' own field instead of handed to its event. Two lines of its prompt
were written for misses of that same eval.

```
200 {"ok":true,"transcript":"Add milk.","reply":"Added “Milk”.","tools":["voice_action"],
     "events":[{"name":"uiAction","payload":{"target":"2:125","do":"type","text":"Milk","submit":true}}]}
```

The frame dispatches them in order from the origin `voice`
(`fos_events_dispatch_from_plane`), before the render the session releases:
`uiAction` (docs/events.md), a custom event with `{text, at}`,
`setCurrentScene` (a desktop's window brought to the front is the same).

**The frame's own actions** are there on every scene, in the decision and in the
chat's `scene_action`:

| Said | Action | Event |
| --- | --- | --- |
| "go home", "the scene list", "the table of contents" | `home` | `sceneSwitcher {stay, home}`: the list, or the first page of a layout's own home (docs/scene-layouts.md) |
| "this scene's settings" | `scene_settings` | `sceneSettings {page: "scene"}`, where the scene has public fields |
| "settings", "frame settings", "Wi-Fi settings" | `frame_settings` | `sceneSettings {page: "frame"}`, unless the owner keeps the frame's settings off its screen; its first row is the scene's |

Over the settings only `home` is offered: asked for again, they would close.

Anything else — several things, a question, a new scene, an unsure answer, a
decision that failed or took over 5 s — is the chat turn, which then has the
screen in its context and three more tools: `press {target}`, `type_text
{target, text, submit?, replace?}` and `scene_action {name, text?}`, each adding
an event to the same `events` (so "add eggs and bread" is two `type_text`
calls). All three, and the fast path, answer to **Use installed scenes**.

The exchange is the three voice chat
rows as ever; the log row is `voice_action {"did": {...}}`.

The samples: **To-do** (its circle and bin say `title="Mark done"` /
`"Delete"`: "add milk", "tick off the dentist", "delete the bike light one",
"rename X to Y") and **Text memos** (its `voiceMemo` is the scene's
`fallback`: what matches nothing on the screen is saved as a memo).
`cloud/apps/auth-web/evals/voice-actions` measures the decisions, `--model` with another model.

## What is not here yet

- **Editing an installed scene in place.** `change_scene` never writes a saved
  scene: the changed copy is a preview the owner installs next to the
  original. "Change the clock and keep it" is two steps, the second in the
  workspace.
- **Word-by-word transcription.** The audio streams up while the user talks,
  so the only wait after the release is the transcription and the turn
  itself; the transcription itself starts at the release. OpenAI's Realtime
  transcription sessions would give partial text while speaking.
- **A spoken or drawn reply.** The Waveshare PhotoPainter and 13.3E6 have a
  speaker behind an ES8311 codec (`embedded/esp32/README.md`); with an I2S
  playback path the reply could be read out. On a fast LCD the reply could be
  drawn as an overlay (the local-network-access code box is the pattern).
- **Pi frames.** No key hold in the Linux gpioButton driver (the `voiceChat`
  command is logged as unsupported there), no ALSA capture.
