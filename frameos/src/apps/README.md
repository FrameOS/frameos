# Built-in apps

The folders in this directory are the catalog of built-in nodes: `render/*`
draw onto the canvas, `data/*` produce values and images, `logic/*` branch
and write state. A scene of nodes refers to them by keyword (`render/text`,
`data/qr`, …), and each folder's `config.json` says what the node's fields
are: the editor draws the node from it, and the converter that writes a
graph as one app (`frontend/src/utils/sceneGraphToApp.ts`,
`docs/graph-to-app.md`) reads a node's fields from it.

No runtime runs a node any more (since 2026.12.3): what a built-in node
does is a case in that converter, written on the `frameos` API every app
has. So most folders hold a `config.json` alone. Five still have a Nim
module, for the runtime's own use: `render/text`, `render/split`,
`render/image` and `data/qr` draw the screens the runtime makes itself (the
Wi-Fi hotspot's, the boot guard's, the runner's messages), and
`data/chromiumScreenshot` is what `frameos.screenshot` calls. A new
built-in node is a `config.json` here and a case in the converter; nothing
is generated before a build.

Apps a scene carries itself are **JavaScript** (`app.ts` next to
`config.json` in the scene's `apps` map or on a node's `data.sources`); see
`docs/js-apps-and-code-nodes.md`. Scenes that bundled Nim sources (compiled
scenes) were removed in 2026.12.0; `docs/nim-to-js-conversion.md` converts
one.
