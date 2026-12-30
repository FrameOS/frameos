# JSX UIs and forms on the frame: what is still open

*Rewritten 2026-12-29, with what was left of `forms-todo.md`. What exists is
`docs/jsx-ui.md` (elements, layout, events, fields, keys, scrolling, motion,
the retained tree) and `docs/scene-settings.md` (the forms every frame has).
Speed is `docs/perf-todo.md`. When an item ships, delete it.*

## Standing decisions

- **No LVGL** (measured 2026-08-31: +112 KB of flash trimmed to the bone, a
  second rasterizer and visual language). The whole JSX layer cost +37.3 KB
  (2026-10-26).
- **Tailwind classes, not style objects** (owner, 2026-10-25). One way to
  style; a class the reader does not know is ignored, as in a browser.
- **One rasterizer, one damage model, one background rule.** The layout emits
  a display list (greenfield 4.4) and SVG is a content type in it.
- **A retained tree, components with state** (owner, 2026-12-08), every app's
  since greenfield 4.7. A component's state lives with its interpreter; what
  must outlive it is scene state or `frameos.remember`.

## The work

1. **Layout gaps** (`docs/jsx-ui.md` "Not supported (yet)"): clipping to round
   corners (a picture in a `rounded-full` box), `z-*`, shadows on LCDs, inline
   boxes with a background inside a line of text. Each is flash on an ESP32:
   the PR's firmware-size comment decides.
2. **`<input type="checkbox">`** as an element, if apps keep building it out of
   boxes, and **uncontrolled fields** (no `value`), kept by the runtime between
   renders as a browser keeps them.
3. **Keyboard layouts beyond US** for the keyboard on the screen
   (`ui/keyboard.nim`: a page string or four a layout). Linux has the tables
   for real keyboards (`keyboard_gen.nim`); an ESP32 does not compile them.
4. **A real keyboard known by its device**: Linux's evdev knows when one is
   plugged in; today the first key typed is what puts the keyboard on the
   screen away.
5. **Motion**: transitions of text colour and of a box's size, and an app's
   own `@keyframes`.
6. **Constant elements hoisted at compile time** (Babel's
   react-constant-elements), which needs quickts to do it while it compiles
   JSX. A module-level `const icon = <svg>…</svg>` has the same effect today.
7. **Preview and editor**: scene-store lint rules for JSX (`scene-lint.ts`), a
   "New UI app (JSX)" template under `repo/apps/image/`.

## Caveats to document, not paper over

- E-paper latency is physics: on Spectra 6 a press answers in about 20 s. What
  fits it is focus, a few buttons and coarse changes, not a slider.
- Scrolling on a slow panel is a refresh when the finger lifts: a list there
  is better paged.
- The browser preview renders our layout, not Chrome's: parity between the
  preview and the device matters more than parity with browsers.
