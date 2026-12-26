# Per-photo color profiles (`<image>.frameos.json`)

A photo in the assets folder may sit next to a small JSON sidecar that says
how it should be graded before the panel dither sees it. The Assets panel's
**Set colors** editor writes the file and previews it; the runtime applies it
whenever it loads that photo. The editor's **Auto** is a preset: it fills the
Whites and Blacks sliders in from the photo's histogram, so a saved profile
is always plain sliders and the runtime has nothing to measure. The two implementations are mirrors and must
stay in step:

| Side | Code | Pinned by |
|---|---|---|
| Runtime (Pi, ESP32, wasm) | `frameos/src/frameos/utils/fos_asset_colors.c` (the arithmetic, one file for every host) under `utils/asset_colors.nim` (the sidecar's JSON, the palette, which rectangle is fitted) | `utils/tests/test_asset_colors.nim` (parity vectors) |
| Editor preview | `frontend/src/utils/assetColors/{profile,adjust,dither,devicePalette}.ts` | `cloud/apps/auth-web/src/test/shared-spa/asset-colors.test.ts` (same vectors) |

## Why

A six-color Spectra panel's measured white is `#b2c1c0` (178, 193, 192).
Everything in a photo brighter than that quantises to solid white and the
diffused error is clipped away: the highlights go flat. Pulling **Whites**
down, or switching on **Auto**, keeps the photo inside the range the panel can
actually show, so the dither has something to work with. The rest is ordinary
grading, per photo, with a preview that runs the panel's own dither.

## The file

`photos/cat.jpg` → `photos/cat.jpg.frameos.json`, next to the image, in the
same folder. The name is deliberately **not** dot-prefixed: every device write
path refuses hidden names (the cloud hub's `asset_put`, the ESP32, the admin
upload sanitiser), and the sidecar must travel through the same verbs an image
does. The Assets panel hides it from the tree (it is an icon on the photo's
row), renames and deletes it with the photo, and the image apps never pick it
up as an image.

```json
{
  "version": 1,
  "colors": {
    "exposure": 0.4,
    "contrast": 25,
    "whites": -30,
    "blacks": 15,
    "saturation": 20,
    "shadows":    { "luminance": -10, "r": 0, "g": 0, "b": 20 },
    "midtones":   { "luminance": 0,   "r": 10, "g": 0, "b": 0 },
    "highlights": { "luminance": 15,  "r": 0, "g": -10, "b": 0 },
    "hues": {
      "red":   { "hue": 40, "saturation": -30, "luminance": 20 },
      "green": { "hue": -50, "saturation": 60, "luminance": -20 }
    },
    "palette": ["#191426", "#b2c1c0", "#c7bb00", "#6b1119", "#18539a", "#2a5531"]
  }
}
```

Every key is optional and neutral when missing; unknown keys are ignored, so
an older runtime reads a newer file. Sliders are `-100 .. 100` except
`exposure` (stops, `-3 .. 3`) and each hue range's `hue` (degrees, `-180 ..
180`). Hue ranges are `red, orange, yellow, green,
aqua, blue, purple, magenta`. An `auto` key from the first editor build is
ignored. `palette` is `["#rrggbb", …]` or `[[r, g, b],
…]`; one bad entry voids the whole override. A sidecar over 64 KB, or one that
does not parse, is treated as absent — a broken sidecar never takes the photo
down with it.

## The pipeline

Per pixel, channels as floats `0 .. 1`, in this order (`adjustPixel` in both
implementations):

1. **Exposure** — `× 2^stops`.
2. **Blacks / Whites** — `blackPoint = -blacks/100 × 0.4`, `whitePoint = 1 −
   whites/100 × 0.4`, `v = (v − blackPoint) / max(whitePoint − blackPoint,
   0.2)`. Negative whites pulls the highlights below the panel's white; a
   white point of 1.4 is what a Spectra panel needs to take a photo's full
   range, which is why the range is 0.4.
3. **Contrast** — `(v − 0.5) × max(1 + contrast/100, 0) + 0.5`, then clamp.
4. **Tones** — with `L` the luminance, weights `shadows = (1−L)²`,
   `highlights = L²`, `midtones = 1 − shadows − highlights`; each range adds
   `w × luminance/100 × 0.5` to every channel and `w × tint/100 × 0.35` to
   its own channel. Clamp.
5. **Saturation** — `L + (v − L) × max(1 + saturation/100, 0)`. Clamp.
6. **Hues** — in HSL, for pixels with saturation above 0.001: weights are a
   piecewise-linear interpolation between the neighbouring hue centres
   (0, 30, 60, 120, 180, 240, 280, 320°). `hue` rotates by that many degrees,
   `saturation` scales, `luminance` shifts by `0.3 × S × Σ w·lum/100` (greys
   are untouched). Back to RGB, clamp.
7. Round to 8 bits. Alpha is kept.

## The automatic fit (on the frame, by default)

A palette panel cannot show a photo's whites, so the frame fits every image
it draws. `frame.json`'s `colors` block:

```json
{ "dither": "neutral", "autoFit": "default", "global": { "whites": -10, "hues": { "blue": { "saturation": 20 } } } }
```

* `dither`: `neutral` (FrameOS Neutral, the default) or `warm` (FrameOS Warm),
  the look of a color e-paper: "The two dithers" below. From 2026.12.8.
* `autoFit`: `default` (on when the panel dithers to color inks: Spectra 6,
  seven-color and four-color panels; off on full-color, grayscale and
  two-color displays), `on` or `off`. On a Pi the palette comes from the
  device name plus a six-color custom palette (`panelPaletteForDevice`), on
  the ESP32 from the display format at render time. The editor's copy of the
  rule is `panelAutoFitByDefault` in `frontend/src/utils/assetColors/devicePalette.ts`,
  which reads a cloud frame's panel from its hardware report (an ESP32 has
  no `device` setting at all).
* `global`: the sidecar's slider set without a palette, applied once to the
  whole finished canvas on every display, after the fit. Neutral by default.

The fit is applied by the **consumer**, not the producer: `apps/render/image`
and the JS runtime's draw call fit the rectangle the image landed on, right
after drawing it (`applyAutoFitToDrawn`). That covers every source — a local
file, a URL, Immich, OpenAI, a JS app's own fetch — and is idempotent, since
the canvas is new each render while a producer's output is cached for
minutes. A picture drawn straight into the whole canvas around scenes of its
own (a layout's `<yield />`, a `<Scene>`: the holding scene's `slots`) is
fitted around them (`applyAutoFitAround`): each scene's own consumer fitted
its rectangle already, and a second fit squeezed the palette's range twice
(a Spectra's white came out #949294 under the reTerminal layout, every scene
in it dithered to confetti). A system app's picture (the scene switcher,
docs/system-apps.md) is never fitted: it is the frame's own UI in the
panel's colours, as the Nim screens it replaced were, and the fit was 75 ms
of every render of the switcher on a reTerminal E1002. It takes the rectangle's luminance percentiles 0.5 and 99.5 and
solves for the Whites and Blacks that map that range onto the palette's
(`autoEndPoints`, the same arithmetic as the editor's Auto preset):

    scale = (dstHi − dstLo) / (srcHi − srcLo)
    blackPoint = srcLo − dstLo / scale,  whitePoint = blackPoint + 1 / scale
    blacks = −blackPoint / 0.4 × 100,    whites = (1 − whitePoint) / 0.4 × 100

A linear profile (exposure, end points, contrast — the fit always is) runs
as one 256-entry lookup table per channel (`linearLut`), three lookups per
pixel, and the histogram's luminance is integer arithmetic (the weights are
whole hundredths; only an exact .50 tie asks the float sum), which is what
makes it affordable on every render of a 13.3" panel on an ESP32: its FPU
has no double precision, and the float version cost ~12.5 s a fit on a
reTerminal E1004 (1200x1600, two fits a render under a layout), with the
render task never letting its core's idle task run (the task watchdog).
Both loops go a row at a time and breathe (`breathe()`, as pixie's do), and
the render line's probe shows the fit as `fit`. Nothing is allocated beyond
a 1 KB histogram; there is no second canvas.

A photo whose sidecar the producer applied is marked (`markImageGraded`, a
ring of weak pointers cleared on a scene change) and the consumer skips the
fit for it: explicit sliders win. Non-photos drawn through `render/image`
(QR codes, icons, charts) are fitted too; pure black and white are
unaffected, mid-greys compress a little, by choice.

In the editor, a photo without a sidecar opens on the Auto preset when the
frame's fit is on for its panel: what it shows is what the frame does.
Saving it untouched changes nothing; moving a slider opts the photo out.
The Adjustments select is **None**, **Auto** or **Custom**, derived from the
sliders.

The ESP32 keeps the block as compact JSON in its config (`fos_config_t.colors`,
NVS), fed from the backend's settings poll (`frame.colors`) or the cloud's
`set_settings`, and pushes it into the Nim runtime every pass like
`scalingMode` (`fos_nim_set_colors`), so it applies live.

The cloud's scene preview (scenes.frameos.net) does the same on the finished
frame while a panel is chosen: **Auto colors** (on by default) and a
**Fine tuning** slider set run through the `beforeDither` hook of
`frameos-wasm`'s `FrameOSPreview` before the browser-side dither. The
preview has only the finished frame, so the whole picture stands in for the
photo; both are display only and remembered per browser.

## The two dithers

"Dither" in a frame's Colors settings, on panels of color inks:

* **FrameOS Neutral** (`neutral`, the default): the dither FrameOS always had,
  over sRGB numbers, with the fit above. Nothing below is made or kept for it.
* **FrameOS Warm** (`warm`): dithered in light, with a fit that looks after a
  photo's colors. The rest of this section is about it.

Both go through one row loop (`frameos/src/frameos/utils/dither_rows.nim`),
`uint8` rows for Neutral and `int16` rows for Warm. The choice is one flag a
thread (`setDitherWarm`, set by `setFrameColorSettings`), and a Pi's driver
library, which has a copy of its own, is told before each render
(`frameos_driver_set_dither_warm`, optional: an older library draws Neutral).

Warm was judged picture by picture on a 13.3" Spectra 6 beside the old dither
and OpenDisplay's (2026-12-23). **It is written twice: the runtime's, and one
port for the previews.**

* What a plane renders for a panel (a thin client, a board set to render on the
  server, a USB disk, a virtual frame on a display) the wasm runtime dithers
  and packs itself (`frameos_wasm_pack_panel`, docs/server-rendering.md
  "Packing"), so neither plane's packer knows Warm. A runtime from before it
  draws Neutral, fit and dither.
* What a page draws for the eye (the settings' preview, the photo editors, a
  frame's scene previews and tiles) goes through `fitToPanel` and
  `ditherToPanel` (`frontend/src/utils/assetColors/panelLook.ts`), whose Warm
  is `inkLight.ts`. `docs/ink-light-fixtures.json` pins it to the runtime:
  `test_asset_colors.nim` writes it (`INK_LIGHT_FIXTURES=write`) and
  `asset-colors.test.ts` replays it. A change to `ink_light.nim`, to Warm's fit
  or to Warm's rows changes the port and the corpus with it.

A scene previewed with no frame (the store) and a virtual frame without a
display have no `colors`, so they are Neutral.

A panel of color inks (Spectra 6, seven colors, black / white / yellow / red)
is dithered in light (`frameos/src/frameos/utils/ink_light.nim`; every
palette whose colors are a body in RGB; `inkLightFor` is nil for the others and for Neutral). The eye
averages the light of the dots, and the average of two sRGB numbers is not the
number of their average light: a flat grey of 96 came out like 120, and faces
washed out. The error rows hold linear light, 12 bits a channel; the ink is
picked by the distance between sRGB numbers, as before. Black and white, greys
and black / white / one accent dither as they did.

* **A color the inks cannot mix keeps its hue.** It moves towards the grey of
  its own brightness until the inks reach it. The nearest mix by distance
  turned the lit side of a face yellow. Where staying as bright would cost
  most of the color it gets darker instead (`InkLightWeight`), so a pure red
  is the red ink's red, not pink. A blue keeps more of its brightness
  (`InkBlueLightWeight`): a flag's white in the shade, a little blue in the
  photo, was grey, and a ray could not be told from the blue sand under it.
* **A bright yellow is taken as it is**, without the panel's white in it: that
  white leans green, which put a pale yellow past what the inks mix, and it
  went grey with a hard edge. A yellow that leans green (leaves) is left out.
* **A pure red, yellow, green, blue or cyan aims at its own ink**, cyan (which
  has none) at 45 % blue, 35 % white and 20 % green. Hue and brightness alone
  made yellow an olive and cyan nearly white. The bands are narrow (9 to 32
  degrees of hue, from a saturation of 0.6 up): every saturated color sent to
  an ink made an orange hat tan. A palette has the bands of the inks it has.
* **White is the white ink and black the black ink, solid**, and so is every
  ink's own color: such a pixel takes no error from its neighbours and passes
  none on.
* **Grey is the panel's own white, darkened.** Spectra 6's is a little cyan. A
  true grey beside it needs red dots, and faces came out red. A dark grey has
  six tenths of that tint (`InkDarkPaper`): with all of it brown hair and
  shadows were green.
* **The pick is jittered by up to 40 levels of interleaved gradient noise**,
  not the 8 of the hash the other palettes have: a cheek lay in one uniform
  patch of red and green dots with those.
* **The automatic fit is in light too** (`lightFitLut`): the same percentiles
  go to the panel's darkest and brightest inks, and a midtone keeps its share
  of the light between them, then lifted by a power of 0.75 of the sRGB
  numbers (without it faces were too dark, with the old fit bleached), and
  near whites a little more, so they are white and not grey dots. The editor's
  Auto preset is sliders and stays as it is.

### What the fit does to a photo

On color inks the fit also looks after a photo's colors (`photoRow` in
`ink_light.nim`), each part judged on the panel beside the photo:

* **Warmth**: an eighth of the light by which blue is less than red comes off
  the blue, so skin and wood get warmer. Greys, blues and grass stay, and so
  does pink: the warmth made lips red.
* **Leaves and grass** go more than half of the way from green to yellow and
  lose a fifth of their blue. As they were, they came out too green; with less
  color altogether a forest was cold.
* **Skin** loses a fifth of its color, gets a little lighter in the shade and
  a tenth darker where it is bright. Lips lose more, or they stood out red. A
  red jacket is too saturated to be skin and stays red.
* **A pale blue nearly as bright as the white ink** is made whiter.
* **Sharpening**: half of how much a pixel is brighter or darker than what is
  around it (`sharpenRow`, a 9 x 9 blur, 24 levels at most) is added, so
  leaves have detail. Skin in the shade gets twice as much, or a small face
  there had no eyes; the brighter the skin the less, for it gets rough: the
  brightest gets about what leaves do.

It is done in place, a row at a time, with 36 bytes a pixel of the width kept
(43 KB on a 1200-pixel canvas), never a second picture. A grey canvas gets the
curve alone. What is drawn over a fitted photo in the same render and leaves
some of it to see, a caption or a picture with holes, is not fitted at all
(`fittedPhotos`): the photo got paler and lost color each time.

Where a color goes is read from an 18³ grid of sRGB (17 KB, worked out once
per palette and thread), between the four corners around it; whether the inks
can mix it is integer arithmetic against the hull's faces. Counted in ESP-IDF's
ESP32-S3 emulator, not timed on a board, in instructions a pixel: the pack 833
(Neutral 419), a photo's fit 411 (Neutral 51), and beside that 2.5 M a photo
for its curve (1.6 M) and 28 M for the tables, once per boot or wake. The
working rows of a 1200-pixel pack on two cores are 28.8 KB (14.4), the tables
27 KB of PSRAM. Both looks are 10.6 KB of flash more than the one was. The
emulator's clock jumps by half a million ticks now and then: take the lowest of
several runs.

## The dither palette override

`palette` replaces the colors the panel dither quantises against, for this
photo only. The runtime leaves it in `renderPaletteOverride`
(`utils/dither.nim`) when the photo is loaded; every palette dither on the
render thread picks it up through `activePalette(default)`, which also puts
the Spectra table's `(999, 999, 999)` placeholder back at index 4 for a
six-color override. It is **sticky** until the next photo without one is
loaded or the scene changes (`runner.nim`, `single_scene_host.nim`), because
the image app's output is cached for minutes and a per-pass flag would hold
only for the render that decoded the file. On a Pi the override crosses the
driver `.so` boundary through the optional `frameos_driver_set_render_palette`
symbol (`driver_abi.nim`; a library from before it keeps its built-in
palette). On the ESP32 the packer reads it directly. The wasm preview does
not dither.

Under the per-photo override sits the frame's own palette (frame.json
`palette`, the Palette section of the settings panel): the Pi driver reads it
at init, the ESP32 keeps the color list in its config (`fos_config_t.palette`,
pushed into the runtime every pass like `colors`) and fits it onto the
panel's table with the same `fitPaletteOverride` the per-photo path uses —
so a six-color list lands on a Spectra panel with the hole put back. The
automatic fit aims for that palette too (`panelPaletteForFormat`). Cloud and
backend push it from firmware 2026.10.4 on (`docs/cloud-frames-contract.json`).

## Where the runtime applies it

* `apps/data/localImage` — after decode. With a profile to apply, `contain`
  skips the decode-into-canvas path (the adjustments must not touch the
  canvas around the photo); `cover` and `stretch` adjust the canvas in place.
* The JS runtime's `loadAssetImage(path)` — same treatment.
* The JS runtime's `fetchImage(url, {colors})` — a downloaded image's profile,
  given as the sidecar's inner `colors` object (or a whole sidecar). Photos
  sends each photo's profile this way (`repo/apps/image/photoAlbum`,
  `docs/photos.md`). Same treatment, `contain` included: with adjustments the
  offered target is left unclaimed. `colors: null` means the image has no
  profile and clears an earlier palette override; without the key nothing
  about colors changes.
* Thumbnails are **not** adjusted: the `.thumbs/` cache is keyed on the image
  alone, and the preview belongs in the editor.
* The panel palette the editor previews with comes from the device name
  (`devicePalette.ts`, with a six-color custom palette winning on a Spectra
  panel) — the same table as the runtime's `panelPaletteForDevice`.

## The Assets panel

* The listing is loaded a folder at a time (`GET …/assets?folder=<rel>`,
  `""` for the root; the server echoes `folder`, an older one lists
  everything). Backend, cloud and the on-device admin API all answer it; a
  backend prefers a frame's admin API for listings and thumbnails and falls
  back to SSH (one thumbnail at a time per frame — a burst of them tripped
  sshd's MaxStartups and left every thumbnail spinning).
* **Set colors** opens the editor (`?colors=<path>` in the URL); a photo that
  has a sidecar shows a swatch icon instead. Save uploads the sidecar through
  the ordinary asset upload; Remove colors deletes it.
* Settings → **Colors** (right under Palette) holds the frame's `colors`
  block on the backend, the on-device panel and the cloud (either profile on
  2026.10.2 or newer): the "Auto color correction" select, and "Fine tuning"
  (the global sliders, previewed on the frame's current image) behind a
  toggle, folded by default.
