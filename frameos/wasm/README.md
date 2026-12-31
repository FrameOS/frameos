# frameos-wasm

Run [FrameOS](https://frameos.net) scenes in the browser through WebAssembly. The package wraps the
emscripten-built FrameOS scene runtime with a typed API and ships a minimal management interface:
a live canvas, scene switching, showIf-aware state fields, event buttons, and logs — the same
control surface a frame exposes on-device.

The package version always equals the FrameOS release the runtime was built from.

## Install

```sh
npm install frameos-wasm
```

The runtime assets (`frameos.js`, `frameos.wasm`, `preview-worker.js`) live in
`frameos-wasm/dist/assets/`. They must be served **same-origin** (the runtime runs in a module Web
Worker and uses synchronous XHR): copy that directory into your static assets, e.g. to
`/frameos-wasm/`.

## Quick start — management interface

```ts
import { mountFrameOSManager } from 'frameos-wasm'

const handle = mountFrameOSManager(document.getElementById('preview')!, {
  workerUrl: '/frameos-wasm/preview-worker.js',
  width: 800,
  height: 480,
  scenes, // parsed scenes.json (from a template zip, backup, or export)
})
// later: handle.preview.sendEvent('myButton'), handle.destroy()
```

## Lower level — just the runtime

```ts
import { createFrameOSPreview } from 'frameos-wasm'

const preview = createFrameOSPreview({
  workerUrl: '/frameos-wasm/preview-worker.js',
  width: 800,
  height: 480,
  scenes,
  canvas: document.querySelector('canvas'),
  onLog: (line) => console.log(line),
  onState: (state) => console.log('scene state', state),
})
preview.setSceneState({ message: 'Hello' })
preview.sendEvent('nextPage')
preview.buttonDown('A') // ...and preview.buttonUp('A') when it is let go
preview.selectScene('sceneId')
preview.destroy()
```

### Buttons

`preview.buttonDown(label)` and `preview.buttonUp(label)` hold a button the way a frame's
GPIO key is held: the scene gets the `gpio` edges, `down` the moment it is pressed and `up`
(with `durationMs`) when it is let go, and the runtime makes the `button` `press`,
`doublePress` or `longPress` those edges add up to, timed as on a frame. A preview button has
no pin; the label tells keys apart. Call them from `pointerdown` and `pointerup` (capture the
pointer so a release off the button still counts). A runtime bundle from before `gpio`
(`preview.runtimeInfo.gpioEvents === false`) gets one `button` per press, on the release.
`mountFrameOSManager` holds its `button` event buttons this way.

### Pointer input

```ts
const detach = preview.attachPointerInput(canvas) // the painted canvas, or any mirror of it
```

The pointer over the canvas reaches the scene as the events a frame's mouse or touchscreen
sends (`frameos/src/drivers/evdev`): `mouseMove` `{x, y}`, then `mouseDown` / `mouseUp`
`{button}` — 0 left or a touch, 1 right, 2 middle. The page sends positions as 0..32767 across
the picture and the runtime hands the scene its own pixels, exactly like the runner on a frame,
so a scene that hit-tests `context.payload.x` behaves the same in both places. As on a frame,
pointer events do not render by themselves: a scene that wants a new picture dispatches
`render`. Moves are sent once per animation frame and coalesced again in the worker; a press
captures the pointer, so a drag that leaves the canvas still ends with its `mouseUp`; the right
button is a button, not the browser's menu. Give the canvas `touch-action: pan-y pinch-zoom`
(or `none`) so a finger's drag is the scene's rather than a scroll.

Nothing is forwarded to a runtime bundle from before pointer input
(`preview.runtimeInfo.pointerEvents === false`): it would hand scenes the raw 0..32767 range
and render on every move. `mountFrameOSManager` attaches this for you, and scene event buttons
skip the three pointer events.

### The mouse cursor

The runtime says what the mouse cursor looks like where the pointer is over the picture: what
the scene's UI asks for with its `cursor-*` classes, a desktop window's edges their resize arrows
(`preview.cursorShape`, a CSS name; `onCursor`). On the canvas the preview paints, it shows one of
two ways: the browser's cursor in that shape (the default), or, with `drawnCursor: true` /
`preview.setDrawnCursor(true)`, the frame's own cursor drawn into the picture the way a frame with a
mouse draws it, with the browser's hidden over the canvas (`cursor: none`). Exactly one shows; a
touch shows neither, and the frame's hides 5 s after the mouse last moved, as on a frame. The
frame's cursor is put away before every frame is painted, so it is never in a frame the page keeps.
A bundle from before (`runtimeInfo.cursor === false`) says nothing and the browser's arrow shows.

### A frame of its own

```ts
const preview = createFrameOSPreview({
  workerUrl, width: innerWidth, height: innerHeight, scenes, canvas,
  windowed: true, // scenes side by side: a desktop layout's windows
  framePage: true, // the frame's own page in the scene settings
  storeUrl: 'https://cloud.frameos.net', // where the Scene store scene browses
  onReady: () => preview.chooseLayout('layout-windows-98'),
})
addEventListener('resize', () => preview.resize(innerWidth, innerHeight))
```

`windowed` runs the scenes side by side as a Pi does, so a desktop layout
(Windows 98, Tiling, macOS, BeOS, Classic Mac, NeXTSTEP, OS/2 Warp, Omarchy, Commander) opens
each in a window. `chooseLayout(id)` is the layout every scene wears (`"none"` for none, `""` for each scene's
own), `resize(width, height)` a new size with everything kept
(`runtimeInfo.resize` says the bundle can), `setRenderScale(scale)` the
frame's render scale. With `framePage`, the frame page's Restart and Reboot
arrive as `onSceneEvent` `restart` / `reboot`. FrameOS Cloud's playground
(`playground.frameos.net`) is this.

### Render pacing

Renders are throttled to one per second. A scene that asks for more (a 24 fps slideshow with
`refreshInterval: 0.04`) triggers `onFastRenderRequest(intervalMs)` once per runtime start —
ask the visitor, then `preview.setFastMode(true)` to let the scene run at its own pace
(`setFastMode(false)` restores the throttle). Pass `fastMode: true` to start unthrottled.

### Browser asset folder

The runtime's `/srv/assets` — where a real frame keeps its assets — is a folder that lives in
the visitor's browser (IndexedDB, via emscripten's IDBFS). It is shared by every preview on the
same origin, survives reloads, and never leaves the browser. A fresh folder gets a few generated
sample photos so image scenes render something at once. Scenes read from it (`data/localImage`,
fonts, …) and, with `saveAssets` on (the default here), write into it.

```ts
const entries = await preview.listAssets() // [{path, size, mtime, isDir}]
await preview.writeAsset('photos/beach.jpg', file) // File/Blob/ArrayBuffer; parents created
const bytes = await preview.readAsset('photos/beach.jpg')
await preview.createAssetFolder('photos/2026')
await preview.deleteAsset('photos') // recursive
await preview.resetAssets() // wipe + regenerate the samples
```

`onAssetsChanged` fires when a scene writes into the folder (or an op completes);
`onReady(sceneInfo, assets)` reports whether the folder is persistent or in-memory.
Pass `browserAssets: false` for an empty in-memory folder instead.

### Files from and to the computer

The Files scene has Upload and Download here (`fileTransfer`, on by default; a bundle that has them
says `runtimeInfo.fileTransfer`). A file picker and a download need a press on the preview itself
(a pointer or a key on a canvas `attachPointerInput` / `attachKeyboardInput` forwards, within the
last five seconds: `previewHasGesture()`), because any scene's code can ask and a click elsewhere on
the page is not its permission. The tap on Upload is such a press, and still the page's gesture
when the request arrives a few milliseconds later, so the preview opens the picker (or saves the
file) at once. With no press behind the request, or when the page has no gesture left
(`navigator.userActivation.isActive` is false, or the browser cannot say), it calls
`onFileRequest(request)` instead: show a button whose click calls `preview.answerFileRequest()`,
and one for `preview.cancelFileRequest()`; `onFileRequest(null)` says it is over. Without
`onFileRequest` a request that follows a press is tried anyway and any other is turned down (the
scene hears `cancelled`). The files picked go into the folder the scene shows, in the browser asset
folder above. A file is saved under its name cleaned by `safeFileName` (no folders, no control or
direction-changing characters, no leading dot, 120 characters at most), which is also the `name`
the request carries.

The frame's Copy and Cut reach the computer's clipboard under the same rule: only after a press on
the preview (`writeHostClipboard`).

```ts
const preview = createFrameOSPreview({
  ...options,
  onFileRequest: (request) => showAsk(request), // {id, op: 'upload' | 'download', name} or null
})
askButton.onclick = () => preview.answerFileRequest()
```

Helpers for building your own UI are exported too: `evaluateShowIf`, `visiblePublicStateFields`,
`coerceStateFieldValue`, `sceneEventButtons`, and the `StateField`/`FrameOSScene` types.

## Notes

- `frameos.video` plays with the browser's own decoder (`video: false` turns it off): files, and
  URLs whose server lets a page read them (CORS). No `rtsp://` (`docs/video.md` "The browser").
- Scenes that fetch external URLs are subject to browser CORS unless you pass `proxyUrl` (a
  same-origin endpoint that forwards `{method, url, headers, bodyBase64, timeoutMs}` — see
  FrameOS's `/api/frames/{id}/scene_preview_proxy`). Requests go from the browser first and
  through the proxy for an origin that failed there; `proxyFirst: true` sends them all through
  the proxy, and `lanAccess: false` refuses private hosts the way a frame with local network
  access off would. A proxy refusal with an `X-FrameOS-Proxy-Refused` header reaches the scene
  as words (docs/lan-access.md).
- Apps that need host processes are not in the wasm build: `data/chromiumScreenshot`,
  `data/rstpSnapshot`. `data/localImage` reads the browser asset folder (see above).
- `index.html` in the package root is a standalone demo page:
  `npx serve node_modules/frameos-wasm` and paste a scenes.json.

## Development (FrameOS repo)

The runtime assets are built by `frameos/tools/build_wasm.sh` into `frontend/public/frameos-wasm`
(plus a `version.json` stamp: the FrameOS version the interpreter is, the release it belongs
to, and the commit) and copied into `dist/assets` by `npm run build`. Without a runtime build
`npm run build` still produces the TypeScript half and warns; publishing sets
`FRAMEOS_WASM_REQUIRE_RUNTIME=1` and fails instead. `npm run sync-version` copies the FrameOS
version out of the repo's `versions.json`; publishing refuses to run when the two disagree.

Every FrameOS release also attaches the same three files as `frameos-<version>-wasm.tar.gz`
(+ a minisign `.minisig` from the firmware signing key) — the runtime is a release artifact,
and FrameOS Cloud installs that signed bundle rather than building from `main`, so its preview
renders with the interpreter frames actually run. The bundle reports which version it is
through `frameos_wasm_version()` (`runtimeInfo.version` / the third `onReady` argument here).
