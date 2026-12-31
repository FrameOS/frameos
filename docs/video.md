# Video

*Written 2026-11-24, FrameOS 2026.11.15.*

A frame on a Raspberry Pi plays video: a folder of files left playing for
ever, a camera, a stream, Immich's videos, old films. FFmpeg decodes, in a
process of its own on the other cores, and scales each frame to the size of
the box it is drawn in; the runtime copies the frame that is due into the
canvas and repaints that box alone. In the preview and the playground the
browser decodes ("The browser"). An ESP32 does not play video: every call says
so and draws nothing.

## The API

A video is an image ref, like a canvas (`docs/jsx-ui.md` "Canvases"): the
app's video called `key`, the same picture every render, whose pixels the
player changes.

```tsx
export function get(app) {
  const video = frameos.video('main', { src: 'videos/beach.mp4', loop: true })
  return <img className="w-full h-full object-contain" src={video} />
}
```

- **`frameos.video(key, options)`**, called every render with the options as
  they are now. `src` is a file in the assets folder, as `readAsset` takes it
  (`storage` too, and the app's asset permission decides what it may read),
  or an `http(s)` or `rtsp(s)` URL. A new `src` under the key stops the old
  one and starts at `start` seconds; its last frame shows until the new one's
  first. `paused` holds the picture (the first frame shows when it starts
  paused). `loop` plays a file from its start again, opens a stream that
  ended again, and one that failed (a camera not on yet) every 10 s, its
  `error` showing meanwhile. `fps` is the most frames a second it is decoded at (30 by
  default, 60 at most): less is less work. `fit` (`contain`, `cover`, `fill`)
  wins over the `<img>`'s `object-*` class, which decides otherwise:
  `object-contain` (black bars), `object-cover` (cropped), `object-fill`.
  `headers` go with an http(s) request (an API key). `volume` (0 to 1, 1 by
  default) is its sound's share of the frame's volume and `muted` plays none
  ("Sound", below).
- What it returns: `{ __frameosType: "imageRef", id, width, height, video,
  src, state, time, duration, live, videoWidth, videoHeight, fps, decoder,
  fast, audio, error }`. `audio` is true while its sound is heard. `decoder` says what decodes it (`software`, `h264_v4l2m2m`,
  `vaapi`) and `fast` whether with a slow decoder's shortcuts ("Hardware").
  `state` is `loading` until the first frame, `playing`, `paused`, `ended`
  (the last frame showed; never with `loop`) or `error`. `duration` is null
  for a live stream or a source that does not say. `id` is 0 when it cannot
  play at all (an ESP32, the preview, a file that is not there, a URL the
  network guard refuses): `error` says why and an `<img>` of it draws nothing.
- **`frameos.seekVideo(video, seconds)`**: from there. **`frameos.releaseVideo(video)`**:
  stops it now. It also stops when the interpreter goes, and an app holds 4
  at most (a fifth key stops the oldest).
- **`frameos.videoInfo(src, { storage, headers })`**: ffprobe's word on it,
  `{ width, height, duration, fps, codec }` or `{ error }`, without playing.
  Blocking: a file answers in tens of milliseconds, a URL may take seconds.
- **`frameos.videoFrame(src, { at, width, height, fit, keep, timeout, whole, storage, headers })`**:
  one frame `at` seconds in (0 by default) as a picture `{ image, width,
  height }` or `{ image: null, error }`, decoded at that size (the canvas's
  by default, `cover` by default). `keep` holds it for later renders as
  `fetchImage`'s `keep` does (a thumbnail). `whole` is the frame at the
  video's own size, not scaled or cut to a box (ffmpeg writes a BMP, which
  says its size; `width` and `height` then only bound the decode of a frame
  far bigger than them, as a photo's decode is bounded): what the RTSP
  snapshot node answered, for `placeImage` to place. Blocking, one ffmpeg per call:
  `timeout` is how many seconds it is waited for, and how long a source
  that says nothing is given (a second to two minutes, `stillWaitMs`; 15 s
  for a URL and 8 s for a file when the call states none). The render
  thread is what waits, so two minutes is the most: the service's watchdog
  restarts a frame after 900 s without a heartbeat.

- **`app.frame.video`** says whether it plays here at all: true on a Linux
  frame with ffmpeg and in the browser, false on an ESP32 and a preview of
  one, on an Android frame and on a Pi without ffmpeg. A scene offers a film where it is true, never
  by reading an error's words.

A JSX UI draws a video; a root `<svg>`'s `<image href>` of one does not. The
`<img>` needs a size from its classes (`w-full h-full`, `flex-1`), as a URL's
does: the frames are decoded at it.

The scene guide's "Video" paragraph is what an author reads; the editor's
declarations are `frontend/src/utils/appTypeDeclarations.ts`.

## How it plays

Three parties, and no ref between them (`frameos/video/player.nim`):

- **ffmpeg**, a child process (`video/args.nim`):
  `-i <src> -vf fps=F,scale=…[,crop=W:H],setsar=1 -f rawvideo -pix_fmt X pipe:1`.
  Every frame comes out at the size it is drawn at, so the draw is a copy:
  `cover` crops to the `<img>`'s box `W` x `H` (in panel pixels), `fill`
  stretches to it, and `contain` comes at the picture's own size in it
  (`frameSize`), which the player puts in the middle of the box on black
  painted once (`take`): the bars are never scaled, piped or copied, and a
  frame repaints the picture, not them. A source ffprobe gave no size is
  padded to the box (`pad`), as a still (`videoFrame`) is. `X` is the
  canvas's own format: `rgb565le` for a 565 canvas (a HyperPixel), `gray` for
  a grey one, else `rgba` (pixie's RGBX). `F` is the source's rate, at most
  the app's `fps`, held constant by the fps filter, so frame `k` is at
  `k / F` seconds. Decoding runs `cores - 1` threads at nice 5: the render
  thread and the web server come first. A file that loops is one ffmpeg
  (`-stream_loop -1`, no gap).
- **The reader**, a thread of the player's own. It probes the source with
  ffprobe (duration, size, rate, rotation), starts ffmpeg, and reads its
  frames into a ring of 2 to 8 (32 MB at most: 8 frames of a 720p box, 3 of a
  1080p one). A full ring blocks it and ffmpeg with it, so a video nobody
  takes frames of costs no CPU; after 6 s of that (a paused video, a scene
  switched away) it stops ffmpeg and lets the ring go, and the next take
  starts it again where it was. It restarts ffmpeg on a seek, a new size, a
  new fps, and at the end of a URL that loops. Its stderr is kept for the
  error, the source named by its origin (`redacted_url.nim`): a camera's URL
  carries its password.
- **The render thread**, in `fillVideos` (`js_runtime/js_video.nim`) after the
  layout: for each `<img>` of a video, the size it got, the frame that is due
  copied into the player's image, and the scene's `nextSleep` set to when the
  next frame is due. The player's image is registered as a canvas
  (`utils/canvas_log.nim`), so a new frame repaints the video's box and
  nothing else of the UI (`utils/svg_frames.nim`).

The clock starts at the first frame shown. The newest frame whose time has
come is shown, the older ones dropped unseen. A render that comes more than a
second after the last one that drew the video (a list over it, another
scene) moves the clock on by the gap: the video waits, as for a pause, rather
than skipping. Frames more than 1.5 s behind the clock (a source the Pi
cannot decode in real time) move the clock to them, so the time shown stays
true. A live source (no duration) shows the newest frame there is, and a
camera (`rtsp`, `rtsps`) is never made to wait: when the ring is full its
oldest frame goes, because what is not read queues up in the connection and
the picture is that much behind for good. One whose renders take under four
tenths of its frames for 4 s, or whose decoder makes under 85 % of them, is
opened again at a rate it keeps (`liveRate`: half more than are shown, 5 a
second at the least). A 30 fps doorbell on a Zero 2 W (2026-12-22, in
software, 1080x1080) was made at 18.5 frames a second and shown at 6: 20 s
behind, all four cores busy, 70 C. At 10 a second nothing queued up, ffmpeg
took 8 % and the board was at 54 C. One a bad network left behind is opened
again ("A camera that fell behind", below). A camera's next render is asked for when
its next frame should be in (`cameraWait`), not a whole frame after the last
render ended. For anything else the wait
asked for is the next frame's time less how late renders have been coming
(an average), so frames land on time. A frame not decoded yet (a decoder
behind the clock) is waited for until the decoder's next one should be in
(its last one's arrival plus how long it takes to make one, an average the
reader keeps), a frame at least and a second at most, nothing taken off
(`renderWait`): a render sooner shows nothing new, and on one core it takes
the time the decoder needs. Before that rule a Pi Zero rendered back to back
every 2 ms and ffmpeg got a fifth of the core. After the last frame one more render is
asked for, so the app's `get()` sees `ended` and can move on.

**A camera that fell behind** (`video/live_lag.nim`, `tests/test_live_lag.nim`).
A camera is read over TCP, so what a bad network holds up still comes, all of
it and in order: after a Wi-Fi stall of ten seconds the picture is ten seconds
old until the link has room to spare. Its ffmpeg says twice a second how far
into the stream it got (`-progress`, by the stream's own times, so a camera
that states the wrong rate is not taken for a late one). A picture 3 s further
behind the clock than it was at its best, for 2 s with the stream coming in,
is given up and the camera opened again, which starts at now; the last
picture stays until the first new one. Nothing is opened again while nothing
comes in (ffmpeg gives up a silent camera after 15 s), nor in a connection's
first 10 s, twice as long after each that fell behind again, a minute at most:
a network too slow for the camera shows less the more often it is opened. A
camera that sent nothing is tried again in 10 s and is no fault of the
hardware decoder's, which a slow connection used to turn off for the player.
One that could not be asked what it sends when the player started (a frame up
before its network) is asked again every 10 s and opened once it answers: its
codec decides the decoder, and opened unknown it would stay in software.

A scene's `get()` runs every frame: keep a player's light (no `fetch` in it,
`useFetch` or `remember` for what it shows besides). On a desktop of windows
the desktop around a playing window does not run (`rhythmVisitChrome`). The
runner tells the web sockets about a new picture once a second, not every
frame (`runner.nim`, as for a scene under a second). A video on a display
plane ("Planes") is not drawn by renders at all, and its scene renders about
once a second.

## Planes

On a Raspberry Pi whose panel is a vc4 DPI output (a HyperPixel), a video
can be shown on one of the display's overlay planes (`video/planes.nim`): the
display's scaler (the HVS) scales the frame and turns its YUV into RGB as it
scans the panel out, so the CPU neither scales, converts, renders nor pushes
it. ffmpeg writes YUV420 at the source's own size (`decodeArgs` with `plane`:
no scaler, `-pix_fmt yuv420p`) straight into one of three of the plane's
buffers (DRM dumb buffers, the reader's, kept across a seek), and the reader
shows each when it is due by a clock of its own (pause, a resync when behind,
a live source at once), as the render thread does for the canvas.

The rule is that a plane is only ever where the picture is exactly right,
and the canvas plays the video everywhere else, as it always did:

- **The UI stays on `/dev/fb0`.** The frameBuffer driver, the loading mark and
  the cursor write it as before, and the kernel's fbdev emulation scans it out
  on the CRTC's primary plane. The runtime opens the DRM device behind it as
  its master (the fbdev emulation is none) and puts overlay planes on that
  CRTC. When the process ends the kernel restores the fbdev's picture and turns
  the planes off (lastclose), so a crash leaves no video on the glass. Another
  program that holds DRM master (a desktop) keeps the runtime off it.
- **Which frames.** A vc4 device behind `/dev/fb0` (`vc4drmfb`) whose CRTC
  drives a DPI encoder, the one output seen right on the glass; the panel's
  kept 565 canvas (`panel_canvas.nim`); a frame that neither turns (the HVS
  cannot turn by 90 or 270) nor mirrors it. HDMI (1080p, 4K, a Pi 4 or 5's
  desktop), a 32 bpp canvas, a turned panel, a Pi 5's RP1 DPI and anything
  that is not vc4 keep the canvas. So does a video once every plane is taken
  (four).
- **Where.** A video's `<img>` is a plane when it is a clean hole of a UI that
  is drawn whole at its size into the panel canvas or a view of it: the scene
  a layout wraps (`<yield />`), a `<Scene>` hole and a desktop's window are
  views (`interpreter.drawIntoHole`), placed on the panel by the view's corner
  (`onPanelCanvas`), and a layout gives a scene a view only while nothing of
  its own is painted over it (`seekHoles`): another window, a menu, a dialog,
  the taskbar over a window make it a picture of its own, and its video the
  canvas's. In the UI itself the same rule (`seekImageHoles`): nothing drawn
  over the `<img>`, opaque, not in a scroller, no popup. Render scale and a
  refitted desktop come in through the UI's scale and the view's corner
  (`holeOnPanel`); the plane is cut to the view it is drawn in (`clipped`).
  The plane goes where the picture would be drawn (`planeRect`: contain's own
  size in the box's middle, cover's middle of the frame, fill's whole frame).
- **What the frame draws over every scene** takes a video off its plane: the
  keyboard (`frameKeyboard`, docked or in its window), the mouse cursor (drawn
  into `/dev/fb0` by `cursor_panel.nim`: one that lands on a plane takes it off
  at once, and its video goes to the canvas at the render that asks for:
  `planesCursor`, `cursorOver`), the loading mark (`hidePlanes`), the presence
  code, the control QR and the link code, and a colour correction a plane
  would not get.
- **Moving.** A video whose box moved since the last render (a window dragged,
  a desktop refitted) stays in the canvas until it stays put: no plane follows
  a drag a render late.
- **Each pass.** A scene with a video on a plane runs in every pass, a
  window's on a desktop included (`markVideoPlaneScenesDue`), so every pass
  says where each plane goes or that it must go. The runner settles them
  around the push (`settlePlanesBefore`, `settlePlanesAfter`): before the
  frame goes up, a plane no video claimed in the pass, one that moved and all
  under what the frame draws over the scenes go off; after it, the rest may
  show. No frame of a plane is ever on the glass over what the new picture
  put there.
  Such a pass is the video's own clock, which nobody waits for: it puts no
  loading mark up (`videoOnPlane`), which would take every plane off (a Pi
  Zero's pass takes about the mark's 200 ms: a 360p video played 15.9 frames
  a second instead of 24 until 2026-11-25).
- **Back to the canvas.** A video under the UI again (the Video player's
  controls) relaunches in the canvas with the plane's frame copied into its
  image first, so the picture does not step back; the plane goes once that
  pass is on the panel. A plane the display would not show (a size its scaler
  refuses) or no room for its buffers keeps that player in the canvas.
- **What the canvas holds.** The plane's frame is copied into the player's
  image once a second and when it pauses or ends (`PlaneCopySeconds`,
  `yuvInto`): what `GET /image`, the scene snapshot and the web sockets show,
  and what is there the moment the plane goes. The scene renders that often
  for it; nothing else of the video is a render's.
- **The copy holds no frame back.** It reads the frame on the glass, which
  is a decoder's or the display's memory the CPU reads uncached. Until
  2026-11-25 it held the player's lock while it did, 100 to 160 ms on a Pi
  Zero, and every frame due meanwhile waited: a stutter once a second. Now:
  - The render thread marks the buffer it copies (`copying`) and copies
    outside the lock. A reader fills one that is neither on the glass nor
    being copied (`nextFill`), and waits only to free that one buffer
    (`waitUncopied`).
  - A zero-copy reader gives the decoder back the frame being copied once
    the copy is done (`copied`, `copiedBack`) and goes on meanwhile. It used
    to wait: the copy of a 720p frame takes about 70 ms on a Pi Zero, so a
    frame a second was 30 ms late and one in five of those was dropped.
  - `yuvInto` reads each source row once into memory the CPU caches, and runs
    without Nim's checks.
  - The reader thread runs at nice -5 (`ReaderNice`), ahead of the render
    thread, where the runtime may set that (root).
- `FRAMEOS_VIDEO_PLANES=0` keeps every video in the canvas; the frame's log
  says once whether planes are on and why not (`video:planes`).

### Playback in the log

Every playing video logs how its frames went (`video:playback`,
`js_video.nim` `logPlayback`, from the player's `playback`): every 30 s,
and once more when another file takes its key or it is released. The
render-log pause does not hold it back.

- `frames`, `seconds` and `fps`: what was shown; `rate` is the video's own.
- `late`: frames shown more than 1.5 frame times (`LateFrames`) after they
  were due. A late frame is a stutter. A plane's reader counts them as it
  shows each frame; for the canvas, a render does.
- `worstLateMs`: the latest frame.
- `dropped`: frames decoded and never shown (too late).
- `reopened`: times a camera that fell behind was opened again (only where it
  was).
- `decoder` and `plane`: the way it played.

The bench's `video` suite judges a Linux frame by these lines
(`tools/frame-bench/framebench/video.py`, the frame-bench skill).

Measured on Cloud-W (Pi Zero W, 2026-11-25), frames more than 1.5 frame
times late in 11 s of steady play, two runs each, builds in turn:

| Clip | main | the copy outside the lock | ... and a free buffer | ... and the reader at nice -5 |
|---|---|---|---|---|
| 1080p, zero copy | 5 to 10 | 0 | 0 | 0 |
| 720p turned, the ISP onto a plane | 126 to 153 | 52 to 65 | 18 to 33 | 4 to 6 |

Then the residue the bench found, in the Video player on repeat, 30 s of
steady play after the first 30, two runs each, builds in turn:

| Clip | Before | After |
|---|---|---|
| 720p, zero copy: dropped | 5 and 9 | 0 and 0 (the decoder's frame back after the copy, no wait) |
| 720p turned: late, worst | 61 and 38, 84 and 71 ms | 0 and 0, 26 and 38 ms (the faster turn, into the plane buffer) |

The bench's `video` suite, each clip's start left out (Cloud-W,
2026-11-25): first on the build with all of that and the faster copy, then
with the two fixes below (no issue):

| Clip | Way | Frames a second | Late | Dropped | Worst late | After the fixes |
|---|---|---|---|---|---|---|
| 360p (24) | zero copy | 24.1 | 0 | 0 | 49 ms | 24.0, 0, 0, 21 ms |
| 720p (30) | zero copy | 29.8 | 0 | 7 in 35 s | 41 ms | 30.0, 0, 0, 18 ms |
| 1080p (30) | zero copy | 29.7 | 0 | 7 in 35 s | 47 ms | 30.0, 0, 0, 23 ms |
| 720p turned (30) | the ISP onto a plane | 30.0 | 29 in 34 s | 0 | 82 ms | 30.0, 0, 0, 34 ms |

A 360p video now plays all 24 of its frames a second (20 before: the copy
under the lock was where they went).

Measured on a Pi Zero W (Cloud-W, HyperPixel 4 Square, the VideoCore
decoding, 2026-11-24), frames a second into the 720x720 panel, plane against
canvas: 360p (24 a second) 24.0 against 8.4, real time with 60% of the core
idle; 720p (30) 23.5 against 6.9; 1080p 10.8 against 6.8. What is left of the
CPU is the two copies of each frame: ffmpeg's out of the decoder's uncached
buffer (63% of the core at 720p), and the reader's from the pipe into the
plane's (35%). The video on the plane through a seek with the controls over
it (the canvas, the plane back about 5 s later when they go), the next video
(a phone's tall one on a 405x720 plane), a scene switch (the plane off at
once) and back, and FrameOS stopping (the kernel's fbdev picture back, no
plane). Tests: `video/tests/test_video_planes.nim` (planes in memory: frames
shown when due, held, paused, back to the canvas, refused, buffers with
longer rows; the cut, a box on the panel through a view and render scale,
the settling around the push, the cursor; the ioctls against the kernel's
headers), `js_runtime/tests/test_video_js.nim` (a video nothing covers on a
plane, one under a box and one under the cursor in the canvas) and
`tests/test_video_scenes.nim` (the Video player in a desktop's window on a
plane, in the canvas while another window covers part of it and on the
plane again after; in a layout's yield on a plane where the yield is).

### Zero copy

Where the VideoCore decodes the video (H.264 up to 1920 a side, not turned:
`zeroCopyFits`; a turned one is below), the plane shows the decoder's own frames, and no pixel of
them passes through the CPU: ffmpeg only demuxes (`demuxArgs`, as for the
ISP path), the reader feeds the decoder (`video/v4l2_decoder.nim`), and each
of its capture buffers, a dma-buf, is imported into the display once
(`importPlaneBuffer`: PRIME and AddFB2 with the decoder's format, strides and
offsets, `importLayout`). The decoder writes NV12 at the coded size (1920x1088
for 1080p); the framebuffer ends where the picture does, so no source
rectangle shows the padding, and a picture with a corner of its own is
reached by `atVisible`.

- **Who holds what.** The decoder keeps the frames it decodes into, and the
  reader holds at most two more (`PlaneHold`): the one on the glass and the
  one waiting for its time; a third lets the decoder write meanwhile
  (`ZeroCopyHeld`). A frame goes back to the decoder only once the plane has
  moved off it: SETPLANE returns at the vblank that put the next one up. One
  the canvas's copy still reads goes back when the copy is done, the reader
  not waiting for it (`copiedBack`). Each
  is a frame of the coded size in CMA (3 MB at 1080p), which the display
  shares; such a launch makes no plane buffers of its own.
- **When.** The reader's clock, as for ffmpeg's frames (`planeStep`): a frame
  waits for its time; one a whole frame late goes back unseen when a newer
  one is decoded already, and is shown when none is; far behind, the clock
  comes to the frames.
- **A seek, a pause.** The frame on the glass when a launch ends stays there,
  the display's (its own handle on the dma-buf), until the next launch shows
  its first one or the plane goes.
- **The canvas's copy** once a second reads the frame through a mapping of
  its dma-buf, the CPU's caches synced around it (`readingFrame`).
- **Giving way.** Where the display will not import or show the decoder's
  frames, or the decoder fails, the plane plays ffmpeg's YUV from where it
  got to, as above (the `video:fallback` event, from `h264_v4l2m2m+plane`),
  then the canvas by the same rules. Failed where that then plays, no player
  of the runtime tries it again (`zeroCopyFailed`); a decoder that could not
  take the video now (`hardwareBusy`) is no fault of the launch's.
  `FRAMEOS_VIDEO_ZERO_COPY=0` plays ffmpeg's YUV on the plane instead
  (`FRAMEOS_VIDEO_ISP=0` leaves the VideoCore's devices alone, this too).

Measured on a Pi Zero W (Cloud-W, HyperPixel 4 Square, 2026-11-25): frames on
the glass a second, by the runtime's own count. Zero copy is compared with
ffmpeg's YUV on the plane and with the ISP into the canvas.

| Clip | Zero copy | ffmpeg's YUV on the plane | ISP into the canvas |
|---|---|---|---|
| 1080p (30 a second) | 24.8 | 7.9 | 14.1 |
| 720p (30) | 25.4 | 19.2 | 16.2 |
| 360p (24) | 20.4 | 22.1 | 16.5 |

Zero copy took 3 to 5% of the core for ffmpeg's demux and 22 to 27% for the
runtime, whose share is the canvas's copy once a second and its render. ffmpeg's
YUV on the plane took 58 to 60% (ffmpeg) and 37 to 39% (the runtime). The ISP
took 89 to 90% of the runtime's.

- **Four videos at once.** Four 360p videos each take a plane and a decoder.
- **More than the VideoCore decodes.** Four 720p videos are too much: its
  decoders all but stop, and afterwards its firmware makes no decoder at all
  (`failed to create component ... Not enough GPU mem?`) until the Pi restarts.
  Every player then plays in software.

### Turned videos

A phone stores its video on its side, with a display matrix that says how to
turn it. `parseProbe` keeps that as `rotation`, in degrees clockwise, the way
ffmpeg's own autorotate turns it. ffprobe's side data is counterclockwise, so a
phone held upright says -90 there and 90 here.

Neither the ISP nor vc4's planes turn a picture a quarter (both only mirror).
ffmpeg's autorotate turns each frame at its full size on the CPU, reading the
VideoCore's frames uncached: on a Pi Zero W a 15 s 720p phone clip took 66 s
to play.

So for a turned H.264 video the player drives the VideoCore's decoder and ISP
itself, as for the canvas (`ispPlaneFits`, decoder `h264_v4l2m2m+isp+plane`):

- **The ISP scales.** It makes the picture as it is stored, at the size it is
  shown (`ispPlaneSize`): the whole picture, for cover the picture covering
  the box, never bigger than the source (the display scales up), made even.
- **The CPU turns.** The reader's copy of each picture turns it
  (`video/turn.nim`): the ISP's picture is read once, a row at a time, into
  memory the CPU caches, and turned straight into the plane buffer
  (`turnYuv420Into`), four by four pixels a step: four words read, four
  written, the bytes moved in registers (`turnBytes`). The plane buffer takes
  those writes as fast as cached memory does. A 405x720 frame on a Pi Zero:
  5.6 ms to read, 6.5 ms to turn into the plane (18.7 ms for both and a copy
  after, a byte at a time, until 2026-11-25).
- **The plane is told the size.** The render pass measures the plane's source
  rectangle in the source's size; `presentPlane` scales it to the frames
  actually shown (`inFrame`).
- **The canvas turns the same way.** `ispFits` takes a turned picture too: the
  ISP's pictures in the canvas's pixels are turned into the ring, and a
  cover's middle is taken from the turned picture.
- **If the ISP gives way,** the player falls back to ffmpeg's YUV on the
  plane, which ffmpeg turns.

Measured on Cloud-W (2026-11-25) with "05 Phone portrait.mp4" (1280x720
stored, turned 270, 30 a second, 15 s) in the Video player's 720x720 box,
contained:

- The plane shows 404x720 frames at 405x720+157+0.
- The 15 s clip is on the screen for 16 to 18 s, its start included (66 s
  before). A whole round of the six sample clips is each clip's own length.
- The runtime takes 63% of the core.
- Covered, the frames are 720x1280 and the plane takes their middle 720x720.
- The picture matches ffmpeg's autorotate, in the canvas as on the plane.

## Hardware

What decodes a source is chosen for its codec (ffprobe's), in this order
(`pickDecode` in `video/args.nim`, then `ispFits`):

- **The VideoCore's decoder, driven by the player** (H.264 on a Pi 0 to 4):
  its frames straight onto a display plane ("Zero copy" in "Planes"), or in
  the canvas through its ISP ("The ISP path" below). ffmpeg only demuxes,
  and nothing of a frame is scaled or converted on the CPU. Which one a
  launch takes is `pickLaunch`.
- **A V4L2 mem2mem decoder** (`-c:v h264_v4l2m2m`): a Pi 0 to 4's VideoCore,
  through its `bcm2835-codec` (`/dev/video10`): H.264, and MPEG-2, MPEG-4 and
  VC-1 where the firmware has them. Used when the machine has a V4L2 decoder
  device and ffmpeg the decoder for the codec.
- **VA-API** (`-hwaccel vaapi`): an Intel or AMD GPU's decoder, the frames
  back in memory for the scaler. Used when there is a render node, a VA
  driver and ffmpeg's `vaapi` hwaccel, and ffmpeg can open the device: a
  driver on disk is not one for the GPU (Mesa's beside an NVIDIA card's).
- **ffmpeg's own**, on `cores - 1` threads.

What the machine has is read once a runtime (`decodeCaps` in
`video/player.nim`); `FRAMEOS_VIDEO_HARDWARE=0` leaves the hardware alone. A
hardware launch that fails (no frame, a non-zero exit in the middle, or no
frame in 20 s: a VideoCore decoder that got some of its buffers and not the
rest waited on its device for ever) is started again with ffmpeg's own from
where it got to, and once ffmpeg's own plays it, no player of that runtime
tries the codec's hardware again (`hardwareFailed`). Two failures are no
hardware's fault, and the next player tries it again: a source that was not
there at all (a camera off), and a decoder that could not take the video now
(`hardwareBusy`: `VIDIOC_REQBUFS failed`). That is no buffers ("Cannot
allocate memory": a VideoCore's are CMA, which every player and the display
share), or no decoder of its own ("Invalid argument", the kernel saying
"failed to create component ril.video_decode": a VideoCore decoding other
videos flat out did not make another in time). Each fallback is in the
frame's log once, as `video:fallback` with what gave way (`from`), what took
over (`to`), the reason and `hardwareKept`, also while the runner has paused
a fast scene's log.

**A V4L2 decoder's buffers.** ffmpeg asks for 16 coded and 20 decoded ones;
at 1080p a VideoCore's are 1.5 and 3 MB of CMA each, 85 MB a video, and on a
Pi Zero W (256 MB of CMA) the fourth 1080p decoder of four failed and another
hung. A decoder hung like that and then killed left the VideoCore unable to
make another until a reboot (every video after it played in software). FrameOS
asks for 6 and 10 (`V4l2OutputBuffers`, `V4l2CaptureBuffers`): 43 MB at
1080p, and the VideoCore decodes as fast (44 frames a second of 1080p,
2026-11-24). Four 1080p feeds at their pace into quarter boxes, a Camera
wall's, ran together with 65 MB of CMA left, and three rounds of starting
them and stopping them with SIGTERM left nothing behind. Fewer than 8 decoded
buffers had ffmpeg warn that all of them were in use.

**The ISP path** (`video/isp.nim`). Where ffmpeg's `h264_v4l2m2m` would
decode an H.264 source and the VideoCore's decoder (`bcm2835-codec-decode`)
and ISP (`bcm2835-codec-isp`) are both there (found by name, `codecDevices`,
never by number), the player drives them itself: ffmpeg only takes the
video out of its container (`demuxArgs`: `-c:v copy -bsf:v h264_mp4toannexb
-f h264`, the same input rules), the reader thread splits the stream into
access units (`video/annexb.nim`) and gives the decoder one a buffer
(`video/v4l2_decoder.nim`), each decoded frame goes into the ISP as the
decoder's own dma-buf, and the ISP's picture, at the frame's size in the
canvas's pixels (RGB565, RGBA, the luma of YUV420 for grey), is copied into
the ring: the CPU's one touch of a frame, and everything after the ring is
as above. A turned picture is turned as it is copied ("Turned videos").
`ispFits` leaves to ffmpeg a source past the decoder's 1920 a side and a
frame under the ISP's 32. `FRAMEOS_VIDEO_ISP=0` leaves the path alone. What the VideoCore needs,
found on a Pi Zero W (2026-11-24):
- Both devices are multi-planar only (`video/v4l2.nim`).
- The decoder starts only once its capture queue streams: it is set up at
  once from the size it was told, and again on its source-change event (the
  real one: 1920x1088 frames, a 1920x1080 picture).
- Frames are NV12: the ISP rounds a YUV420 stride up (a 480 px wide video's
  frames would be too small for it) and takes NV12's as the decoder writes
  it. A stride they still disagree on leaves the video to ffmpeg.
- A stream whose parameter set describes its colors (`video_signal_type`)
  can get no frame at all: a UniFi doorbell's hung the decoder of a Zero 2 W
  (firmware of April 2024, 2026-12-22), and played with those bits alone
  gone. They are taken out before a unit is fed (`withoutColors` in
  `video/annexb.nim`); no picture decodes differently for it.
- A new frame size needs a new ISP: its buffer sizes stay with the open
  device.
- The ISP's crop keeps a size and drops the corner: `cover` is the picture
  scaled to cover the box, its middle taken as it is copied (`ispSize`).
- A stream copy starts at the keyframe before a start: the frames up to it
  are decoded and dropped (`startSkip`; a slow decoder starts at the
  keyframe anyway); a source faster than the app's rate is thinned as the
  fps filter would (`keepFrame`).
A launch that fails gives way to ffmpeg's `h264_v4l2m2m` from where it got
to, and the rules above go on from there. If that decoder then plays it, no
player of the runtime tries the path again (`ispFailed`), unless the path was
busy (`hardwareBusy`) or would not do this video (`V4l2Unsupported`: a
stride, a size, a format the ISP changes).

Measured on a Pi Zero W (Cloud-W, 2026-11-24), the frames on its 720x720
RGB565 panel counted where the video's timecode changes: 720p 16.3 frames a
second through the ISP path against 6.2 through ffmpeg's decode and scale,
1080p 11.8 against 6.1, 360p 16.3 against 4.7. ffmpeg demuxing takes 4 to 6%
of the core and the reader thread 20 to 25% (the picture's copy out of the
ISP, 0.6 MB a frame the CPU reads uncached: about 8 ms); the render thread
has the rest, 66 to 77%, which is what is left ("Holes" in "Next"). The chain
alone, without the runtime, runs 1080p into 720x405 RGB565 at 37 to 42 frames
a second on 9 ms of CPU a frame, 720p at 54 and 270p at 65. Paused, the path
costs 2% of the core until the idle stop lets it go.

**A decoder that is behind.** A launch whose frames take more than 1.2 frame
times to make over its first 12 is started again where it was with a slow
decoder's shortcuts: no loop filter (`-skip_loop_filter all -flags2 fast`)
and the scaler's `fast_bilinear`, or its nearest pixel (`neighbor`) when it
makes the picture smaller (`scaleFlags`): it reads only the source's rows it
keeps, and reading a VideoCore's frames is what costs a Pi Zero most (157 ms
of ffmpeg a 1080p frame into 720x405 with the fast bilinear, 98 with the
nearest pixel; aliasing on fine detail is the price). A machine of one core (a Pi Zero, a Pi 1)
starts with them, a relaunch costing it seconds. Such a decoder also starts a
file at the keyframe before the time asked for (ffprobe's `-read_intervals
t%+#1`, `keyframeBefore`), the clock from there: an exact start decodes every
frame from that keyframe first (x264 puts them 8 s apart: two minutes of a
Pi Zero's 1080p, black meanwhile), and `-noaccurate_seek` does not help, the
fps filter dropping what it would show. A skip or a drag there lands up to a
keyframe early, as a phone's player does when it seeks fast. Measured on a Pi Zero W,
720p H.264 into its 720x720 RGB565 box (2026-11-24): 2.5 frames a second
plain at 700 MHz, 3.3 with the shortcuts; 3.2 and 4.0 at 1 GHz. A Pi left in
the `powersave` governor (an image from before the kernel's
`cpufreq.default_governor=ondemand`) decodes a fifth slower. `-skip_frame
nonref` made no frame at all of an x264 clip: not used.

What a decoder makes is scaled and turned into the panel's colours by the
CPU, unless the video is on a display plane, where the display does both as
it shows it ("Planes").

**Where.**
- **Buildroot images, Pi 0 to 4**: the kernel keeps the VideoCore's codec
  (`videocore_codec` in `backend/app/tasks/buildroot_platforms.py`: staging,
  V4L2, `bcm2835-codec`, which the shared fragment trims elsewhere) and the
  VideoCore gets 64 MB on a board of 512 MB or more (`gpu_mem_512=64`,
  `gpu_mem_1024=64`; a 256 MB Pi 1 A keeps 32), from the base image built
  after this. An image flashed before has no codec and decodes in software.
- **Raspberry Pi OS, Pi 0 to 4**: the codec is there already.
- **A Pi 5** has no H.264 block; its HEVC decoder is a stateless one
  (v4l2-request), which upstream ffmpeg 6.1 does not drive: ffmpeg's own,
  which it does well ("Where it plays").
- **Intel and AMD** Linux frames: VA-API.

**Measured on a Pi Zero W** (Cloud-W, the 2026.11.15 base image's kernel,
1 GHz, 2026-11-24). The VideoCore decodes 1080p H.264 at 37-44 frames a
second and 720p at 75, against 3.1 and 6.9 in software on its one core. What
FrameOS gets into a 720x720 RGB565 box is less, the core being full of the
rest (see "Next"): hardware against software, 4.9 against 3.0 frames a
second of 720p, 3.8 against 2.2 of 1080p, 6.2 against 4.4 of 360p. Twenty
video switches and seeks in the Video player all decoded in hardware and
left no buffer behind. Don't time `h264_v4l2m2m` with `-f null`: FFmpeg 6.1
aborts as it drains it at the end (`Assertion pkt failed at
fftools/ffmpeg_dec.c:597`, the null muxer holding every decoded buffer), and
a few of those, with runtime restarts, once left 200 MB of decoder buffers
held by no process until a reboot. FrameOS's pipe ends clean. The fallbacks
are tested against a real ffmpeg given a decoder with no device, one short
of memory and one that makes no frame (`test_video_player.nim`).

## Sound

A video plays its sound with it, at the frame's volume times its `volume`,
on the output the frame sends media to (docs/audio.md "A video's
soundtrack" and "One read"; `video/soundtrack.nim`): the ffmpeg that reads
the source for its picture writes its sound on a second pipe, so a URL is
downloaded once and a camera is one session. The picture keeps its own
clock, and the sound is moved to it after each take of the picture (held
back, skipped or played 0.5 % faster or slower, `fos_av_look` in
`audio/fos_sound_rules.c`). It plays while its picture is drawn and stops
2.5 s after the last take, so a scene switched away from or a list over it
silences it. `muted: true` carries no sound at all, none decoded. A video
unmuted while it plays starts again where it is, with its sound.
`frameos.audio` (docs/audio.md) is the same mixer with no picture.

## Network

A URL goes through `spawn_guard.nim` before ffmpeg sees it, as the RTSP
snapshot app's does: http(s) or rtsp(s) with a host, the private-network
policy of the HTTP client (a cloud frame's Local network access,
`docs/lan-access.md`), and, while that policy holds the URL, ffmpeg is given
the address the check resolved (a pinned URL, the name in the `Host` header).
ffmpeg may open only the protocols of that scheme (`-protocol_whitelist`:
`file` for a file, nothing else), and while the policy holds the URL no
demuxer that reads a list of further URLs (`-format_whitelist` without hls,
dash, concat): ffmpeg would open those without the guard seeing them. Over
http(s) it reconnects a dropped stream and gives up after 15 s of silence;
RTSP goes over TCP.

What ffmpeg opens after its first request no argument holds: it follows an
HTTP or an RTSP redirect wherever that leads, and has no option against it.
So while the policy holds the URL, every ffmpeg and ffprobe that is given it
(the probe, the picture, a still, a sound) is started through `held`
(`player.nim`), under the runtime's net guard (`frameos/net_guard.nim`,
`docs/lan-access.md` "A child process"): each connect the child makes is put
to the same policy, a redirect to a public address is followed and one to the
local network fails the video with the policy's own sentence. With the policy
off, and for a file, ffmpeg is started as it always was. Two things stay as
they were under the pin: ffmpeg says the pinned `Host` and the scene's
`headers` to whatever a redirect leads to, so a redirect to another host's
name often fails there, and over https it sends no server name (the URL has
the address), which some servers want.

A video, unlike the RTSP snapshot app, is no shell command: a cloud-managed
Pi plays one. Its scenes say `video` among their needs, never `linux`.

## Where it plays

- **Buildroot images**: FFmpeg 6.1 with ffprobe and swscale, GnuTLS for
  https, and the v4l2m2m decoders (`backend/app/tasks/buildroot_image.py`).
  Measured on a Pi 5 (Cloud-5, 2026-11-24), decoding H.264 and scaling to an
  800x480 box with three threads: a 1080p clip at 64-75 frames a second, a 720p
  one at 110-130 (`ffmpeg … -f rawvideo - > /dev/null`, about 290% CPU).
  A Pi Zero W (Cloud-W, one core at 700 MHz, the image's `powersave`
  governor) is no video player in software: into its 720x720 RGB565 box,
  ffmpeg alone made 6.9 frames a second of a 270p clip, 3.8 of a busy 360p
  one and 2.7 of 720p (2026-11-24), the scale and the colour conversion
  costing as much as the decode, 4.0 of 720p with the shortcuts at 1 GHz
  ("Hardware"). With its VideoCore decoding (a base image from 2026.11.15 on)
  ffmpeg makes 7.3 of 720p and 5.2 of 1080p there; what is left between
  that and real time is in "Next".
- **Raspberry Pi OS**: the backend's deploy installs the `ffmpeg` package when
  one of the frame's scenes plays video or uses the RTSP snapshot app
  (`scenes_use_ffmpeg` in `frame_deploy_workflow.py`). A cloud-managed Pi OS
  frame needs `sudo apt install ffmpeg` by hand: the cloud installs no
  packages. Without it every call answers "ffmpeg is not installed on this
  frame". `FRAMEOS_FFMPEG` / `FRAMEOS_FFPROBE` name other binaries.
- **An ESP32** answers every call with "Video needs a Raspberry Pi frame",
  `frameos.video`'s `id` 0 and `state` `error` (a stub of a few hundred bytes
  of the image, and the prelude's five entries). The scene need `video`
  (`frontend/src/utils/sceneNeeds.ts`: a call to `frameos.video`,
  `videoFrame` or `videoInfo`) keeps a video scene out of an ESP32's store
  (`without=video`) and off its Install.
- **The wasm runtime** plays in a page ("The browser", next). A board or
  virtual frame its plane renders, a preview of an ESP32 and any render with
  no page answer "Video plays on a Raspberry Pi frame, not here".

## The browser

The preview and the playground play with the page's own decoder, as they do
sound (`docs/audio.md` "The browser"). The runtime
(`frameos/src/frameos/video_remote.nim`) says what plays: the source, the box,
paused, the seeks. The page (`frameos/wasm/src/video.ts`) opens each in a
hidden `<video>`, draws every new frame scaled to the box, and hands the pixels
to the worker, which copies them into the video's picture and renders. The
next frame waits until that one was drawn, so a slow scene drops frames and
queues none. A video not drawn for 5 s (its scene was switched away from) is
paused.

- **Files** come from the browser's assets folder (Files, Upload), whole, as
  a blob. What plays is what the browser decodes: H.264, VP9 and AV1 in MP4 or
  WebM nearly everywhere; HEVC in some; no AVI, MPEG-2 or WMV.
- **URLs**: a page may show any site's video, but may read the pixels of one
  only when its server allows it (CORS), and most do not: those say that the
  browser cannot play them. Nothing of ours fetches a video for the page. An
  `http://` video does not play on an https page, nor does a call with
  `headers`, which a `<video>` cannot send.
- **archive.org** films play on a page on http alone, as a backend at home is.
  The page takes a `/download/` address from `s3.us.archive.org`, which lets a
  page read it but redirects to plain http; the servers behind it have no
  certificate for https. It serves no ranges, so such a film does not seek past
  what has loaded, and one whose index is at its end does not start: Archive
  films picks the Archive's own copies there. (`archive.org/cors/`, readable on
  https, is too slow and breaks off: measured 2026-12-31.) On https, the
  playground's too, the call says that it plays on a Pi.
- **`rtsp://` cameras** do not play: a page cannot open a TCP connection. The
  call says that it plays on a Pi.
- **Stills** (`videoFrame`, `videoInfo`) cannot be waited for: the first call
  answers `loading: true`, and the scene renders again when the page has it.
- **Sound** is the element's, at the app's share of the frame's volume, muted
  until the first click or key on the page where the browser asks for one. The
  frame's mixer, equalizer, `bars` and `wave` do not hear it.

## The samples

- **Video player**: the videos of a folder (`videos/` by default) one after
  another, for ever, by name or shuffled, the folder or one video again and
  again, played like a phone's player: a tap shows the controls (10 s back
  and on, pause, the video before and after, the list, a bar to drag or
  tap, which seeks when the finger lifts) and another hides them, as a few
  seconds of playing does; a double tap on the left or right third skips
  10 s, a swipe across the picture or in from the screen's edge (`back` /
  `forward`) changes the video. A gesture goes to the innermost element with
  a handler for it, so the bar and the buttons take the taps, double taps
  and swipes that start on them (a drag along the bar lifts as a swipe too),
  and the bar keeps 28 px from the screen's sides, where a press is held for
  the frame's edge swipe. The keys too (its `onEvent`: the arrows 10 s, space or K
  pause, N and P or Page Down and Up the video, Home its start, 0 to 9 a
  tenth of the way in, L the list). Where it was is kept on disk.
- **Files** plays the videos it lists: a frame of each as its thumbnail, the
  viewer playing one with a pause button and its time, the slideshow waiting
  for a video to end.
- **Immich videos**: random videos from the frame's Immich server (the
  library, an album, the favorites), Immich's own stream of each with the
  key, when and where at the start.
- **Camera wall**: up to four live feeds, a tap for one on the whole screen.
- **Video from URL**: one file, stream or camera on the whole screen, looped.
  A tap pauses a file, with a large pause mark over it; what is `live` has no
  pause.
- **Archive films**: films from an Internet Archive collection, from its
  most watched, the title and year at the start.
- **Slow movie**: a still every few minutes, each a few seconds of film
  further on (`videoFrame`): made for e-paper.
- **Webcam (RTSP)**: a still of a camera, a stream or a video file each time
  the scene renders (`videoFrame` with the settings' `timeout`). It was a
  graph around the RTSP snapshot app, which cloud-managed frames refuse.
- **Plex** and **Jellyfin**: a movie or an episode from one's own media
  server, which transcodes it to H.264 at the size it is laid out in, as one
  progressive file (Plex's `start.mkv`, Jellyfin's `stream.mp4`: never HLS,
  which the guard refuses), or plays the file as it is when it is H.264
  already. Resumed where it was left, a seek on a transcode is a new
  stream from there, and progress goes back to the server, so Continue
  watching and watched marks follow. Both browse on every frame and offer
  Play only where video plays: they state their needs without `video`.

`frameos/src/frameos/tests/test_video_scenes.nim` plays them over clips made
with lavfi (Video from URL over a local HTTP server); the player has its own
tests (`video/tests/test_video_player.nim`), and so does the bridge
(`js_runtime/tests/test_video_js.nim`, a frame repainting only the video's
box). All three skip without ffmpeg.

## Next

- **Holes**: a `<video>` drawn straight into the canvas as a `<Scene>` is,
  the UI around it not run per frame (`docs/scene-layouts.md`, `seekHoles`).
  Today the app's `get()` and the layout run every frame: with the ISP path
  that render is what holds a Pi Zero W at 12 to 16 frames a second (66 to
  77% of its core, 2026-11-24).
- **Real time on a Pi 0 to 4.** Where a 1080p frame goes on a Pi Zero W with
  the VideoCore decoding (ffmpeg's CPU a frame, `-benchmark`, 2026-11-24):
  - *Reading the decoder's frames.* Its buffers are uncached for the CPU:
    copying a 1080p frame out of one takes 42 ms, scaling it to 720x405 150
    (the same scale of a frame in RAM, after a software decode, 63). This is
    the most of it; neighbour scaling, which reads fewer of its rows, 98.
  - *Not the colour conversion*: to RGB565 and to RGBX cost the same, and 565
    is half the bytes after it (the panel is 565).
  - *The pad*: 34 ms to put the 720x405 picture in a black 720x720 frame,
    whose 1 MB then went through the pipe (9 ms), the ring and two copies.
    Gone: a contained picture comes at its own size ("How it plays").
  - *The runtime's own*: a render of 18 to 35 ms and a push to the panel of
    13 to 17 a frame (`get()` and the layout every frame: "Holes").

  30 frames a second is 33 ms a frame for all of it, so the pixels have to
  leave the CPU. Two ways, which meet in the end (the decoder's buffers
  straight onto a plane):
  1. *The ISP*: done ("The ISP path" in "Hardware"). The CPU reads 0.6 MB
     of RGB565 a frame out of the ISP instead of scaling a 1080p one: what
     is left is the runtime's own ("Holes"). Its decoder client
     (`video/v4l2_decoder.nim`) hands out the decoded frames as dma-bufs,
     which is what a plane takes.
  2. *DRM planes*: done for a video nothing covers ("Planes"), its frames
     still copied twice on the way (out of the decoder by ffmpeg, through
     the pipe into the plane's buffer: a 1080p frame is 3 MB). What is left:
     - *Zero copy*: done ("Zero copy" in "Planes"). What is left of it:
       - A cap on what all the players ask of the VideoCore at once, so it
         is never overloaded and wedged. Four 720p videos did that; whether
         ffmpeg's decoder does the same was not tried.
       - The canvas's copy of a plane's frame once a second: about 70 ms of a
         Pi Zero's core for a 720p video's (720x405 out of 1280x720), most of
         it reading the decoder's memory uncached. No frame waits for it now,
         but a turned video's reader shares the core with it.
       - A turned picture is still shown 25 to 40 ms late now and then (a
         vblank or two). Handing the decoder's next frames to the ISP before
         the reader waits was tried (2026-11-25): fewer frames late at the
         start, more in steady play.
       - The Camera wall draws a label over each feed, so its feeds stay in
         the canvas.
     - *The UI over a video* (the Video player's controls) in a plane above
       it with alpha, rather than the canvas meanwhile; and a video's name
       over it while it loads keeps it in the canvas until it plays.
     - *Other panels*: an RGBA canvas (a 32 bpp HDMI screen, which is not
       the panel canvas), and a turned panel, which the HVS cannot turn by
       90 or 270 (the frames would be turned by ffmpeg, which costs what the
       plane saves). A Pi 5's DPI goes through the RP1, which has no such
       planes; its HDMI is vc4's, for a Pi 5's software decode with no
       scaler.
- **A Pi 5's HEVC** once ffmpeg drives v4l2-request.
- **Audio**: frames have no speakers; ALSA is not in the image.
