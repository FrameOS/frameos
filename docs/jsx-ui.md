# JSX in JS apps: SVG without markup, and UIs with Tailwind classes

*Written 2026-10-25. The open work is in `docs/ui-todo.md`.*

A JS app whose main file is `.tsx` (or `.jsx`) can return JSX from `get()`
where it would return an image:

```tsx
export function get(app) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 bg-slate-900 text-white">
      <span className="text-7xl font-bold">{new Date().toTimeString().slice(0, 5)}</span>
      <span className="text-xl text-slate-400">{app.config.city}</span>
    </div>
  )
}
```

Two kinds of tree come back:

- **An `<svg>`** is drawn as it is, with the subset of SVG pixie draws
  (`docs/js-apps-and-code-nodes.md` "SVG"), exactly as the same markup
  through `frameos.svg(...)` would draw it — pixel for pixel
  (`js_runtime/tests/test_jsx_ui.nim`).
- **Anything else is a UI**: boxes, text, images and SVG icons laid out with
  a subset of CSS and styled with Tailwind class names. It is laid out at the
  size of the image the node draws (the cell, or the frame) and turned into
  the display list that draws it ([The display list](#the-display-list)).

`<image width={..} height={..} color={..} />` keeps its old meaning: the plain
canvas spec `frameos.image(...)` makes.

## How it works

The JSX factory (`__frameosJsx`, in C: `js_runtime/jsx_native.nim`) makes
plain `{type, props}` objects and calls a function component on the spot, so
what `get()` returns is a tree of elements. (The prelude in
`js_runtime/runtime.nim` has the same factory in JavaScript, for a context
the C one could not be put in. It is a property of the global object and
must stay one: as a global `const` it was found before the property the C
factory is installed as, so from its first day to 2026-12-08 the C factory
was never the one a scene's JSX called.) The runtime reads that tree
straight off the JS objects (`js_runtime/jsx.nim`) into the node tree pixie
draws from (`SvgNode`, FrameOS/pixie): no markup is built in JS and none is
parsed in Nim. A UI goes through the layout (`ui/layout.nim`, with
`ui/fos_style.c` reading the classes, `ui/tailwind.nim` its Nim side, and
`ui/fos_layout.c` working out where the boxes go), which
hands back its display list (`ui/display_list.nim`); an `<svg>` is parsed by
pixie. From there both take the road a `frameos.svg` spec takes: into
the canvas the scene offered its app when there is one (no second image), the
owed background waived by an opaque full-size first box, and on an LCD only
what changed repainted ([Repainting what changed](#repainting-what-changed)).

## The display list

What the layout draws is a list of items (greenfield step 4.4): a box's
colour (a square box, or its rounded shape at a place), its border ring, a
run of glyphs (one item a text, each glyph from the glyph cache at a quarter
pixel), a picture fitted into its box, a gradient, the focus ring's stroke,
and an app's `<svg>` icon as pixie parses it, between groups that cut what
they hold to a box and move it (a box that clips and scrolls, a box that
moves: `translate-*`, `rotate-*`, an animation). Nothing is written as
attribute text and read back: until 2026-12-20 the layout emitted SVG nodes
with their numbers and colours as strings and pixie parsed them again every
render. Every number an item keeps is the one that SVG said (`q4`), and every
fill is the fill pixie made of it, so a list draws pixel for pixel what its
SVG drew (`test_svg_frames.nim`, `test_ui_layout.nim`, the e2e snapshots).
A drawing (an app that returns an `<svg>`) is a list too where a frame is
kept: one item, its document parsed as pixie parses it, two frames of it
compared element by element by pixie's `damageRects` (`drawingList`), so a
kept frame is one kind for every app. A drawing get() returns is read against
the one before while a kept frame holds that one (`jsxDrawing`'s `old`, its
elements hashed in C as a UI's are): an element that says what it said is the
node it was. pixie takes the elements those nodes were parsed into from the
kept parse (parseSvg's `previous`, by node and by what the node inherits), so
a render parses only what changed and the compare finds the rest the same by
identity: Visited World Map's parse on the AMOLED 1.75 went from 263 ms to 2
(2026-12-21). A drawing whose first paint is a rect over the whole panel
filled with a gradient of opaque stops covers it as a colour does (pixie's
`coversOpaque`): its frames are kept and repaint what changed, where they were
drawn whole (the Nixie clock's render there, 1,352 ms to 76).

Damage has one source, the items. The layout hands back the same item
objects for what did not change: a box taken back hands back its items, a
text set as before is the same glyph run, and a box emitted again takes back
the items of its own (its paint, its group, a picture, an icon) where they
say the same (`Owned` in `ui/layout.nim`). Two lists are compared by
identity, in order and where they sit (`diffLists`): an item of one that is
not the same item, under the same transform and clip and in the same order
in the other, is damage where it was and where it is, a picture given in
place since (a fetched `<img>`, a `<Scene>` drawn, a video's frame) by its
version, and a text that changed glyph by glyph (a clock's seconds are one
glyph). No element is compared with another field by field, and no list is
aligned. Nothing of an SVG stands between the layout and the rasterizer: the
items are drawn by pixie's fills and picture draw directly. A text is
compared glyph by glyph, and an `<svg>` element by element, only with the one
that stood where it stands among the items that matched: after the last item
matched before it and before the next. A text brought in front of another it
lies over has the glyphs it had, and is damage.

**A repaint is held to the whole render.** Everything a kept frame saves (the
compare, a box moved or scrolled as pixels, a frame caught up from another
buffer, a box drawn as a layer, what the layout takes back of its last pass)
is right only if the buffer it leaves is the one a whole render of the same
list gives. `utils/tests/damage_fuzz.nim` makes sequences of trees at random:
boxes, text, pictures, canvases drawn into, icons, gradients, boxes that clip
and scroll, absolute boxes that move and come to the front, elements put in,
taken out and put in another order, opacity, turned and scaled boxes. It runs
each through `layoutUi` and `renderListFrame` into one to three kept buffers,
as RGBX, a dithered RGB565, luma and the sixteen greys, as a host and as a
board, with layers and without, with a draw given up for a press and a buffer
written behind the render. After every frame the buffer is compared with a
whole render of its list and with the render of a layout that kept nothing.
In a sequence on whole pixels (square boxes, text, pictures at their own
size) every pixel is the same to the bit. Where boxes are rounded, turned,
scaled or on thirds of a pixel, a fill seen through a repaint's box lands a
few levels from the whole fill, and that is all it is given.
`test_damage_repaint.nim` runs 40 sequences and one for each rule the run
found wrong (seconds); `frameos/tools/damage_fuzz.sh` runs it for long, under
AddressSanitizer too, and prints a failing sequence reduced to the fewest
steps and the smallest tree. Three things it leaves alone, because they are
decisions: a path pixie fills at a new offset again and again is drawn at
quarter pixels from then on (`snapMoving`), so what it drew before stands up
to an eighth of a pixel from what it draws after (a sequence ends where one
turns); a shape is filled at its first sight and blended from its kept mask
from the second, and where an edge of it lies on one of the five lines a
pixel's row is sampled at, to the last bit of a float, the two differ by that
line along the edge (a frame that is not its whole render is held, pixel by
pixel, to the nearer of that and the whole render with no mask kept: a
sequence in some hundred thousand comes to that); and a box that scrolls with
no background of its own, drawn as a layer, takes its parent's flat colour
for what is behind it, whatever an earlier sibling paints into its box (the
generator gives such a box a background).

**A box that moved is moved as pixels.** An absolute box whose place changed
and nothing else (a window dragged, a popup put elsewhere) is emitted where it
was first drawn (`emittedAt`, its anchor), so what it holds is taken back as
the same items, inside a group that moves it there (`mover`: `ui/layout.nim`);
a box a `translate-*` moves by whole pixels is a mover too. A frame kept of
the list before finds the group (`groupMove`): when its first item is an
opaque square box over all it holds and it moved by whole pixels, its pixels
move (in a whole frame inside the buffer; in a desktop's chrome around holes,
whose scenes drew this pass already, from the newest other buffer, this
buffer having first taken that one's pixels where their frames differ), and
drawn is what it uncovered, what in it does not move exactly (a gradient, an
`<svg>`, a picture not in the canvas's format: a dithered panel stores those
by the pixel's place) and what else changed. A square box's shape or border
ring on whole pixels moves exactly wherever it lands, and is filled without
the rasterizer (pixie's `fillWholePixels`: every pixel it covers it covers
wholly, stored as the rasterizer stores a covered pixel), and so does a
picture copied straight (its format, its own size, opaque). A clip around it
that stays put (a desktop cutting a window at its edge) moves what showed of
it in both frames and draws what comes out from behind. What reads an item's
place reads it through its groups (`place`, `slots`), never its own x and y.
The Windows 98 desktop's 360x300 window on the Advance 7.0" drags at 7.3 fps
where it was 3.6, and one too big for the desk, cut at its edge and drawn as
a picture, at 6.2 to 7.0 where it was 1.7 (2026-12-21, docs/greenfield.md
4.5).

A list is in the UI's own units and drawn at any size, its root scaled to the
target (render scale 2, a degraded raster), as its SVG was. An item keeps
its paint bounds for the transform it was last measured under, and under the
same moved (a box that moved, a scroll) its bounds moved, a hair wider for
the rounding, not measured again; a window of a repaint draws only the items
that can touch it, from the topmost one that hides it (`hiddenUnder`).

What it saves, measured on DVD Logo Bounce (a full-screen SVG every frame)
on a laptop: the frame took 104 µs from markup and 64 µs from JSX, the
markup's reading and parsing gone; the pictures are identical. pixie reads
the DVD frame's markup in 18 µs and the same drawing from nodes in 4 µs. On
the SenseCAP Indicator the parse was ~10 ms of a 50 ms frame
(`docs/realtime-rendering.md`); the device number for JSX is still to be
measured.

## Repainting what changed

Each render builds the whole tree again, as React does; what keeps a tap
cheap is that the pictures are reconciled, not the code:

- **Text that did not change is not set again.** The layout keeps, per UI
  (its `UiMemo`, on the UI's target in `ui/events.nim`), what the last
  layout set in type: the arrangement of each text by its runs, style,
  width and alignment, and the glyph run it emitted at a place. Text that
  comes back the same is not typeset again, and it is the very same item,
  so a kept frame knows it by identity. What a layout did
  not use is let go. Each glyph is drawn from pixie's glyph cache ("Text and
  fonts"). A text node keeps two arrangements, for the last two widths it
  was set in (measured in the room its container offers, then set in the
  width it took), each with its memo entry: a label that did not change is
  not looked up by key at all, which was ~200 lookups and 10 ms of a
  Calculator tap on a SenseCAP Indicator.
- **Damage is a few boxes, from the items.** On an LCD whose canvas is the
  panel's own buffer, `utils/svg_frames.nim` keeps, per buffer, the display
  list it holds (a list of item references, the items shared with every other
  frame that has them) and the versions of its pictures, and compares the
  next with it ([The display list](#the-display-list)): what is not the same
  item where it was is damage, up to six boxes, joined where they meet.
  Matching a page's thousand moved glyphs one by one was up to 390 ms of a
  scrolled frame on the SenseCAP when the frames were SVG compared element
  by element (the Browser sample, 2026-11-24); a list is one pass over its
  items, and a page's text a run an element.
- **A box that scrolled moves.** Before any other comparison,
  `display_list.nim` `scrollMove` looks for a group of a box that scrolls
  (the same box: its key, its window on whole pixels) whose content moved by
  whole panel pixels since the picture the buffer holds, and whether moving
  those pixels gives exactly what drawing them there would. Then
  `svg_frames.nim` moves the box's rows (a `moveMem` a row) and draws only the
  strip that scrolled in and whatever else changed: a row lit under the
  finger, the bar, anything drawn over the box. What it asks: behind the
  content one flat colour, the same in both pictures (the topmost item under
  it that covers the box: an opaque square box); every item that moved the
  same item, drawn from what pixie keeps, the same pixels wherever a whole
  pixel takes it (a glyph from the glyph cache at the same quarter, a shape
  from kept coverage, a square box on whole pixels); and the move worth it (a
  moved pixel counted a quarter of a drawn one). An item that does not
  qualify is drawn again where it is and where its pixels went: a picture or
  a gradient (a dithered canvas stores them by their place), a stroke, a
  letter's outline, an `<svg>`, a shape too large for a mask or mostly off
  the panel, one that changed; one out of sight both times costs nothing. A
  step of half the box or more, in a box of half the panel or more, is a
  leap: nothing is compared and the frame is drawn whole. A box with rounded
  corners or a gradient or picture behind its content, a step of half a
  pixel, and on a sixteen-grey canvas any step that is not four whole rows
  up or down (its dither is a 4x4 matrix by the pixel's place) are drawn as
  before. `test_svg_frames.nim` "a list that scrolls" checks every frame
  byte for byte against a whole render on RGBX, dithered RGB565, 8-bit and
  four-bit grey, and that as many frames move as moved when pixie's
  `scrollDamage` matched the SVG's elements (retired with it). One thing is
  not asked, as the damage repaint does not ask it: a shape's very first
  fill, before its coverage is kept, can be a level off the kept blend in an
  edge pixel at a whole-pixel offset (a mask's rounding), and a move carries
  that pixel along where the repaint leaves it. On a dithered RGB565 canvas a
  solid fill's edge pixels are stored undithered on every path, as a kept
  mask's blit stores them. On the ESP-Mosaico a slow drag through the scene
  switcher went from 103 to 69 ms a picture when the move came (2026-11);
  a flick's steps are mostly too large to gain (`docs/perf-todo.md` "A box
  that scrolled moves").
- **A box that scrolls is a layer while it moves** (greenfield step 4.5): on
  a fast panel's RGBX or 565 canvas, while a finger scrolls it or it glides
  (`UiTarget.inMotion`), a box that scrolls only up and down, at full
  opacity over one flat opaque colour (its own background, or its parent's
  where it is in flow, or absolute inside its parent's padding box with
  nothing painted under it), inside no other box that clips, in no box
  that is moved, turned or scaled, and with no
  motion of its own, keeps its content's pixels (`ui/layout.nim` `UiLayer`,
  `utils/svg_frames.nim` `drawScrollLayer`). A box never moved has none.
  Its ring goes at the end of a render that did not draw it, before a whole
  `get()` at rest that anything but a box's own `onScroll` asked for (a
  tap's handler, a state change, the scene's interval: `UiTarget.otherAsked`),
  with its app, and whenever render memory is short: the Browser's next page,
  in a SenseCAP's memory, did not fit beside one. A list that builds the rows
  it scrolled to keeps it through that `get()` as it comes to rest (drawn
  again whole, the scene list's worst frame was 250 ms), and a box whose
  subtree drew layers is never taken back unchanged while layers are off
  (its group holds the ring's pictures, which hold the ring). The layer is a ring of rows in the canvas's format, a
  content row at its row modulo the ring's height, the box's rows and a
  quarter more where the copy budget has room (`scene_rhythm` counts it with
  the kept copies) and at least the box: a scroll moves no pixels, only the
  rows that come into sight are drawn, once, not once a panel buffer, and
  the content is compared again by its items (a scroll on the tree it has
  changes none); what changed is boxes where it lies (the content sits in no
  group of its own, whose items, many of them new, would be damage whole: a
  piece of the scene list built redrew every row the ring held). The frame
  shows it as one picture of the rows in sight, or two where they wrap,
  copied row for row (pixie copies a picture in the target's own format at
  its own size on whole pixels, and bounds it by its box, so it hides what
  is under it in a repaint box). **The ring is the canvas's pixels at every
  render scale**: its content is placed as the frame places it (the list's
  `root`), its pictures go on the canvas from the box's corner rounded to a
  pixel (`display_list.nim` `layerPlace`), and `sy` and `maxY` are canvas
  rows. A ring of the UI's own size, stretched at each picture, made every
  list slow and blurred at 1.5 and 2 (2026-12-22). What the layer redraws in sight reaches the
  frame's records through the pictures' canvas logs. The scroll shows at a
  whole pixel (a glide keeps its fractions). With no room, the ring is
  refused before it is allocated and said once (`render:layer:refused`), and
  the box is drawn as before; an allocation refused later lets the layers
  go. A pixel of a shape a strip's edge cuts can be a few levels off a whole
  render (`test_scroll_layers.nim`).
  A finger's press on such a box makes its ring before the box moves (one
  render of the last tree, no `get()`: `UiTarget.pressingScroller`), and its
  rows are drawn between frames, a slice at a time
  (`svg_frames.nim` `scrollLayersIdle`, from an ESP32's idle wait); after a
  frame that moved, so are the rows ahead the way it moved. A move inside a
  tap's slop keeps the ring. What a list's items changed is its items' rows
  (a piece of the list built is that piece), and rows that changed out of
  sight are no longer held, drawn when they come in. A ring
  is room for the decisions that keep what costs more to make again (an
  interpreter, a covered scene: `memory.headroomBesideCaches`), since the
  release hook takes it first, and the covered scene waits for the box to be
  at rest (`uiMoving`). The rings may take two fifths of render memory, the
  kept copies a quarter.
  The frame's copy of the rows in sight is one block where they are whole
  rows of the canvas's buffer, and on an ESP32 a block of 64 KB or more
  between two 64-byte aligned PSRAM buffers is a DMA copy (pixie's
  `blockCopier`, `fos_dma_copy.c`), and so is a frame copied in from another
  of the panel's buffers where it is whole rows (`copyRectInRaw`: 768 KB on
  the Advance 7.0" was 61 ms of the CPU's). A box a little narrower than the canvas
  (a layout's window, at most an eighth) gets a ring as wide as the canvas
  with the box at its column: its columns around the box are scratch
  (`Image.scratchColumns`), given the canvas's own pixels before the block
  goes, so the whole rows are one block and put back what was there; with no
  room for that width it is the box's own. Rows that are no block are shared
  with the other core (`rowsRunner`). Two pictures of a ring that wraps hide
  what is under them together: pixie joins the opaque bands that cross a
  repaint window whole as it goes down (`hiddenUnder`), and draws nothing
  they cover. On the SenseCAP Indicator a finger dragging the scene list
  (in the Windows 98 window) into new rows went from 7.0 to 7.3 fps to 12 to
  14, a second drag from 7 to 26; what is left of a frame is the copy into
  the panel (11 to 16 ms), the rows that come in (7 to 9 ms), the emit,
  parse and damage of the frame (about 7 ms), and the finger's move itself,
  its `onScroll` in JavaScript (about 7 ms).
- **A box draws only what can touch it.** Each box is repainted alone, and
  every item whose bounds miss it is skipped (a group whose clip misses it
  with all it holds): a card's box costs that card's paths, not the other
  cards' flattening and strokes.
- **A subtree that did not change goes through every stage as the same
  objects.** The layout keeps its last tree (on the UI's `UiMemo`), and an
  element whose node at the same place is the same, or equal, and that the
  pointer left as it was takes back its laid-out node: no classes read, its
  size from the layout cache (four calls kept per node, since a flex item is
  measured, then placed, and an item of a row in a column is asked three
  questions a layout; its children are placed again for its final call
  before it is drawn), and, where its place, size and opacity did not
  change, the very items it emitted, which a kept frame knows without
  comparing them. Handler numbers are part of what must match.
- **`memo(Component)`**, as React's: a component in the app's tree
  ("Components and their state" below) whose props are shallow-equal to the
  last ones it ran with does not run, and its nodes are the objects they
  were. Pass values, not functions made anew each render, and make the
  handlers inside the component. Called as a function, or where no tree
  keeps it (a drawing), it is the component.
- **The pointer alone does not run get().** A render asked for only because
  hover:, active: or group-hover: changed (no handler ran) lays the last
  tree out again with the new pointer, as a browser restyles `:hover`
  without React rendering. Any other event, a different config or the
  scene's own interval coming round runs `get()` as before.

On the SenseCAP Indicator (three frame buffers, so each is compared with
the frame from three renders back), toggling one card of the home panel in
`e2e/scenes/jsxSquareHome.json` repaints that card and the count above it:

| One card toggled | Before | Now |
| --- | --- | --- |
| Pixels repainted | 93,522 (the box from the count to the card) | 28,564 (the card, the count) |
| Raster | ~790 ms | 68–97 ms |
| The JS app's node (get, layout, parse, damage, raster) | ~900 ms | 135–167 ms |
| Render, tap to `render:done` | ~1,040 ms | ~300 ms |

The other square fixtures, the same way (`render:done`, steady): a to-do
row ticked 493 → 219 ms, a calculator key 328 → ~200 ms, the counter's +
363 → 226 ms. A frame into a buffer that holds a different scene is drawn
whole, as before.

### A render dropped for a tap

A render is a transaction: the tree is read and laid out, and nothing on the
panel or in the kept frames changes until it draws. On an ESP32, when a
press, a release or a key is waiting as a UI's render into the panel's own
buffer is about to draw (`fos_client_press_waiting`: the touch queue's
presses and releases, not a finger's moves, and the keys), the render draws
nothing: the buffer keeps what it held and its kept frame goes back, the
firmware shows nothing new (`frameos_nim_render_panel`'s 2), and its next
pass, at once, delivers the press and draws the render that answers it.
One that comes while the frame is drawn stops the draw too, at the next of
the display list's checks (its first item, then every 16th: `DrawDropped`):
the buffer is not the one on the glass, so the part drawn shows nowhere,
and its record keeps the frame it held with the boxes that draw was in as
dirty (`HeldFrame.dirty`), so the next render into that buffer draws those
again with what changed, not the whole picture (a whole scene list was
200 ms on a SenseCAP Indicator). No other buffer copies from a frame with
dirty boxes.
What the dropped render read and laid out stays, as a render that drew would
leave it: its tree, its layout, and its regions, which the press is
hit-tested against (the handlers are that tree's, so the regions are too,
as they would be had it drawn). Never two in a row, so taps coming one
after another still show pictures; a Pi's runner does not drop (its
renders are short).
`test_scroll_layers.nim`, "a render dropped for a tap".

## Signals (experimental)

*2026.11.14+. In the scene guide and `appTypeDeclarations.ts` since the
store's tap-driven samples moved to it (2026-11-22).*

A tap normally runs `get()` again: the whole tree is made and read, and
what did not change is kept. A `signal` lets a handler say what changed
instead:

```tsx
const on = devices.map(() => signal(false))
const Tile = memo(({ i }) => {
  const lit = on[i].value                    // reading it subscribes this Tile
  return <div className={lit ? 'bg-amber-300' : 'bg-white/10'}
    onClick={() => { on[i].value = !lit }} />
})
export const get = () => <div className="grid grid-cols-2">{devices.map((_, i) => <Tile i={i} />)}</div>
```

- `signal(v)` (a prelude global) holds a value: `.value` reads and sets it,
  `.peek()` reads without subscribing. A component (`get()` included) that
  reads `.value` while it runs is subscribed to it; a read anywhere else
  subscribes nothing.
- **A handler that set signals and nothing else** asks for a partial render:
  the components that read them run again alone, where they stand in the
  tree, with the props they have (`jsx.nim` `treeRead` with no `get()`: a
  node above them is new only where something under it changed). `get()`
  does not run unless it read one, and nothing that did not change is read;
  the layout, the damage and the raster are as for any render. A component
  that reads a signal gets a record (`js_runtime/jsx_native.nim`), made at
  its first read, so an app with no signals makes none and pays nothing.
- **Anything else is a whole `get()`**, as before: a handler that set no
  signal, one that set the scene's state (`frameos.setState`, which `get()`
  reads) with its signals or without, a different config, the scene's own
  interval, a render from outside. So the rule an app keeps: a handler that
  sets a signal changes nothing else that `get()` reads but through
  `frameos.setState` (a module variable it changes there shows at the next
  whole render). Until 2026-12-21 a handler that set both was drawn as the
  signals' partial render, the state's change not shown: a desktop's window
  let go (its drag's signal, its place in the state) went back where it was.
- **A list wants a signal per item**, as above: one `selected` signal that
  every cell compares with makes every cell run when it is set.

On the SenseCAP Indicator a tap in a grid of a hundred `memo()`'d cells is
a 28 ms `get()` and an 87 ms render; with a signal per cell the partial
render's JavaScript is 3 to 12 ms (`docs/perf-todo.md`; how much depends
on where the image's code landed in the 16 KB instruction cache,
`docs/esp32-memory.md`).

## Components and their state: the tree

*Every app keeps the tree it rendered (2026.12.3+ behind an app's `"jsx":
"tree"`, every app's in 2026.12.7+), and the hooks are in the scene guide
and `appTypeDeclarations.ts`.*

An app's components are React's:

```tsx
function Tile({ name }) {
  const [on, setOn] = useState(false)      // this Tile's own, kept between renders
  return <div className={on ? 'bg-amber-300' : 'bg-white/10'} onClick={() => setOn(!on)}>{name}</div>
}
export const get = () => <div className="grid grid-cols-2">{devices.map((d) => <Tile key={d} name={d} />)}</div>
```

- **A component is an element.** The factory leaves `<Tile />` as
  `{type: Tile, props}` and the tree runs it where it stands, after `get()`
  has returned, a parent before what it returns. `get()` is the tree's root
  component: hooks work in it too.
- **Hooks**, globals, with React's rules (the same ones in the same order at
  every run): `useState` (a value or a function that makes it; the setter
  takes a value or `(previous) => next`, and setting what it holds already
  does nothing), `useReducer(reducer, initial, init?)`, `useMemo(make, deps)`,
  `useCallback(fn, deps)`, `useRef(initial)`, `useEffect(effect, deps?)` and
  `useContext(Ctx)` with `createContext(default)`.
- **Effects run once the tree is read, before it is drawn**: a component's
  after its children's, each after the cleanup it returned the time before,
  when it is new, when a dep is another, or every run without deps. What an
  effect sets runs before the draw too, so it is drawn by the render that ran
  the effect (no second refresh of a slow panel); an effect that sets `get()`'s
  own state runs `get()` again first, three times at most, and one that sets
  state at every run is left after eight rounds. `useLayoutEffect` is the same
  hook. A component that leaves the tree runs its effects' cleanups after the
  reading; an interpreter that goes (a deep sleeper, memory short) runs none.
  An effect that throws fails the render as a throwing `get()` does.
- **Refs to elements.** `ref={r}` on an element, `r` from `useRef(null)`:
  before the effects run, `r.current` is the box the layout gave the element,
  `{x, y, width, height}` in the UI's pixels, where the boxes that scroll
  around it show it (a transform's motion apart). A function ref,
  `ref={(box) => ...}`, is called with the box. A tree with a ref runs its
  effects once the layout is done, as React runs them after its commit, and
  what they set is laid out again before anything is drawn (a component that
  measures itself and sizes something by it draws once); a tree with none
  runs them before the layout, as it always did. The box is a value, not the
  element: there is no element object to call methods on.
- **Context**: `const Theme = createContext('light')`, `<Theme.Provider
  value={v}>` around what reads it, `useContext(Theme)` the nearest Provider's
  value (the default under none). A Provider whose value is another runs what
  read it again, `memo()`'d or not.
- **What runs again.** A component whose state was set, or that read a
  `signal()` that was set (any component, `memo()` or not), runs again
  alone, with the props it has. A component its parent made a new element
  for runs again with them, as in React, and `memo(Component)` is the
  comparison: equal props, and it does not run. A handler that set states
  and signals and nothing else gets a render of the marked components and no
  `get()`; anything else (the scene's state set too) is a whole `get()`, as in "Signals" above, with the
  same rule for the app. A state set where no handler runs (a timer, a
  fetch's answer, `onEvent`) asks for that render itself.
- **Children are matched** by `key` among their siblings, else by their
  place and type, so a row that moved keeps its state and its nodes, and
  another component in the same place starts with none.
- **State lives with the interpreter.** A frame that sleeps between renders
  starts every interpreter again at each one, and an ESP32 short of memory
  lets idle ones go: a component's state starts over then, as an app's
  module variables do. What must last longer is `app.state` or
  `frameos.remember`, as before.

How it works (`js_runtime/jsx_native.nim`, in C, beside `memo()` and the
signals' records; `js_runtime/jsx.nim` `treeRead`):

- **The tree is its components** (fibers, owned by an object on the app's
  entry in its context, so it goes with the interpreter); an element is no
  fiber but the node it is read into, and that is all it costs. A
  component's output is kept as it was read: its nodes, with a placeholder
  where a component of its own stands (`CompOut` in `jsx.nim`), and the
  nodes the layout sees are those put together (`assemble`).
- A component is found among what its parent's output holds by its `key`
  in its list, else by its place and its function. One the parent made a
  new element for runs with the new props, but **the same props object is
  the same output** (a `memo()`'d component's element, an element kept in a
  variable), and `memo(Component)` with equal props does not run.
- **An element is matched by its place and what it says**: its tag and
  props hashed in C as they are read (`frameos_tree_props`, the node's
  `mark`) and compared with the node at its place in what the component
  returned last time, or one within three places of it (a child put in or
  taken out before it moves it). One that says the same is the same node
  object, its attributes not read again, and so is a node whose children
  are all the ones they were. What a hash cannot say (a picture by its
  ref, another object) is read in full every time. An element a theme
  dresses (`look`) is known the same way, with the theme's number in its
  mark. An element's `key` is not read: it has nothing to keep but its
  node.
- **A handler is numbered by its component**: a node says
  `on-click="65"`, a block of its component's handlers times 32 and which
  of them, and the function is the one its component's last reading
  holds (`treeHandler`). A new arrow function at every render changes no
  node, and a component that did not run keeps its numbers.
- A component is run with the tree's record of it current: its hooks are
  slots of that record, and a signal it reads subscribes the record. The
  record is made at its first need (a hook, a signal or a context read): a
  component with none is its fiber and its nodes. A component that nothing
  runs alone (no hook, no signal or context read, not `memo()`'d, no
  Provider) lets its props go once it ran: they hold the elements its
  parent made. A set marks the record and the way
  up to it; the next render runs what is marked, top down, until nothing is
  (eight rounds at most: a component that sets its own state at every run
  is left as it is).
- **Only what changed gets a new node.** The nodes of a component that did
  not run are the objects they were, and a node above it is new only when
  something under it is; a component that ran and said what it said changes
  nothing above it. The layout (`sameTree`) and the display list's items
  take the same object for unchanged without comparing. The layout, the
  display list it makes and the rasterizer are the ones every UI has.
- What a node shows beyond what its element says is marked: a component
  whose output names a picture by its ref runs again at a whole render
  where that ref names another picture, or none (the app's table of
  pictures can change under the same ref; `CompOut.pictures`), and a
  theme's `look` runs every component again when the layout's theme is
  another (`JsxMemo.themed`).
- An element with a component in it is no data: a scene of nodes that
  keeps an app's JSX behind a node's cache lets it go when its interpreter
  goes, and the node makes it again (`graph/core.js` `save`): the text
  the graph hands M on in has no word for a function.
- Scene code is untrusted, and props and components run it where the tree
  reads them: a tree being read is not read again from inside, a reading
  that threw fails the node as a throwing `get()` does and the next whole
  render reads it again, a component that left has no hooks before its
  signals are told, and a setter kept past its component sets nothing. As
  many elements and as deep as the walker reads (20,000, 64).
- **Where no tree keeps it**, a component runs where it is written and a
  hook is its first state: an `<svg>` an app returns, `frameos.draw` and
  `frameos.measure` (a drawing is read once and let go: `jsx.nim`
  `jsxDrawing`), an app's own tests (they call `get()` and look at what it
  returns).

What it costs and what it gives (2026-12-08; the tables are in
`docs/greenfield.md` step 4): **+10,176 B** on the generic ESP32-S3 image,
of which the tree in C is 5.6 KB, the reader's second way in 1.9 KB and the
app runtime's share 2.4 KB; about 4.9 KB of the classic `memo()` slots and
splices go when the tree carries every sample. On the SenseCAP a 10 × 10
grid of cells a tap toggles renders in 50 ms with `useState` in each cell
(50.5 ms as `memo()` and signals, 115.5 ms as plain components and a whole
`get()`), and the plain one with only the switch in 83 ms: its walk and
layout see what stayed (31 → 1.8 ms, 20.2 → 9.7 ms), and its `get()` is
slower (20.4 → 35.3 ms), because reading a hundred components into the tree
costs more than running them where they are written. The samples that are
`memo()` and signals already gain nothing from it (Home, 72 → 74 ms). With
the trees of a desktop and three scenes kept, 22 to 36 KB less PSRAM was
free. The ux-bench draws the same
pictures with the tree off and with it forced on for every app (four
panels, 3014 pictures that two runs of main agree on).

Not there yet: refs to nodes; relayout boundaries (the layout still builds
from the root and takes back what `sameTree` knows, "Repainting what
changed"). The host tests are `js_runtime/tests/test_jsx_tree.nim`.

## What it costs

Flash on the generic ESP32-S3 image, measured against the build before it
(2026-10-26): **+37.3 KB**, 321 KB left in the 3520 KB OTA slot. The layout
and its SVG output are 19.9 KB (`ui/layout.nim`), the class reader with the
palette 10.1 KB (`ui/tailwind.nim`), pixie's node input and `<image>` 2.9 KB,
the JSX reader and its glue 3.6 KB. Both modules read classes and indexes in
place, without copies and with Nim's run-time checks off, because the
straightforward versions were twice the size; what would shrink it further
is dropping a feature (gradients ~1.5 KB, icons ~2 KB, truncation ~1.3 KB).
Nothing is allocated for a scene that returns no JSX.

Fields, the keyboard on the screen, scrolling and clipping added +18.8 KB
(2026-10-29, against main built at the same paths): the layout's part
5.8 KB, pixie's nested viewport 2.6 KB, the events 2.4 KB, the keyboard's
tree 2.4 KB and its strings 1.5 KB, and 2.4 KB of link drift (the
interpreter's `runNode`, the same object code, with fewer of its calls
relaxed to short ones once more code sits between it and its callees).
What kept it there: `UiRegion` holds plain values only (a field's text is
`fieldText`, read off the last layout's tree), `events.nim` runs without
checks and raises nothing, a viewport's transform is written out in pixie,
and the ESP32 build leaves out the key and wheel events it never gets.

Select boxes added about +2.9 KB (2026-11-04): the layout 2.7 KB, the events
0.3 KB, and the settings panel, whose chips they replaced, 0.1 KB less. A
closed select is laid out as a box with two children, and its list is an
ordinary tree of classes built on the fly, as the keyboard is; a scene that
shows no select pays only the code.

Letters with a line around them (`stroke-2 stroke-black`) added +1.1 KB
(2026-12-08: the esp32-s3 OTA image 3,453,792 to 3,454,928 bytes, +1.4 KB on
the S31): two fields and a case in the class reader, one more node per
outlined letter in the layout, and the loop in pixie's SVG renderer that
fills such a node around its place. The inherited text style is 8 bytes
larger in every node of a UI.

`frameos.measure` (the size a block of JSX comes to in a width) added
+0.9 KB (2026-12-08: 3,455,872 against 3,454,928): a build and a layout
the layer already had, called without a picture, and the native that reads
the JSX for it.

A picture in a box of the canvas (`box` beside a `fit`) added +1.6 KB
(2026-12-08: 3,457,488 against 3,455,872, +1.4 KB on the S31): 1.2 KB in
the JS runtime, which is taking the canvas and offering a view of it
(`offerBox`), reading the box off the options, and the branches in the two
picture paths; the rest is calls elsewhere that the shift made long. No
native, class or element is new.

A view that moves over a photo (`frameos.placeImage`, and `whole` on a kept
asset picture) added +1.5 KB (2026-12-08: 3,458,976 against 3,457,488,
+1.6 KB on the S31): the native that reads the eight numbers and draws with
the resampler Zoom & pan already had in the image, its line in the prelude,
and the branch that decodes a kept picture whole. The `"files"` storage and
the canvas a host makes when none is offered are not in the image.

## Elements

| Element | What it is |
|---|---|
| `svg` | A drawing. At the root, the whole image; inside a UI, a leaf whose `viewBox` is fitted into its box (centered, whole; `preserveAspectRatio="none"` stretches), sized by its classes, else its `width`/`height`, else its viewBox. `currentColor` in it is the text color. |
| `img` | A picture: `src` is what `frameos.fetchImage` (its result, or its `image`), `frameos.loadAssetImage`, `frameos.canvas` or `frameos.video` (the frame due now, decoded at the `<img>`'s size: docs/video.md) returned, or a URL, which the runtime fetches at the size the `<img>` is laid out at (give it one: `w-[…] h-[…]`), off the render where it can, and draws nothing until it is in (`docs/async-js.md`). `object-cover` / `object-contain` / `object-fill` (the default, as in CSS). One size given, the other follows the picture's aspect. |
| `span`, `b`, `strong`, `i`, `em`, `u`, `s`, `small`, `a`, `code`, `label`, `mark` | Inline: in a block they flow with the text around them and only their text classes count (color, size, weight, ...). In a flex or grid container they are items, like any element. An `<a href>` opens its link on a tap ([Links](#links)). |
| `br` | A line break. |
| `input`, `textarea` | A field to type into ([Fields and the keyboard](#fields-and-the-keyboard)). |
| `select`, `option` | A select box ([Select boxes](#select-boxes)). |
| `Scene`, `yield` | Another scene, as a picture ([Scenes inside a UI](#scenes-inside-a-ui)). |
| anything else | A box: `div`, `p`, `h1`, `section`, `layout`, ... No tag has a default style (Tailwind's preflight). |

Text is any string or number child; `null`, `undefined`, `true` and `false`
draw nothing, and arrays (`items.map(...)`) and fragments are flattened, as
in React. Function props starting with `on` are handlers ([Events](#events)).

**White space works as in React.** A space inside a line is kept, so
`{count} items` draws "42 items" and `March <b>12</b>` "March 12". White
space that touches a line break is dropped, so indenting children adds
nothing, and white space alone between two items of a flex or grid
container is no item, as in CSS.

`e2e/scenes/jsx*.json` are fifteen interfaces built this way (a dashboard,
an agenda, a month, a departure board, a photo card, a forecast, a status
board, an energy chart, a front page, a word clock, a recipe, a player,
the DVD frame), snapshotted by CI like every scene fixture. The
`jsxSquare*` ones are made for a 480x480 touch screen (the SenseCAP
Indicator), each snapshotted after the taps its `e2eEvents` make: a home
panel's switches, a calculator, a to-do list, a player, tabs, a color
picker, a counter, a forecast's days, a settings form with "Oslo" typed on
the keyboard on the screen, and an analog clock, a word clock and the DVD
frame with their `at` field pinning the time.

In an `<svg>`, React's camelCase attribute names are read as SVG's
(`strokeWidth` is `stroke-width`), except SVG's own camelCase ones
(`viewBox`, `gradientUnits`, `gradientTransform`, `preserveAspectRatio`);
`style={{ fill: "red" }}` becomes a style attribute; `<image href={ref}>`
takes an image ref like `img`.

### Scenes inside a UI

`<Scene id="clock" city="Oslo" />` draws another scene of the frame where the
element lands; its other props are that scene's state (`count={3}` stays a
number). `<yield />` is where a layout's content goes (`docs/scene-layouts.md`).
Both are holes in the canvas the scene draws straight into, not pictures, unless
something asks them to be one (opacity, something painted over it, a box that
scrolls around it). With no size of its own it takes the room left (`flex-1`),
so in a block give it a height.

It runs on its own `refreshInterval`: a pass that finds it not due leaves its
pixels alone and the scene does not run (`docs/scene-rhythm.md`), and the frame's
next wake comes forward to when it is due. When only it is due the UI around it
sits out. A tap on it is the scene's, in its own coordinates, unless the UI drew
something over it there that listens for that event (a menu, a window on top, a
pane that takes a press): then it is that element's, and a press it took is its
own to the end, its tap included. What the UI drew under it hears nothing
there. One drawn as a
picture counts against the same budget as a panel's copy (a quarter of free
render memory, at most 1 MiB on an ESP32); a device that cannot keep it runs the
scene again each render. An LCD repaints what the scene changed.

A scene cannot hold itself, and nesting stops eight deep. A `<Scene>` inside a
root `<svg>` draws nothing: it needs the layout to know its size.

### Photos that stay

`frameos.fetchImage`'s image lasts one render: the runtime lets it go when
`get()` returns. A UI that shows a photo across renders (a tap on a button
beside it, a hover, the scene's own interval) would download and decode it
again each time. It keeps it instead:

```tsx
let photo = null // the ref, while this interpreter lives
export function get(app) {
  if (!photo) {
    photo = frameos.fetchImage(url, { keep: true, width: 480, height: 480 }).image
  }
  return <img className="w-full h-full object-cover" src={photo} />
}
// Another photo: frameos.releaseImage(photo); photo = null
```

- **`keep: true`** stores the picture with the app's interpreter. Its ref
  stays valid in later renders until `frameos.releaseImage(ref)` (true once,
  for a kept picture) or until the interpreter goes. An app keeps 8 at most,
  and a ninth lets the oldest go, unless they are small: past eight it keeps
  pictures while they hold no more pixels than eight 480x480 photos, up to
  48 of them (the Scene store's grid of covers, the Files sample's
  thumbnails). `frameos.loadAssetImage(path, { keep: true, width, height })`
  keeps a picture of the assets folder the same way, decoded at that size.
- **`width` / `height`** (and `fit`, `cover` by default or `contain`) are the
  size it is decoded at, in the canvas's pixel format: an ESP32 holds a
  480x480 photo in 450 KB of RGB565, and drawing it is a copy. A host decodes
  at the picture's own size.
- **Only with room for it** (`keptPictureTarget` in `app_runtime.nim`): short
  of memory the app's older kept pictures go first (their refs then draw
  nothing, and the app fetches again), then the photo is decoded at its own
  resolution when that is less than the size asked and more than half of it
  (smaller, it would be more than twice blown up on the panel); with no
  room at all `fetchImage` answers an `error` and no `image`. Room is what is
  left beside the render's 1.5 MB reserve, in the preview's simulated board
  too, and 128 KB for the decode that fills the picture (`KeptDecodeBytes`):
  pictures kept to the last byte ended a list scrolled on and on. The size the
  photo has comes from the start of the download (`downloadImageWithDataSizedBy`),
  so the gallery's random photo is the one decoded. On a reTerminal E1003
  (8 MB, 1872x1404) a kept full-window photo is 1.09 MB; an unchecked one
  next to two others aborted the render and restarted the firmware.
- **A kept picture is never the consumer's target.** A UI draws the canvas
  whole and the photo is one of its elements, so the photo decodes into an
  image of its own.
- **Its memory is the interpreter's.** An ESP32 that releases the interpreter
  (a decode short of memory, a sleeping frame; `docs/js-apps-and-code-nodes.md`)
  releases the pictures with it, and module variables are new in the next
  interpreter. So the ref belongs in a module variable, never in
  `frameos.remember`, and a missing one means fetch again.
- **Keep what is on screen**, and perhaps the one before. Every kept 480x480
  photo is 450 KB of PSRAM that the next decode does not have.
  - An ESP32 keeps an interpreter that holds pictures while 1 MB of headroom
    is left, after a decode too: letting it go would only decode them again.
  - An interpreter without pictures needs 2 MB after a decode
    (`utils/memory.nim`).

### A photo that is the picture

An app whose picture is a photo returns the photo, not a UI around it: the
download is decoded straight into the canvas where a runtime does that (an
ESP32), and nothing the size of the panel is held beside it. What draws the
picture places it (an image node's `placement`), unless the app says how:

```tsx
export function get(app) {
  const photo = frameos.fetchImage(url, { fit: 'cover' })
  if (!photo.image) throw new Error(photo.error)
  if (app.state.showCaption) {
    frameos.draw(photo.image,
      <div className="w-full h-full flex flex-col justify-end">
        <div className="bg-black/60 text-white p-3 truncate">{caption}</div>
      </div>)
  }
  return photo.image
}
```

- **`fit`** on a picture that is not kept (`fetchImage`, `loadAssetImage`)
  is the app placing it in the canvas it is drawn on, in the consumer's
  stead: `cover`, `contain` (the scene's background beside it), `stretch`,
  or `center` (its own size, in the middle; a picture larger than the
  canvas is decoded no larger than covers it, as every picture a JS app
  fetches for a centered consumer is). A scene that is one app
  (`docs/scene-apps.md`) has no image node to say it, and without a `fit`
  its picture is stretched. Cover, contain and stretch are the decoder's
  own fits: an ESP32 decodes into the canvas under them, and a host, which
  decodes at the picture's size, draws it into the canvas the same way
  (`fetchImageJson`, `assetFileImage` in `app_runtime.nim`). The picture the
  app gets back is the canvas's size then.
- **`frameos.draw(photo.image, content)`** draws over that picture before
  the app returns it, as it draws into a canvas: where the photo is, which
  on an ESP32 is the canvas itself, so a caption costs no second picture.
  Only into a picture of this render that is not kept. JSX in a `<div>` is
  a UI, laid out over the whole picture at the app's scale and drawn once
  (its handlers and `hover:` classes do nothing: nothing of it is kept);
  anything else is SVG in the picture's pixels, as for a canvas.
- **`box: [x, y, width, height]`** beside a `fit` puts the picture in that
  rectangle of the canvas, in the app's pixels, instead of the whole of it:
  a photo beside a page, a comic over its title text.

  ```tsx
  const photo = frameos.fetchImage(url, { fit: 'cover', box: [0, 0, W / 2, H] })
  const page = (
    <div className="w-full h-full flex justify-end">
      <div className={`w-[${W / 2}px] bg-white p-4`}>{words}</div>
    </div>
  )
  if (!photo.image) return page
  frameos.draw(photo.image, page)
  return photo.image
  ```

  The app takes the canvas (its background painted), the picture is decoded
  into a view of it where a runtime decodes into a target, placed in it
  otherwise, and the canvas is what comes back as `image`: so
  `frameos.draw(image, <div>)` is laid out over all of it and the app
  returns it, as with a photo that fills it. A second picture with a box of
  its own in the same call of `get()` goes on the same canvas
  (`JsAppRuntime.boxCanvas`, `offerBox`). A picture that does not come
  leaves `image` null and the canvas the consumer's, so the app returns its
  page as JSX. The box is as tall and wide as the picture should show: with
  `contain` in a box of the picture's own shape nothing is left bare. On a
  host a placed picture is blended into the canvas as an image node blends
  it (`PlacedBlend`), so an edge that shares a pixel with the background is
  a mix of the two; an ESP32 places by whole pixels. The frame's automatic
  fit into its panel's range is the consumer's and takes the canvas as one,
  the picture and what is drawn around it, as for any app that returns its
  canvas; a color profile the app gave the picture (`colors`, an asset's
  sidecar) stands, and the fit leaves that canvas alone.
- **With no canvas offered** (an app run with no target: the app tests, a
  picture asked for as a value) a host places the app's
  picture in one of the canvas's size, clear around it, and the consumer
  draws that over the canvas (`unofferedCanvas`): a `fit`, a `box`,
  `placeImage` and what `frameos.draw` puts over them come out the same. A
  device has no room for a second picture of its panel's size: there the
  offer is all there is, and without one the consumer places what it gets.
- **A photo held across renders** is the `<img>` of the section above
  instead, with `object-cover` or `object-contain`: held on a frame that
  stays awake, where an ESP32 (`app.frame.embedded`) decodes each render's
  into the canvas, or a `box` of it.

- **A view that moves over a photo** (a slow zoom, a pan) is
  `frameos.placeImage(photo, { part, box })`: the rectangle `part` of a
  picture the app holds, in the picture's pixels, resampled over the canvas
  or a `box` of it, and the canvas back as with a boxed fetch.

  ```tsx
  let photo = null // goes with the interpreter: loaded again when it is null

  export function get(app, context) {
    const W = context.imageWidth, H = context.imageHeight, scale = app.frame.scale || 1
    // Whole, in its own shape, as small as still covers the canvas at the closest zoom.
    photo ??= frameos.loadAssetImage('photos/one.jpg', { keep: true, whole: true, width: W * scale * 1.5, height: H * scale * 1.5 })
    const zoom = 1 + 0.5 * ((Date.now() / 60000) % 1)
    const w = Math.min(photo.width, (photo.height * W) / H) / zoom
    const h = (w * H) / W
    return frameos.placeImage(photo, { part: [(photo.width - w) / 2, (photo.height - h) / 2, w, h] })
  }
  ```

  It is `drawRectBilinear` (`utils/resample.nim`), what the Zoom & pan app
  draws with: bilinear in fixed point straight into the canvas, any format
  to any format (an RGB565 panel buffer included), the rows on both cores of
  an ESP32, nothing allocated but two rows of scratch. An `<img>` given a
  new place every frame draws the same picture through `drawResampled`
  (below), which is exact where a picture is drawn smaller and three times
  the time: right for a UI, wrong for a frame rate. `whole` on a kept
  picture with a size is the picture in its own shape, the smallest that
  still covers the size (a JPEG scaled as it decodes, never enlarged), where
  a size alone crops it to the size: what a view is cut from, as Zoom & pan
  asked Local Image for. The numbers are read where they lie (no JSON), and
  ones that are no numbers are 0.

A QR code is no picture: `frameos.qr(text)` is its modules as one SVG path
(`{ size, path }`, null for a text too long), drawn in an `<svg>` whose
viewBox leaves a quiet zone, `-2 -2 size+4 size+4`, on a light ground. The
rasterizer is exact where a module is a whole number of the panel's pixels,
and soft between: size the `<svg>` `n * (size + 4) / app.frame.scale` px a
side. The native hands the path over as text,
`"<size> <path>"`, and the prelude splits it: no image, no JSON.

### A picture at another size

An `<img>` drawn larger or smaller than its picture (any picture: a kept one,
a fetch of the render's own, a canvas) is stretched into its box by
`drawResampled` (pixie `images.nim`, from `drawSvgImage` in `svg.nim`) when
the layout only scales and moves it, which is all a layout does. Fixed point:
a table of source pixels and weights per axis, each source row resampled
across once, and the opacity in the weights. Larger than the picture it is
bilinear with the edge pixels held, smaller every target pixel is the average
of the source it covers, and a target pixel is drawn when its centre is in
the box. Nothing the size of the picture is allocated: the general draw (for a
turned or mirrored picture, and `image-rendering="pixelated"`) doubles or
halves the whole picture into a copy to scale it more than twice, copies it
again for an opacity, and samples each pixel through floats (11 µs a pixel on
an ESP32-S3, 40 s for a reTerminal E1003's 1848x1179 window). On a laptop a
2400x1600 photo into that window went from 45 to 12 ms, and a 3x enlargement
from 42 to 4 ms.

### Canvases

A picture the app draws into, kept between renders, for a paint page or a
chart that grows a point at a time:

```tsx
let canvas = null
export function get(app) {
  canvas = frameos.canvas('paint', 448, 276, '#f1f5f9')
  if (canvas.fresh) replay(canvas) // made just now: draw the record into it again
  return (
    <div onPointerMove={(e) => e.buttons && frameos.draw(canvas, <line x1={last.x} y1={last.y}
      x2={e.localX} y2={e.localY} stroke="#0f172a" strokeWidth={6} strokeLinecap="round" />)}>
      <img className="w-[448px] h-[276px]" src={canvas} />
    </div>
  )
}
```

- **`frameos.canvas(key, width, height, color)`** is the app's canvas called
  `key`. It is made and filled with `color` (white by default) the first
  time, or again when the size changes, and it is the same picture every
  render while the interpreter lives. An app has 4 at most; a fifth key lets
  the oldest go.
- **`fresh` is true the render it was made.** A canvas goes with its
  interpreter, as kept photos do (an ESP32 short of memory, a new scene), so
  keep what was drawn as a compact record in `frameos.remember` and draw it
  into a fresh canvas. Only then, never every render.
- **Undo starts from a second canvas.** Drawing a full record again takes
  seconds on an ESP32 (~6 s for 3,000 points of 18 px strokes on the SenseCAP
  Indicator). Keep all but the last few strokes in another canvas too, and
  undo by drawing it back, `<image href={base} x={0} y={0} width={w}
  height={h} preserveAspectRatio="none" />` (its rows copied), then the
  strokes it does not hold.
- **`frameos.draw(canvas, content)`** draws SVG over what is there: JSX
  (`<line>`, `<circle>`, `<path>`, `<polyline>`, `<rect>`, `<g>`, or an
  `<svg viewBox>` for other units) or SVG markup, in the canvas's pixels.
  Only the box the drawing touches is painted. `frameos.clear(canvas, color)`
  fills it. Both work in handlers too, the way a drag paints.
- **A frame repaints what was drawn**, not the canvas and not the rest of the
  UI.
  - Each draw is noted with its box (`utils/canvas_log.nim`), and each frame
    an LCD buffer holds knows which version of the canvas it showed.
  - The next render into that buffer repaints the boxes drawn since, where
    the `<img>` puts them (`utils/svg_frames.nim`). With three buffers, that
    is every box since each one's own frame.
  - A canvas drawn into more often than its log keeps (48 draws) is
    repainted whole.
  - The items' compare cannot see the change itself: the item and its
    picture are the same objects.
  - A stroke's box is its path grown by how far the stroke reaches: half the
    width for round or bevel joins, round or butt caps and a single line,
    and up to the miter limit for a miter join. Draw strokes with
    `strokeLinejoin="round"` and `strokeLinecap="round"`.
  - A box inside the picture draws the picture alone (a 565 canvas has no
    alpha, so nothing under it shows), its rows copied as they are.
  - On the SenseCAP Indicator a finger drawing repaints ~4K pixels a frame
    in ~4 ms, ~50 ms a frame in all, and that stays flat after hundreds of
    strokes.
- **It is in the canvas's pixel format**, as kept photos are: on an ESP32,
  RGB565 (a 448x276 canvas is 242 KB), and drawn 1:1 by `<img>` at its own
  size.
- **`imageRendering="pixelated"`** on an `<image>` draws a scaled RGB565
  canvas as its nearest pixels: blocky, with no copy and a few ms a frame on
  an ESP32 (2026.11.5+), where a smooth scale takes ~600 ms at 480x480. For a
  picture that follows fingers and is drawn again when they lift, as the Map
  scene's pinch is.
- **Trails are a canvas never cleared.** The Solitaire sample's win cascade
  (`cascade.ts`, Windows solitaire's) draws each frame's few new copies of a
  falling card over the last ones: the trails cost the canvas, the screen's
  size, however long it runs, and a frame repaints only the copies' box. Its
  record is the seed and the step, and a fresh canvas gets the steps so far
  in at most 120 copies. A list of SVG elements that grows each frame would
  be parsed whole every render instead.

### The canvas of the render

A `get()` can paint its picture itself, into the canvas the frame is about
to show, with the calls the built-in apps are made of (FrameOS 2026.12.3+):

```ts
export function get(app) {
  const canvas = frameos.canvas() // no key: the canvas of this render
  const [photo, caption] = frameos.splitBox({ rows: 2, heightRatios: '4 1', gap: 8, margin: 8 })
  frameos.fetchImage(app.config.url, { fit: 'cover', box: photo })
  frameos.clear(canvas, { color: '#101010', box: caption })
  frameos.text(canvas, { text: app.state.title, box: caption, fontSize: 24 })
  return canvas
}
```

- **`frameos.canvas()`** is the canvas of this render with the scene's
  background in it (`appCanvas`, the canvas a `box` is a rectangle of). It
  is not kept and has no key: every render starts from the background.
  `null` where nothing is being drawn (an event, `init()`).
- **A box** is `[x, y, width, height]` in the app's pixels (the panel's
  divided by the render scale in a `.tsx` or `.jsx` app, the panel's own in
  any other), cut to the canvas. Every call below takes one as its `box`
  option, and draws over the whole canvas without. A canvas of the app's own
  (`frameos.canvas(key, …)`) takes the same calls, a box there in that
  canvas's pixels.
- **One shape for every call**: what is drawn into comes first (the
  target: the canvas of this render, a canvas or a picture of the app's
  own), then one options object. The words are the same everywhere: `box`
  the rectangle, `fit` the placement (`"cover"`, `"contain"`, …, as
  fetchImage's), `autoFit` the frame's fit into the panel's colors,
  `color`, `opacity`. The calls are one native (`jsPaint` in
  `js_runtime/app_runtime.nim`, the options read where they lie), so a call
  added here is a case there and a reader of the same words.
- **`frameos.text(target, { text, box, … })`** is the Text app's own code
  (`utils/text.nim` `drawTextIn`, which is that app's `run`): `position` and
  `vAlign` inside `padding`, `fontSize`, `fontColor`, `font`, a line around
  the letters (`borderColor`, `borderWidth`), `offsetX` / `offsetY`,
  `overflow: "fit-bounds"` (made smaller until it fits, the default) or
  `"visible"`, `richText: "basic-caret"` for `^(32,#ff0000)` marks. Its
  sizes (the font, the padding, the line, the offsets) are multiplied by
  the frame's render scale, as the Text app's are: the app's pixels in a
  `.tsx` app, and in an `app.ts`, whose boxes are the panel's pixels, text
  that is as large on a dense panel as on any other. Whole on a round panel
  it keeps inside the circle. The layout of a text is kept while the text, its options and its
  room stay the same (16 of them), so a clock that changes once a minute
  sets its text once a minute.
- **`frameos.splitBox({ box, rows, columns, gap, margin, widthRatios,
  heightRatios })`** answers the cells of a grid, row by row, as the Split app cuts
  them (`utils/split_cells.nim`): each a whole number of the panel's pixels,
  the last of a row or column what is left, `gap` and `margin` multiplied by
  the render scale as text's sizes are. It draws nothing: a cell is the
  `box` of what goes there, and of a grid inside it.
- **`frameos.draw(target, content, { box, autoFit })`** draws SVG (JSX or
  markup) in the box as it would be drawn in a picture of that size, over
  what is there; `frameos.clear(target, { color, box })` fills it
  (`clear(target, color)` as before).
- **A picture goes in with a `box`**: `fetchImage` and `loadAssetImage`
  decode into it, `placeImage` resamples a kept picture into it.
- **`frameos.placeImage(target, picture, { fit, offsetX, offsetY, blend,
  box, part, autoFit })`** places a picture as the Render Image app does, by that app's
  own code (`utils/place_image.nim`): `cover`, `contain`, `stretch`,
  `center`, a corner or a side, `tiled`; moved by the offsets, in the
  panel's pixels; under a blend mode (`multiply`, `screen`, `mask`,
  `inverse-mask`, … the app's list); fitted into the panel's colors where it
  landed, unless `autoFit: false`. The target is a picture of the app's own,
  or null for the canvas of this render; it is what comes back. Without a
  `fit`, the rectangle `part` of the picture is stretched over the box (a
  view that moves over a photo), smoothly, or with `pixelated: true` each
  pixel of the box taken from the one pixel under its centre (2026.12.7+):
  pixel art enlarged by a whole number of the panel's pixels stays sharp
  blocks, as the Mixtape sample draws a classic skin's sprites.
- **`frameos.picture({ width, height, color, opacity })`** is a picture of this
  render of the app's own, as the New image app makes one
  (`utils/image.nim` `filledImage`): the panel's pixels, the canvas's size
  without one, clear without a color. One that render memory has no room
  for is made smaller, in its proportions (a decode is held to a third of
  that memory, a picture nothing is decoded into to all of it: held to the
  third, one the size of the canvas came out smaller on an 8 MB board and
  was drawn stretched, 1.4 s a render). Every call above draws into it (a
  `box` there in the app's pixels, text at the render scale, as in the
  canvas), and it is placed with `placeImage` or returned. It is gone with
  the render: what stays between renders is a canvas with a key.
  `frameos.copyImage(picture, { rotate, opacity })` is a copy of a picture
  turned about its middle (the Rotate image app's `rotatedImage`) and made
  clearer; `frameos.fade(target, { opacity, box })` makes what is in a
  target or a box of it clearer in place (the Opacity app's).
- **`frameos.text(options)`**, with no target, is the Text app asked for its
  value (`utils/text.nim` `textPicture`): the text set as it would be in a
  room as large as `box` (the canvas without one), in a picture of its own
  cropped to its letters and the line around them.
- **What is returned.** The canvas, when everything was painted. Or JSX: an
  app that took the canvas and returns a UI gets the UI drawn *over* what it
  painted, handlers, `<Scene>`s and all, so a photo and a caption can sit
  under buttons. That render is not a damage repaint (the UI's last tree
  says nothing about pixels the app painted): keep it for pictures that
  change whole.
- **The frame's automatic fit** into its panel's colors
  (`colors.autoFit`) is the app's to place once it takes the canvas
  (`ExecutionContext.fitByApp`): a picture is fitted in its box as it is
  placed (`fitPlaced`: a boxed fetch, `placeImage`, and `frameos.draw` with
  `autoFit: true` for an SVG that is a picture), and text, fills and plain
  drawing are left as drawn, as a graph's nodes left them. An app that
  returns one whole picture, or a UI, without `frameos.canvas()` is fitted
  whole as before.
- **Why not JSX.** Nothing is laid out, no SVG tree is built and nothing is
  rasterized from one: a text is typeset and filled, a fill is a fill, which
  on an ESP32 is most of a render's time. JSX is for what a finger presses and for what is laid out with
  other things; a label, a caption, a clock or a grid of pictures is this.

## Layout

A subset of CSS, with Tailwind's preflight: every box is a border-box (`w-24
p-2` is 96 px including the padding) and has no margins, padding or borders
of its own.

- **The root fills the image** unless its own classes size it.
- **Block** (the default): children stacked top to bottom, each as wide as
  the box unless it has a width (`mx-auto` centers one that does); text and
  inline elements flow into lines.
- **`flex`**: a row (`flex-col`: a column) with `grow`, `shrink`, `basis`,
  `flex-1` / `flex-auto` / `flex-none`, `flex-wrap`, `gap`, `justify-*`,
  `items-*`, `self-*` and `auto` margins. As in a browser, an item does
  not shrink below its content (CSS's automatic minimum, `min-height: auto`
  / `min-width: auto`): in a column its content's height, in a row its
  longest word; one with a set size not below that size. A column or row
  too small for its items overflows instead (a scroller scrolls to it), and
  a title never ends up over the paragraph under it. `min-h-0` / `min-w-0`
  (or any `min-*`), or an item that clips (`overflow-hidden`,
  `overflow-y-auto`, and `truncate` / `line-clamp-*`), may shrink to fit
  as before, and so may a set size given a `min-*` (`h-64 min-h-0`); a
  picture (`<img>`, `<svg>`) and a box holding a `<Scene>` or `<yield />`
  (they take the room they get) always may, and a scroller lays its
  children out at their own heights anyway. `flex-1` items share the room from their
  content up: one holding more keeps it and the others share the rest.
  Unlike a browser, what clips inside an item counts for nothing in the
  item's minimum: a `truncate` name in a `flex-1` box cuts at the box's
  edge without the box's `min-w-0`.
- **`grid grid-cols-N`**: equal columns, items in order, `col-span-N`; each
  row as tall as its tallest item (a grid is laid out as a wrapping row whose
  items are as wide as the columns they span).
- **`absolute`**: placed against its parent's padding box with `inset-*`,
  `top-*`, `right-*`, `bottom-*`, `left-*` (every box is a containing block,
  so `relative` changes nothing), drawn after the in-flow children.
- `gap-*` and `space-x/y-*` space the children of any container.
- **`overflow-hidden`** clips what does not fit at the padding box;
  **`overflow-y-auto`** (`-scroll`, `-x-`, `overflow-auto`) also scrolls it
  ([Scrolling](#scrolling-and-clipping)). A box that scrolls lays its
  children out at their own heights: nothing shrinks to fit it.
- Lengths: Tailwind's 4 px scale (`p-2` = 8 px), `px`, fractions (`w-1/2`),
  `full`, `screen`, `auto`, and brackets: `w-[37px]`, `[2rem]`, `[50%]`,
  `[10vw]` / `[10vh]` (of the image).
- **Where a rule lives**: where the boxes go is C, one file for every host
  (`ui/fos_layout.c`): a block's, a flex container's and a grid's sizes and
  places, `absolute` children, the answers a node keeps and the relayout
  boundary. It reads the nodes where they lie (the head of
  `ui/layout.nim`'s `UiNodeObj` is `fos_layout.h`'s `fos_ui_node_t` field
  for field: change a field in both, the module's `sameInC` refuses a build
  where they differ), allocates nothing, and asks the Nim only for what a
  text or a picture measures. A size is a `float` there, each operation
  rounded by itself (the file turns the fused multiply-add off, which an
  ESP32-S3's and a 64-bit Pi's compilers make by default), so every host
  lays a UI out to the same bits, and the two comparisons made in a double
  (a wrapping line's hundredth of a pixel, the flex loop's) stay doubles.
  `ui/layout.nim` builds the tree, sets text in type and writes the display
  list from the boxes. A changed rule gets its test in
  `ui/tests/test_ui_layout.nim`.

## Scale

A frame has a **render scale** (`frameos/src/frameos/render_scale.nim`): a
.tsx or .jsx app on a frame at scale 2 is told its canvas is half the
panel's width and height, lays its UI out at that size, and what it returns
is drawn at the panel's full size. pixie stretches the root `<svg width
height>` (or `viewBox`) to the target as vectors, so it stays sharp. A scene
made for an 800x480 screen fills a 1600x960 one with the same layout instead
of sitting small in whitespace, and an app that fetches for its size (the
Map scene's lines) fetches a quarter of the data. It is the one setting that
makes every scene larger or smaller, so every scene's text comes out about
the same size on a frame (the reTerminal E1003, 2026-11-27: its scene list
and most JSX scenes were half the size of its settings page and of the
Handwriting notes, which grew themselves, while the setting moved only some).

- **Which scale.** A field with `role: "renderScale"` whose state holds a
  number, else the scene's `settings.renderScale`, else the frame's
  (frame.json `renderScale`, the control planes' `render_scale`). The
  frame's 0 is automatic, a whole number, by the panel's **density**: its
  pixels per inch over 130 (the 7" to 7.5" 800x480 panels scenes are made
  on, 124 to 133 ppi) to the nearest whole number, never below 1, and never
  leaving a layout under 576 px on the shorter edge (480 and a fifth: a
  smaller screen is seen closer, and a scene has to fit). The panel's size
  comes from its driver's name (`EPD_10in3` is 10.3") or a short table of
  those whose name does not say it (`NamedPanelInches`), handed over by an
  ESP32's display (`fos_display_name`) and by a plane rendering for a board
  (`frameos_wasm_set_frame` `panel`); a panel of unknown size is 1. HDMI (the
  `framebuffer` device), a screen of unknown size seen from across a room, is
  the largest whole number that leaves 1080 px, and no panel (`web_only`) is
  1. An Android frame takes Android's own display size, which its app hands
  over (docs/android-frame.md "Scale"). A panel of 12" or more hangs like a poster and is read from across a
  room: at least 2 where that keeps its layout's 576 px. So the reTerminal
  E1003 (10.3", 1872x1404, 227 ppi), a 13.3" 1200x1600 e-paper (150 ppi, laid
  out at 600x800) and a 4K screen are 2; every 800x480 panel and a 1080p
  screen 1. `docs/render-scale-fixtures.json` pins the runtime's rule and the
  SPA's. **Whole numbers only**: at 2 a one-pixel line is two, every box edge
  lands on a pixel and pixie fills in solid spans; at 1.25 or 1.75 every edge
  is antialiased (slower, and soft) and a hairline is a pixel and a grey,
  dithered on e-paper. A fraction stays the owner's to set.
  A scale below 1 (0.25, 0.5 and 0.75 are offered) works the other way: the
  layout gets more room than the panel has and everything is drawn smaller.
  Out-of-range values (above 4) are ignored.
- **What follows it.** A .tsx/.jsx app's UI (above); the built-in scenes,
  laid out at it between 0.75 and a 160 px layout and sized for a 480 px
  panel (sceneSwitcher's `uiRoom` / `panelUnit`, docs/scene-settings.md "At
  the frame's scale"); and the pixel sizes of three Nim apps:
  render/text's font size, padding, border and offsets (rich text's own
  sizes too: `TextRenderOptions.scale`), a render/split's gaps and margins,
  and data/qr's pixels (`nodeRenderScale`). The Pi's own pages (the boot
  guard, the setup hotspot) and the runner's overlays keep sizing
  themselves by `apps.panelScale`.
- **A UI does not grow by itself.** Text, buttons and lists are sized in
  pixels for about 480 px of the shorter side and may shrink below that; a
  zoom of the scene's own that grows with the canvas fights the setting (the
  samples' desktops, Terminal, Browser, Files, Books, PDF viewer, Fonts, the
  Scene store, the Home Assistant and Homey remotes, the Handwriting notes,
  Sketchbook and Pixel art each had one, up to 2.25x, until 2026-11-27). A
  picture meant to fill the canvas (a clock face, a poster, a board game)
  may size itself to it: it fills the panel at any scale.
  One that shrinks on a small panel shrinks by the panel's own size, the
  canvas times `app.frame.scale`: by the canvas alone, a 480 px panel at 1.5x
  looks like a small one, the UI shrinks by as much, and the setting does
  nothing (15 samples did, until 2026-12-23). Where a page has no more room it
  stops growing, and is never smaller on the glass than at 1.
  `test_sample_scales.nim` draws nine of them at every scale.
- **What a scaled app sees.** `context.imageWidth` / `imageHeight`,
  `targetWidth` / `targetHeight` and `app.frame.width` / `height`, divided by
  the scale and rounded. Every app, scaled or not, reads the scale as
  `app.frame.scale`. A plain .js or .ts app keeps the panel's pixels: one
  that fetches a photo for its size wants every one of them.
- **Raster stays raster.** Pixels the app hands over are drawn stretched
  (soft): an image spec or `frameos.canvas` made at the app's size, or an
  image returned instead of JSX. `frameos.pixels` is the exception that
  stays crisp: each cell is the scale's square of the panel (5 px at 2 is
  10, a fraction rounds up), so a grid sized for the canvas the app was told
  covers the panel. A game that fills its canvas with cells and reads the
  pointer's `x` and `y` (panel pixels) is simplest at its scene's
  `settings.renderScale: 1`, as the samples' games are. Drawing into `context.image` with
  `frameos.draw` is in the canvas's own pixels; multiply by
  `app.frame.scale`.
- **The pointer** is divided by the scale before it meets the UI's regions,
  so handlers get `localX` / `width` in the UI's own pixels.
- **Repainting** an LCD's damage still works: each item's box is measured
  through its transform, the root's stretch included.
- The browser preview renders at the frame's size, so the automatic scale
  matches the frame's; a frame's own setting reaches it through
  `frameos_wasm_set_render_scale`.

## Classes

- **Display and flex**: `block`, `flex`, `inline-flex`, `grid`, `hidden`,
  `flex-row`, `flex-col`, `flex-wrap`, `flex-nowrap`, `flex-1`, `flex-auto`,
  `flex-initial`, `flex-none`, `grow`, `grow-0`, `shrink`, `shrink-0`,
  `basis-*`, `items-{start,center,end,stretch}`,
  `self-{auto,start,center,end,stretch}`,
  `justify-{start,center,end,between,around,evenly}`, `gap-*`, `gap-x-*`,
  `gap-y-*`, `space-x-*`, `space-y-*`, `grid-cols-N`, `col-span-N`,
  `col-span-full`.
- **Size and space**: `w-*`, `h-*`, `size-*`, `min-w-*`, `min-h-*`,
  `max-w-*` (also `xs` .. `7xl`), `max-h-*`, `p-*`, `px-*`, `py-*`, `pt-*`,
  `pr-*`, `pb-*`, `pl-*`, `m-*` (also `auto` and negative: `-mt-2`),
  `mx-*`, `my-*`, `mt-*`, `mr-*`, `mb-*`, `ml-*`, `aspect-square`,
  `aspect-video`.
- **Position**: `absolute`, `relative`, `inset-*`, `inset-x-*`, `inset-y-*`,
  `top-*`, `right-*`, `bottom-*`, `left-*` (negatives too).
- **Colour**: `bg-*`, `text-*`, `border-*` with Tailwind's palette
  (`slate` .. `rose`, `50` .. `950`), `black`, `white`, `transparent`, an
  opacity (`bg-black/50`) and any CSS color in brackets (`bg-[#123456]`,
  `text-[tomato]`). Gradients: `bg-gradient-to-{t,tr,r,br,b,bl,l,tl}` with
  `from-*`, `via-*`, `to-*`. `opacity-*` multiplies into everything inside.
- **Borders and corners**: `border`, `border-{0,2,4,8}`, `border-[3px]`,
  per side (`border-b`, `border-t-2`, `border-x`), `rounded`,
  `rounded-{none,sm,md,lg,xl,2xl,3xl,full}`, `rounded-[12px]`, per side and
  corner (`rounded-t-lg`, `rounded-bl-xl`).
- **Text**: `text-{xs,sm,base,lg,xl,2xl..9xl}` (each with its line height),
  `text-[24px]`, `font-{thin..black}`, `font-sans`, `font-serif`,
  `font-mono`, `font-[Family_Name]`, `italic`, `underline`, `line-through`,
  `uppercase`, `lowercase`, `capitalize`, `text-{left,center,right}`,
  `leading-{none,tight,snug,normal,relaxed,loose}`, `leading-6`,
  `leading-[1.2]`, `whitespace-nowrap`, `truncate`, `line-clamp-N` (both end
  in an ellipsis), `stroke-N` / `stroke-[3px]` with `stroke-<color>` (a line
  around the letters, [Text and fonts](#text-and-fonts)).
- **Overflow**: `overflow-{hidden,clip,auto,scroll,visible}` and per axis
  (`overflow-y-auto`, `overflow-x-hidden`).
- **Transforms and motion** ([Motion](#motion)): `translate-x-*`,
  `translate-y-*` (the spacing scale, `1/2`, `full`, `[3px]`, negatives),
  `scale-*`, `scale-x-*`, `scale-y-*`, `scale-[1.7]`, `rotate-*`,
  `-rotate-*`, `rotate-[17deg]`, about the box's center;
  `transition`, `transition-{all,colors,opacity,transform,none}`,
  `duration-*`, `delay-*` (ms, or `[2s]`), `ease-{linear,in,out,in-out}`;
  `animate-{spin,ping,pulse,bounce,none}`.
- **Variants**: `sm:`, `md:`, `lg:`, `xl:`, `2xl:` test the image's width
  (640, 768, 1024, 1280, 1536 px), `portrait:` and `landscape:` its shape;
  `hover:`, `active:` and `group-hover:` the pointer ([Events](#events));
  `focus:` the field that has the keyboard and `placeholder:` a field's
  placeholder text. Every other variant (`dark:`) never applies on a frame.

A class this does not know is ignored, as a browser ignores one Tailwind did
not generate.

## Events

An element can have handlers, as in React, and its classes can follow the
pointer:

```tsx
let count = 0
export const get = () => (
  <div className="flex items-center justify-center bg-slate-900">
    <div className="rounded-xl px-8 py-4 bg-sky-500 hover:bg-sky-400 active:bg-sky-700 text-3xl text-white"
      onClick={() => { count++ }}>
      {`Tapped ${count} times`}
    </div>
  </div>
)
```

- **`onClick`** runs on a `tap` (a press and a release in one place, by
  finger, pen or mouse), and on a slow panel (e-paper) on a `longPress` of
  an element with no `onLongPress` too (no press shows there, so people hold
  until something does; a fast panel keeps a phone's rule), **`onDoubleClick`**
  on a `doubleTap`, **`onLongPress`** on a `longPress`, **`onPointerDown`** / **`onPointerUp`**
  on the raw press and release, **`onPointerMove`** as the pointer moves,
  **`onSwipe`** on a `swipe` (its `direction`, to the element it began on,
  wherever it lifted), **`onPinch`** on a `pinch` (two fingers that moved,
  once, when the first lifts: `scale`, and `startX` / `startY` to `x` / `y`
  between them, to the element under the point between them at the start;
  neither finger is a tap or a swipe then). A swipe in from the screen's edge is the frame's
  (`edgeSwipe`, docs/events.md "Edge swipes"): no element hears any of that
  touch, so a slider at the edge of a page is safe from it. The handler gets the event's payload plus `type`, `localX` and `localY`
  (from the element's corner) and `width` / `height` (the element's size,
  2026.10.22+): `onClick={(e) => ...}`. `e.target` (a copy of the event,
  as React's) is there for a field's edit and a box's scroll only
  (`e.target.value`, `e.target.scrollTop`): a pointer's handler has none
  since 2026.11.14. The innermost element
  with a handler for the event takes it, so a tap on a label inside a card
  runs the card's `onClick`.
- **A press is captured**, as a browser captures a touch: the innermost
  element with an `onPointerDown` or `onPointerMove` under the press gets
  that pointer's `pointerMove`s and its `pointerUp` until it lifts, inside
  its box or not, and no other element hears them (unless it scrolls, or a
  box that scrolls is drawn over it: that box is dragged,
  [Scrolling](#scrolling-and-clipping)). `localX` / `localY` stay
  from its corner, so they go negative or past its width: a slider clamps
  them. `localX / width` is how far along it the finger is, so a slider
  needs no width of its own and works on any frame. A press lost without
  its release (a `pointerCancel`: the input overflowed, the device went
  away, the browser lost the capture; docs/events.md "Pointer") is the
  holder's `onPointerUp` with `type` `"pointerCancel"`, so every drag lets
  go (2026.11.17+; before it, no element heard it and a drag stayed held).
  A press whose element a render took away (a press that changed the
  screen: a record button held to talk, whose recording's screen hears the
  release) lets go, as a browser's capture does when its element leaves
  the page: its moves and its release go where an unheld pointer's would
  (2026.12.7+; before it, they went nowhere). An element still there after
  the render keeps its press. A move with no press goes to the element under it,
  as in a browser, with `buttons` 0: a mouse or a pen passing over (a finger is over nothing
  until it presses). `buttons` is the mask of what is held (`1 << button`), so a slider or a
  paint brush that follows the pointer acts only while it is set. A drag renders at
  the frame's render rate, with the newest position (the ESP32 coalesces a
  finger's moves while a render runs); the positions of the moves it stood for
  are in `e.points` (`[x, y, x, y, ...]`, oldest first, from the element's
  corner as `localX` / `localY`; docs/events.md "Pointer"), so a drawing keeps
  every point of a stroke.

  ```tsx
  const setLevel = (e) => { level = Math.max(0, Math.min(100, Math.round((e.localX / e.width) * 100))) }
  <div className="h-8 rounded-full bg-white/10" onPointerDown={setLevel}
    onPointerMove={(e) => { if (e.buttons) setLevel(e) }}>
    <div className={`h-8 w-[${level}%] rounded-full bg-sky-500`} />
  </div>
  ```
- **The frame renders again after a handler**, whatever it did: a handler
  changes what the next `get()` returns (a module variable, `frameos.setState`,
  `frameos.remember`), and the picture follows. A pointer handler
  (`onPointerDown`, `onPointerMove`, `onPointerUp`) that returns `false` asks
  for no render: what it did shows with the next one (2026.11.15+; other
  handlers' `false` is a value like any other). A drawing keeps a stroke's
  points at every move (`e.points` too) and asks for a render at every move,
  on e-paper as well: the frame renders when its glass can take the next
  picture, and the moves that came meanwhile arrive as one with their
  `points`, so each partial update carries all of them (the Sketchbook and
  Handwriting notes samples, their `ink.ts`; `test_smooth_ink_scenes.nim`;
  docs/realtime-rendering.md "A stroke on e-paper").
- **`hover:`** applies while the pointer is over the element, **`active:`**
  while it is pressed on it, **`group-hover:`** while the pointer is over an
  ancestor with the class `group`. A change renders again. A finger that
  lifts is over nothing, so on a touch screen `hover:` lasts for the press.
  On an ESP32 a tap whose press and lift were handled before any render drew
  its `active:` look (both behind a busy render) keeps the look with its
  answer, for 150 ms once a render has drawn it (`pressLinger`), and an
  LCD's touch task shades the element a finger lands on in the picture on
  the glass before any render at all, `active:` class or not, until the
  scene's next picture (docs/realtime-rendering.md "A press shows at once").
- **Renders cost what they cost on the panel.** On an LCD, a HyperPixel or
  the browser preview a click answers at once; on e-paper it answers in a
  refresh, so e-paper draws no `hover:` or `active:` at all (a press asked
  for a refresh of its own, and the tap's render waited behind it:
  `ui/fos_ui_events.c`). Every handler is a render, so an app
  that follows a finger checks `app.frame.fast` (2026.11.10+, the same in a
  handler, `onEvent` and `get()`; before it, `!app.frame.paper`, where an
  ESP32 said paper on an LCD outside a render) and takes the whole drag as
  one `onSwipe` where it is false, as the Map scene does, and two fingers as one `onPinch`
  (2026.11.10+): a frame rendered on its plane hears a gesture only when the
  fingers are off the glass, so there it is the one way to zoom.
- **Where the events come from**: the dispatcher's pointer events and
  gestures (`docs/events.md` "Input"), on every host: a Pi's touch screen or
  mouse, the touch glass of an ESP32 LCD board (the SenseCAP Indicator, the
  reTerminal Sticky and E1003), the pointer over the browser preview, and
  `POST /event/pointerDown` / `pointerMove` / `pointerUp` (0..32767 across
  the panel).
- **How**: the JSX reader keeps the handler functions in the app's
  interpreter, by the component they are its (the root's, `get()`'s, in an
  app without the tree), and numbers them in the tree; the
  layout hands back the boxes of the elements with handlers or pointer
  classes (`UiRegion`), placed where the UI lands in the canvas (its cell, or
  the canvas's corner when the UI is the canvas's size; a UI drawn scaled is
  not hit-tested); the interpreter hands its scene's pointer events to them
  (`ui/events.nim`, `runEventInner`) before the scene's event nodes, and the
  scene listens for pointer events while a UI has regions. A handler runs
  in its app with the bridge set up as for `get()`; one that throws is logged.
  An interpreter released since the render (an ESP32 short of memory, a
  sleeping frame) took its handlers with it: the tap draws the UI afresh and
  nothing else happens.
- **Where a rule lives**: what an event does to a UI is C,
  `ui/fos_ui_events.c`, one file for every host (docs/greenfield.md step
  5.5): what a press captures, what a drag scrolls and how the box goes on,
  where a tap puts the keyboard, what a key of it does, where Tab goes, when
  a timer is due. It works on plain values (the regions, `UiInput`, a UI's
  state `fos_ui_target_t`, an event read once into `fos_ui_event_t`) and
  keeps nothing of its own. `ui/events.nim` is its Nim side: which UIs
  there are, an event's JSON read into those numbers, a field's text edited,
  a payload made and a handler called, each asked for through
  `fos_ui_host.h`. A new rule is a case in the C file; a new kind of handler
  is a `UiEvent` in the layout, a walker attribute and its `FOS_UE_*`
  number, which the Nim module asserts against the header. The module
  asserts the same of every struct the two share, field by field.

### The mouse cursor

A frame with a mouse draws its cursor (docs/events.md "The cursor"), and an
element says what it looks like over it with Tailwind's `cursor-*` classes:
`cursor-pointer` (a hand), `cursor-text` (an I-beam), `cursor-move`,
`cursor-ew-resize` / `ns-resize` / `nwse-resize` / `nesw-resize` (and
`col-resize`, `row-resize`, the one-sided `e-resize` ... `se-resize` as their
axis), `cursor-grab` / `cursor-grabbing` (the hand), `cursor-default` /
`cursor-auto` (the arrow) and `cursor-none`. One more is FrameOS's own:
`cursor-resize` (or `cursor-resize-[14px]`) on a window's frame that resizes
from its edges: the shape is that of the edge or corner the pointer is
within 12 px (or the given width) of, which is how every desktop's frame
picks the edge a press drags (`cursor_shape.nim` `edgeCursor`).

- The class is the element's own: the topmost element under the pointer
  decides, one with none is the arrow, and a child does not inherit its
  parent's, so a title bar or a scene inside a resizing frame shows its own.
  A `<Scene>` / `<yield />` on top hands the question to the scene in it, in
  its own coordinates, through the layout as a press goes
  (interpreter.nim `cursorShapeAt`, `ui/events.nim` `uiCursorAt`).
- A press an element holds keeps its cursor until it lifts: a window being
  resized shows its arrows wherever the mouse goes.
- An element with a `cursor-*` class and nothing else is a region for the
  cursor alone: it takes no press and asks for no event.
- On an ESP32 with a Bluetooth mouse the cursor is drawn on an RGB LCD (the
  SenseCAP Indicator) by the loading mark's task, and nowhere else.
- In the browser preview (`frameos-wasm`, the scene workspace's "The frame's
  mouse cursor" toggle) the runtime says the shape under the page's pointer
  (`frameos_wasm_cursor`, the worker's `cursor` message): the page shows it
  as its own cursor by CSS name, or hides its own over the canvas and draws
  the frame's picture of it into the canvas (`frameos_wasm_cursor_sprite`,
  `frameos/wasm/src/cursor.ts`), put away before each frame is painted.

## Fields and the keyboard

What a person could do on a UI is also what the voice key sends its control
plane (docs/voice-chat.md "Voice actions", `ui/layout.nim` `uiSpots`): each
element with an `onClick`, each field and each box with more to scroll, with
its text, its `aria-label` / `title` / `alt` / `placeholder`, and the text of
the row it sits on. A password field's text is never in it. `uiAction`
(docs/events.md) presses, types into or scrolls one by the id listed there.

`<input>` and `<textarea>` are fields to type into, controlled as in React:
the field shows `value`, and every edit calls `onChange` (or `onInput`)
with the text as it would be, as `e.value` and `e.target.value`. Keep it
in a variable and set it there; the frame renders again after the handler,
like after any other.

```tsx
let city = 'Brussels'
export function get(app) {
  return (
    <div className="flex flex-col gap-2 p-4 bg-slate-900 text-white">
      <span className="text-sm text-slate-400">City</span>
      <input className="h-12 px-3 rounded-lg bg-slate-800 text-xl focus:bg-slate-700"
        value={city} placeholder="Where is it?"
        onChange={(e) => { city = e.target.value }}
        onKeyDown={(e) => { if (e.key === 'Enter') frameos.setState('city', city) }} />
    </div>
  )
}
```

- **A tap on a field gives it the keyboard**, the caret where the tap
  landed. A tap anywhere else (a button, the page) takes it away and then
  does what it does; so do Enter in an `<input>` (a `<textarea>` gets a new
  line) and Escape.
- **`autoFocus`** gives a field the keyboard without a tap, once: when it first
  shows saying so, or first says so (`autoFocus={searchOpen}`, for a search a
  button opens). The render that shows the field shows the keyboard with it.
  Put away, it stays away until the field stops saying it and says it again. A
  runtime from before it waits for the tap.
- **The frame's `back`** (a swipe in from the left edge, a Back key, two keys
  held together on a board without one: docs/buttons.md) puts the keyboard away as Escape does, and
  goes no further: the scene, its layout and their apps never hear that
  `back`, so it does not also leave the page or the scene. A key's accents
  or a selection made by touch go first, the keyboard staying; an open
  `<select>`'s list and a link's code go too. Every host, from
  `interpreter.runEvent` (`ui/events.nim` `uiBack`); a built-in scene puts
  its own away.
- **The keyboard is on the screen** when the frame has none of its own: a
  US layout under the UI, which is laid out in what is left and scrolled so
  the field shows. Its pages are letters (shift for one capital, shift
  tapped twice for all of them), `123` and `#+=`; a `type="number"` field
  gets a number pad, four keys by four, every key one wide. Its keys stop
  growing on a wide panel (on a narrow one a key is about as tall as a tenth
  of the width), and every row is then as wide as the page's widest one, the
  space bar taking what the keys beside it leave (not the panel's width). A
  key is a region of the UI like a button, so it works with a finger, a pen or
  the mouse over the preview, and on e-paper too, a refresh a key (it shows no
  press there). An ESP32 board has no keyboard of its own: a Bluetooth one
  (`fos_bt.c`) puts the one on the screen away as on a Pi.
- **On a round panel** (the HyperPixel 2.1" Round, `panel_shape.nim`
  `panelIsRound`) a UI that is the whole canvas gets the keyboard higher up,
  its last row four fifths of the way from the circle's centre to its rim,
  each row cut to the chord it sits on (`RoundInset` in from the rim) with
  its keys narrower where the circle is, on no band of its own; the UI is
  laid out above it (`keyboardBox`, `UiInput.round`). The same on the round
  ESP32 boards (the Waveshare 1.75" AMOLED, the CrowPanel 1.46" rotary:
  `boardPanelRound`).
- **On glass with rounded corners** (the ESP-Mosaico, the CrowPanel 2.01"
  watch: `panel_shape.nim` `panelCorners`, `boardPanelCorners`) a row the
  corners reach is as wide as the glass is at its lower edge, its keys
  narrower there (`keyboardTree`'s `corners`, which `layoutUi` is handed for
  a UI that is the whole canvas, and the frame's docked keyboard too).
- **Inside a layout** the keyboard is the frame's, not the scene's
  ([The frame's keyboard](#the-frames-keyboard)): on a small screen it takes
  the bottom of the panel and the whole layout, its bars included, is laid
  out above it; on a desktop of windows it is a window of its own over every
  other.
- **The keyboard reaches the screen's edges**, so a press on it is a key and
  never an edge swipe (docs/events.md "Edge swipes"): a finger on its outer
  keys types instead of changing the scene. A key is typed where the finger
  lifts, however it rolled on the way, and a tap between the keys or in the
  keyboard's margin at the very edge is the nearest key, as on a phone.
- **Two thumbs taken for one finger type both keys.** A touch controller
  that tracks one point (the SenseCAP Indicator's FT6336U) glides it from
  one thumb to the other when the second lands before the first lifts, and
  the tap comes only where the second one is. A tap that went down on
  another character 1.5 keys or more to the side, mostly sideways and
  within 250 ms, types that key first (`type_glided` in `ui/fos_ui_events.c`). A
  thumb rolling goes up the keys and a finger sliding to choose takes
  longer: both type where they lift.
- **A key just typed stays lit** for a moment (250 ms from the first render
  that shows it) in its pressed color, so a quick tap that the panel never
  showed pressed still says which key it was. Not on e-paper.
- **A key held shows its symbol and accents**, as on a phone: after the dispatcher's
  long press (`gestures.longPressMs`, delivered while the finger is still
  down on every host that ticks: the Pi, the ESP32 awake, the preview) the
  key lights and its accented forms come up in a row of keys above it —
  `a` gives `à á â ä æ ã å ā`, `e` `è é ê ë ē ė ę`, and so on for `c i l n
  o s u y z`, with `$ - " ' . ? ! 0 %` giving `€ £ ¥`, dashes, curly quotes,
  `…`, `¿ ¡ ° ‰` (`ui/keyboard.nim` `Accents`); under shift the letters are
  capitals. Every letter also holds a symbol, after SwiftKey: the digits
  over `q`–`p`, `@ # & * - + = ( )` over `a`–`l`, `_ $ " ' : ; /` over
  `z`–`m` (`ui/keyboard.nim` `Hints`), and the letters page's full stop holds
  `!` and `?`, which that page has no keys for (on the symbols page and the
  number pad `.` holds its `…` alone). The first symbol is drawn small and dim in the
  key's top right corner. It is the first form of the key's row, always right
  over the key and lit, the other forms in order away from it toward the side
  with room: to the right, or for a key in the right half (`o`, `u`) to the
  left, narrower when a long row needs it, so the finger slides through every
  form without reaching the screen's edge. Hold a letter and lift, and its
  symbol is typed. Sliding sideways moves the light
  along the row by how far the finger went (`UiInput.accentFrom`), at any
  height from above the row to a couple of rows below it (no need to go up
  onto the row), and the light follows on e-paper too (a touch e-paper
  draws it in a partial update); a row without a symbol (`$` on the symbols page) is
  centred on its key and lights the form nearest the finger's x. Lifting
  types the lit one. Slid far away from the row, nothing is lit, and lifted
  there the row stays up for a tap on one. Lifted or tapped anywhere else,
  the row goes away and the tap does what it does (a key types); the
  frame's `back` closes the row first and keeps the keyboard.
  The row is centred on the key as far as the screen, or a round panel's
  circle, allows, and goes under the key when there is no room above. Keys
  with neither a symbol nor accents have no hold, but for backspace:
- **Backspace held erases** one character at the long press, then one every
  100 ms, every 50 ms after a dozen, until the finger lifts. On e-paper it
  erases once: a refresh a character is seconds.
- **The space bar dragged moves the caret**, as on a phone: once the finger
  has moved sideways more than a tap's slop (and more sideways than up or
  down: a thumb landing low on the bar and rolling up is typing the letter
  above it), every 0.45 of the bar's height sideways is one character left
  or right, and every bar's height up or down a line in a `<textarea>` (the
  start or the end of an `<input>`), each an arrow key to `onKeyDown`. Its
  release types no space.
- **A real keyboard** (a Pi's, the computer's over the preview) types into
  the field instead: once a key has been typed on one, fields get no
  keyboard on the screen. Left and right, Home, End, Backspace and Delete
  move and erase; Up and Down move a line in a `<textarea>` (keeping the
  column they set out from, to the start or the end off its first or last
  line) and go to the start or the end of an `<input>`.
- **`onKeyDown`** hears every key typed into the field, before it applies:
  `e.key` is the character, or `Enter`, `Backspace`, ... (and the rest of
  the `keyDown` payload from a real keyboard). It cannot stop the key.
- **`type="password"`** shows a dot a character; **`placeholder`** shows
  while the value is empty, in its `placeholder:` classes, else at half the
  text's color.
- **Styles**: a field is a box like any other (no default style), whose
  text is one line (`<input>`, scrolled sideways to keep the caret in sight)
  or wraps (`<textarea>`, scrolled down to it). A `<textarea>` with more
  text than fits scrolls like a box with `overflow-y-auto` ([Scrolling](#scrolling-and-clipping)):
  a finger drags it, a wheel scrolls it, a bar says where in it you are,
  and it keeps its place when it lets go of the keyboard; an edit or a key
  brings the caret back into sight. The caret is the text's
  color. `focus:` classes apply while it has the keyboard.
- **A field without `value`** shows what is typed while it has the keyboard
  and forgets it after: always give it one.
- **A `value` the app changed** (in `onChange`, or anywhere since) is what
  the next edit starts from, as in React. The caret, and a selection, stay
  on their text when what is before them is unchanged, or what is after
  them (lines added above or below, as a code editor's window of lines
  slides: [Scrolling](#scrolling-and-clipping)); otherwise the caret goes to
  the end (a line the Terminal empties on Enter).
- **Colored text**: `<span>`s (and text) inside a field, whose text together
  is its `value`, draw it each in its own classes (`text-*`, `font-*`), as a
  code editor colors its tokens. The caret, the selection and the keyboard
  work on the value as before. Children that do not spell the value (an edit
  the app has not seen yet) are not drawn: the value is, in the field's own
  style.

  ```tsx
  <textarea value={code} onChange={(e) => { code = e.value }}
    className="whitespace-nowrap overflow-x-auto font-[Cascadia_Mono]">
    <span className="text-[#569cd6]">const</span>{' x = '}<span className="text-[#b5cea8]">1</span>
  </textarea>
  ```

- **`whitespace-nowrap` on a `<textarea>`**: its lines are not wrapped, and
  with `overflow-x-auto` a long one scrolls it sideways under a finger or the
  wheel, as the caret does.
- **`frameos.measureText(texts, {className, width})`**: how tall each text is,
  in pixels, set in those classes' font, size and `leading-*` into `width`
  exactly as a `<textarea>` of that width sets it (the same typesetting:
  wrapped at spaces, spaces kept, an empty text one line). An app that lays
  out wrapped rows itself measures them before they are drawn: the Code
  editor's line numbers beside each line's first row, and the height of the
  lines out of sight in a virtualized list (`layout.nim` `measureText`).

How: the field is a region of the UI's layout (`UiRegion.field`), its
text and caret are kept with the UI's input state (`UiInput`: `focus`,
`text`, `caret`), and `ui/events.nim` edits them as `ui/fos_ui_events.c`
says, from a key of the
keyboard (`ui/keyboard.nim`, keys numbered from `KeyBase` like handlers),
`textInput` or `keyDown`, then runs the field's handler. The layout places
the caret from a tap with the text's own glyph boxes, draws it as a bar in
the field's viewport, and lays the keyboard out under the UI as another
tree with Tailwind classes. A key with accents carries an `on-long-press`
handler of its own number; the hold sets `UiInput.accents` to the key, the
layout draws the row from where it placed that key (`accentPopup`, its
forms handlers from `AccentBase`), and the holding pointer's moves and
release are the row's until it lifts (`UiTarget.holdPointer`, the finger's
x in `UiInput.accentX`, the lit form in `accentLit`). What happens with
time — a typed key's light going out (`UiInput.flash`), backspace held —
is the dispatcher's tick asking `uiTimerDue` and sending the scene showing
`uiTimer` (docs/events-contract.json: the runtime's own, `internal`, no
scene listens for it), which `dispatchUiEvent` turns into the next erase or
a render. A host that ticks only while input is held (the preview) also
ticks while `uiTimersPending`; the Pi's message loop wakes every 20 ms then.

### The frame's keyboard

A field of the scene a layout wraps (docs/scene-layouts.md), or of the layout
itself (a launcher's search), types on a keyboard the frame draws, not one
inside the scene's `<yield />`:

- **On a small screen** (a layout that is no desktop) it is docked: as tall
  as the panel's keyboard would be, across the whole width at the bottom, and
  the layout is laid out in what it leaves above it, so its bars move up or
  shrink with the scene and the focused field is scrolled into sight there. A
  field of the layout's own runs its whole `get()` as the keyboard comes and
  goes, with the canvas that is left. A
  layout that returns a bare `<yield />` while `app.frame.typing` is true
  gives the scene all of it (docs/scene-layouts.md, "While a scene types").
  The layout has the whole panel again when the field lets go.
- **On a desktop** (a layout with scenes open in windows,
  docs/scene-layouts.md "Windows") it is a window of its own over every other
  window and the desktop's bars, at the bottom of the desktop (at its top
  when that would cover the field), with a bar to drag it by; it stays where
  it was dragged. Its keys type into the field of the window in front: a tap
  on it never reaches the layout or a window under it, so nothing comes
  forward, nothing moves and the field keeps the keyboard. It comes up when
  a field there gets the keyboard on the screen (none once a key was typed on
  a real keyboard) and goes when no field has it, or when another window comes
  forward: a window behind keeps its field's caret and draws no keyboard of its
  own, and has the frame's again when it comes back to the front.
- **Everything else is the keyboard's as before**: its look (the layout's
  theme), a held key's accents (drawn over the layout), the space bar dragged,
  backspace held, e-paper's look. A press on it is never an edge swipe, and a
  board its plane renders hands it the press map with the keyboard taken.

How: the interpreter places it before the layout's pass (`placeKeys`,
`ui/layout.nim` `KeyboardDock`, `frameKeyboard`), in the frame canvas's
pixels, and docked gives the layout a view of the canvas above it. The
field's UI lays the keyboard out there (`layoutUiDocked`, from `imageFromJsx`
and the built-in scenes' `drawUi`): its keys are regions of that UI like any
key, at places outside the UI's own image, and what it draws is a picture of
the frame's size that the interpreter draws last (`drawKeys`). A pointer
event on it (`keysTake`) goes to that UI alone (`dispatchUiEvent`'s
`keysOnly`) in its scene's pixels, before the layout sees it. When it comes,
goes or moves, or a key's row does, the canvas is forgotten
(`rhythmForgetCanvases`) and everything under where it was draws again: a
frame buffer kept between renders holds its pixels there. One rule for every
host: the Pi, the ESP32 and the preview run it from `interpreter.runEvent`.

### Selecting, copying and pasting

A field's text can be selected, copied, cut and pasted, as in a browser.

- **On a keyboard** (a Pi's, the computer's over the preview): shift with
  the arrows, Home or End selects from where the caret was; left or right
  without it lets go at that end of the selection. Ctrl or Cmd (`meta`) with
  `A` selects all, with `C` copies, `X` cuts and `V` pastes, the letter as
  the layout has it (else the key it is on: Ctrl+V on a Cyrillic layout
  pastes). `onKeyDown` hears the chord too, first.
- **With a mouse**: a press on a field gives it the keyboard at once, the
  caret where it went down, and a drag from there selects, as on a desktop.
  Shift with a click (or a press) extends what is selected to it, on the
  field that has the keyboard. The modifiers come with the press and its
  tap from the dispatcher (`pointerDown` / `tap` `shift`, `ctrl`, `alt`,
  `meta`: docs/events.md "Input"). A finger dragged over a field still
  scrolls what is around it.
- **On a touch screen**, as on a phone: a long press on a field gives it
  the keyboard and selects the word there (a password's whole text), and
  the finger, still down, slides the selection on to where it goes; a
  double tap selects the word too. Its ends get handles, a bar and a knob
  under it leaning out of the selection, which a finger drags (the other
  end stays), and a menu comes up over it, or under it without room: Cut
  and Copy (text selected, no password), Paste (something on the
  clipboard), Select all (more to select). Copy keeps the selection and
  puts the menu away; dragging a handle hides it until the finger lifts. A
  long press where there is no word brings the menu alone, at the caret
  (Paste). A tap on the field puts the caret there as before, and anything
  typed, a key moved, a tap elsewhere or the frame's `back` lets the
  selection go (`back` first, keeping the keyboard). On e-paper the
  handles drag without a refresh until the finger lifts. Every host,
  ESP32 touch boards included.
- **What is typed replaces the selection**, and Backspace or Delete takes it
  out. Every edit runs `onChange` as before.
- **The clipboard is the frame's** (`ui/layout.nim` `uiClipboard`, 64 KiB at
  most, 4 KiB on an ESP32), shared by every UI on it. A password is never
  copied (a cut takes it out and copies nothing), and an `<input>` pastes
  the clipboard's first line. **In the browser's preview it is the
  computer's**: the worker hands a Copy or a Cut on to the page
  (`{type: 'clipboard', text}`, when `frameos_wasm_clipboard_changes`
  moves), which writes it with `navigator.clipboard` when the person
  pressed a pointer or a key on the preview within the last five seconds
  (`previewHasGesture`: a Copy is theirs then, and a scene's own code, which
  can move the frame's clipboard too, never writes the computer's by
  itself), and a Ctrl/Cmd+V's
  `keyDown` waits for the browser's `paste` event (100 ms at most) so the
  frame gets its text first (`onPaste` in `attachKeyboardInput`, both
  copies of the pointer file; `FrameOSPreview.setClipboard`). The frame's
  own menu's Paste pastes what was last copied either way.
- **The selection is drawn** as a band a line behind the selected glyphs, in
  the text's color at a third, inside the field's viewport (on e-paper,
  where a third dithers into a stipple that eats the glyphs, a solid band
  with the selected text inverted, as a lit key is), and the caret is not
  drawn while text is selected: items like the rest of the UI, so it is
  damaged and repainted as any other change.

How: the selection is `UiInput.sel`, its other end + 1 (0 for none), and the
caret, so everything that moves the caret moves one end of it (`selected`
gives the bytes). A drag of a mouse places the caret as a tap does
(`place`) and its other end where it went down (`anchor`, `anchorX`,
`anchorY`), both from the glyph boxes at the next layout. It is kept
between pulls with the rest of the field (`sel`). A long press or a double
tap sets `word` with `place`, and the layout widens the caret to the word
(`isWordByte`: letters, digits, `_` and any character past ASCII). A
selection made by touch sets `handles` and `menu`: the field's emit leaves
its two ends as regions a pixel wide (`EndsKey`), which the boxes around it
scroll and cut off like any region, and `layoutUi` takes them back out and
draws the handles and the menu (`ui/keyboard.nim` `editMenuTree`, the
keyboard's look) on top, from them. Their handlers are numbered from
`SelectBase` (above the accents, below a `<select>`'s options): + 0 and + 1
the handles, which a press grabs (`ui/fos_ui_events.c`, the other end made the
anchor), + `EditCut` ... the items.

## Keys

Every UI can be used without touching it: from a keyboard (Linux, the
preview), and from a frame's buttons, which are the same keys. **Tab** walks
every element there is to press, in the order of the tree: a field, a
`<select>`, an element with an `onClick`, a link. One stop per element,
however much is inside it: a tile's icon and its name are one tile.
**Shift+Tab** goes back; either goes around past the end. The element the
keys are on is **ringed**: two pixels out from it, sky on an LCD, black and
thicker on e-paper, and its `focus:` classes apply (an element that has any
draws its own focus and gets no ring). A box that scrolls brings it into
sight. **Enter** presses it, as a tap in its middle would (its `onClick`
hears `tap`, with `key: "Enter"`), opens a `<select>`'s list (Tab then walks
the options, Enter picks one and the ring goes back to the select) or gives
a field the keyboard. **Escape** closes a list or a link's card, lets go of
a field, and then takes the ring away. A tap or a click anywhere takes it
away too: the ring is for the keys, as a browser's focus ring is.

A keyboard's Tab gives a field the keys at once (its `onKeyDown` hears the
Tab that leaves it); Ctrl, Alt or Cmd with any of the three is the scene's.
The on-screen keyboard has a Tab key of its own (an arrow to a bar, left of
the comma or the space), which goes to the next field down the tree, around
past the last, the keyboard staying up; held, to the one before. A
`<select>` is passed over there: its list is no place to type.

**A frame's buttons** are the keys, by role (docs/events.md "Buttons",
docs/buttons.md): `next` is Tab, `prev` Shift+Tab (a key that points
somewhere is `next` or `prev` as the frame hangs), `primary` Enter (the
Action key: a reTerminal's green key), `back` and `menu` Escape: a menu key
is a way out, as on a remote. `refresh` is Enter too, for a frame that gave a
key that role by hand. A press is one, and a press comes the moment the key
is up, so every tap counts however quickly they come (the same digit twice
on a calculator), and taps made while e-paper refreshes all land: each moves
the ring from where the one before left it, on what the last render drew, and
the next refresh shows where they got to. A long press stays the frame's
event map's (a reTerminal's arrows held walk the scenes, its green key held
talks). The default maps make the Back key `back` before a UI hears it, which
puts a keyboard or a list away first (above). A UI with nothing to press hears
neither keys nor buttons: its scene hears `next` and `prev` as `forward` and
`back`.

**A frame's buttons turn pages.** On an element in a box that scrolls
([Scrolling](#scrolling-and-clipping)), while the box has more below, `next`
goes to the next element only when it shows whole there. When it does not (it
is cut off at the bottom, or the walk would leave the box for the scene's
header or the layout's bar), the box scrolls down a page instead, its height
less an eighth so the reader keeps their place, and the ring goes to the first
element the new page shows below the one it was on. With nothing to press on
the new page it stays where it was while that shows, else it rings the box
itself. Only at the box's end does `next` go on past it. `prev` mirrors it
upward. Coming into a box that scrolls, from outside it or round past the
walk's end, `next` starts at its first element, the box back at its start
(`prev`: its last, the box at its end): only what shows of a box answers, so
the walk would otherwise come in at the first row in sight, and a list paged
to its end and round could never be rung from its top again. A page turned
goes on from the element the ring was on, in the walk's order, not by how
high each sits: a row's checkbox centred lower than its text is not after it. A box that scrolls with nothing to press showing in it is a stop of
its own, so a long text pages too. Presses that come before the new page is
drawn (quick taps, taps while e-paper refreshes) go on from where the ring
lands, one element each. A keyboard's Tab walks on without pages and brings
what it goes to into sight by what that needs, as a browser does.

**The scene's own code hears them first.** A scene or a layout with an event
node for `keyDown` or `button` keeps every one of them. A JS app subscribed to
them (`"events"` in its config.json) hears each one before the keys move,
and one its `onEvent` returns `true` for is its own: a desktop's Alt+Tab, the
Commander's Tab between its panels, a game's Enter. What it returns `false`
for is the keys'. The UIs never act on it twice: a key the keys take is not
also typed into a field (`interpreter.keysPlanned` decides before anything
hears it, `keysTo` applies it after).

The UIs of the scene showing and of the layout it wears are **one walk with
one ring** (`interpreter.keysTo`, `ui_events.uiKeys`): Tab goes on from the
scene's last element to the layout's first, and a ring in one is never a
second ring in the other. The built-in scenes keep their own: the scene
switcher's highlight is its focus (Tab moves it a tile), and the scene
settings' form walks alone, without the layout around it.

The ring is `UiInput.ring` (the element's key + 1, kept with the UI's input
like a field's focus, and between a plane's pulls), drawn by `ui/layout.nim`
`ring` over the UI and under the keyboard; an element gone from the next
render takes the ring with it and Tab starts over from the top. A page is
turned in two halves: `ui/fos_ui_events.c` `turn_page` decides from the regions
(each knows the box around it that scrolls, `UiRegion.scroller`) and scrolls
the box, and the next layout's `turnPage`, before `reveal`, knows every
element in the box, shown or not, and moves the ring (`UiInput.turn`).
`ui/tests/test_ui_keys.nim` and `tests/test_frame_keys.nim` are where a rule
gets its test.

## Select boxes

`<select>` holds its options, controlled as in React: it shows the `<option>`
whose `value` is its `value`, and a pick calls `onChange` (or `onInput`) with
the option's value, as `e.value` and `e.target.value`.

```tsx
let city = 'oslo'
export function get(app) {
  return (
    <select className="h-12 px-3 rounded-lg bg-slate-800 text-xl"
      value={city} placeholder="Choose a city"
      onChange={(e) => { city = e.target.value }}>
      <option value="oslo" className={city === 'oslo' ? 'bg-sky-600 rounded' : 'active:bg-slate-600 rounded'}>Oslo</option>
      <option value="riga" className={city === 'riga' ? 'bg-sky-600 rounded' : 'active:bg-slate-600 rounded'}>Riga</option>
    </select>
  )
}
```

- Every child of a `<select>` counts as an option, and what is in an option
  is its row.
- **Closed** it is a box like any other, a row of what the option shows (cut
  with an ellipsis to fit) and a chevron in the text color. No option holds
  its `value`: its `placeholder`, at half strength.
- **A tap opens the list**, as wide as the select, on top of everything and
  out of every box that clips or scrolls. A field with the keyboard lets go
  first, and the list is placed for the screen that leaves.
- **It stays on the screen.** It opens below the select if all of it fits
  there or there is at least as much room as above, else above, and is no
  taller than that room, 8 px from the edge. What does not fit scrolls like
  any box, with a finger, a wheel and its bar, and it opens with the option
  the select holds in the middle of it. With room for fewer than three rows
  on either side it keeps three, moved up the screen over the select.
- **A row is as tall as the select** and has its left padding. An option's
  classes are its row's, so what the app lights is its own: the option it
  holds, `active:` for the press. The list's box is the select's background
  and corners with a thin line of its text color around it.
- **While it is up nothing else answers**: a tap on an option picks it and
  closes the list, a tap anywhere else, the frame's `back` or Escape closes
  it. A drag scrolls the list and picks nothing.
- **On a round panel** it keeps an eighth of the height from the top and the
  bottom; on glass with rounded corners, `cornerInset` of them.

How: `<select>` is a region of the layout (`UiRegion.field` 4), and which one
is open is kept with the UI's input (`UiInput.open`). `layoutUi` builds the
list as another tree after the UI is emitted, as it does the keyboard, from
where the select's region landed, so a scrolled or moved select needs no
second pass; its regions are then the only ones, so the page under it needs no
guard. A row's handler is `OptionBase` + its number (picked in
`ui/fos_ui_events.c`; `ui/events.nim` runs its `onChange`, `FOS_UI_DO_OPTION`).

## Links

`<a href="https://…">` opens on a tap. A frame has no browser, so on a Pi and
an ESP32 (and a board its control plane renders for) the link's **QR code**
goes up over the whole UI, as large as fits, black on white on every panel,
with its URL under it and a Close button: a phone scans it and opens the page
there. In the browser (the editor's preview, the playground) the tap opens the
URL in a new tab instead.

```tsx
<p>Tickets at <a href="https://example.com/tickets" className="underline">example.com</a></p>
<a href="tel:+37120000000" className="px-4 py-2 rounded bg-sky-600">Call us</a>
```

- **Only `http://`, `https://`, `mailto:` and `tel:`**, at most 1024 bytes
  with no control characters (`ui/layout.nim` `isLink`); any other href
  (`javascript:` above all) is no link and a tap on it does nothing.
- **An `onClick` of its own replaces it**: the handler runs and nothing
  opens, so an app that routes its own links keeps them.
- **The target** is the `<a>` itself where it is a box (an item of a flex or
  grid container, the outermost element), and in running text (a `<p>`, a
  block) the run of text it is in: a tap anywhere on that text opens the first
  link there. Two links in one sentence want two elements.
- **While the code is up nothing else answers**: a tap anywhere on it, the
  frame's `back` or Escape puts it away. A field's
  keyboard and an open `<select>` go first. A board its plane renders keeps
  it between pulls (`lastingUiInput`).
- `<a>` has no look of its own: give it `underline`, a color, or a button's
  classes. Under a mouse it shows the hand (`cursor-pointer`) unless it has a
  `cursor-*` class of its own (not on an ESP32, which draws no cursor).
- No `<Link>` component: none exists in the runtime or the repo's apps.

How: the walker keeps `href` as a plain attribute (a string; an image ref in
`href` is still a picture). The layout gives a linking `<a>`, or the run of
text holding one, the tap handler `LinkOpen` (past every handler number a tree
can hold, as `OptionBase` is), so a link is a `UiRegion` like any element and
needs no `UiEvent` of its own: it has no JavaScript to call. A tap on it
(`ui/fos_ui_events.c` `open_link`, through `ui/events.nim`) asks the host's `uiOpenLink` hook first: the wasm
runtime sets it (`wasm_main.nim` → `frameos_wasm_js_open_link` →
`Module.onFrameosOpenLink`), and only the browser preview's worker defines
that, posting `openLink` to `FrameOSPreview` (`onOpenLink`, default
`window.open`); a plane's renderer defines none, so its boards get the QR code.
Otherwise the URL goes into `UiInput.link` and `layoutUi` draws the card after
the UI (`linkCard`), as it does a `<select>`'s list, its one region
`LinkClose`. The code is `utils/qr.nim`, the encoder the frame's setup screens
already use, so the ESP32 image carries no second one; it is encoded once per
URL and size (`UiMemo.linkQr`).

## Scrolling and clipping

A box with `overflow-y-auto` (or `-scroll`, `overflow-x-auto`,
`overflow-auto`) shows what fits and scrolls the rest:

```tsx
<div className="flex flex-col h-full">
  <header className="h-12">...</header>
  <div className="flex-1 overflow-y-auto">
    {items.map((item) => <Row item={item} />)}
  </div>
</div>
```

- **Its bar**: a thin bar at its right edge says where in what it holds it
  shows. On a round panel's whole canvas (`UiInput.round`: the circle inside
  the square shows) the bar of a box whose right edge is right of the
  centre is an arc along the rim instead, `RoundInset` and a little in from
  it, across the box's height as far as 45° either side of 3 o'clock
  (`rimBar` in `ui/layout.nim`): every UI that scrolls gets it, the built-in
  scenes' and every app's. On glass with rounded corners it runs between
  them, from where the arc reaches its right edge (`cornerFree`). The app
  does nothing for either.
- **A finger drags it**: once a press on it moves past the tap's slop
  along the way it scrolls, the content follows the finger and nothing is
  pressed (from where the box is at each move, so a `scrollTop` the app set
  during a drag holds); the swipe that ends the drag is the box's, not a handler's. A
  press on an element that takes it (`onPointerDown`, `onPointerMove`: a
  slider) stays that element's, unless the box that scrolls is that element
  or drawn over it (inside it, or over it): a menu that takes its presses, so the
  cover under it that closes it does not, still scrolls under a finger, and a
  slider inside a list stays the slider's. A wheel scrolls the box under the pointer
  (72 px a notch, about three lines; a trackpad's fractions of a notch their
  share of it), and the box around it once that one is at its end. In a
  layout it is routed like the pointer: over a scene in a window it scrolls
  that scene's box in its own coordinates, a window behind's too, without
  bringing it forward. On e-paper the box shows where it got to when the finger
  lifts.
- **A box let go** on a fast panel (an LCD, a Pi's screen) goes on a little
  and slows to a stop (`ui/fos_ui_glide.h`, `let_go` and `coasted` in
  `ui/fos_ui_events.c`). Lifted while it moved, how fast it went under the finger
  over its last moves (timed by the glass's own stamps, `atMs`, where the
  driver gives them; moves closer than 8 ms together are timed together)
  carries it as far as it would have gone in 300 ms, never more than the box
  shows. It leaves the finger at the finger's speed and slows evenly to
  rest, so the way takes twice as long as it would at that speed (600 ms
  uncapped; a box that stops it sooner slows it harder). It is timed from
  the lift, and the lift's own picture is its first step; each next one is
  made as soon as a layout drew the last (`uiGlideDue`: an ESP32's wait and
  a Pi's loop tick at once then, not at the end of their slice), so the
  glide goes on at the pace of the renders, as the drag before it did. Each
  picture is a whole pixel on from the last, and it stops on one unless an
  end of the box stops it (`glideAt`, `stopAt`): what the box holds keeps
  the fraction of a pixel it had under the finger, so pixie draws each shape
  and letter from what it kept (its caches key on the fraction). At a new
  fraction each picture the scene switcher's tiles and names were drawn
  afresh every time, 300-400 ms a picture on the ESP-Mosaico where a drag's
  took 100, and the list then rested at a fraction no later picture hit. A
  glide that set off faster than the finger (it was 350 ms for the same
  way), a lift picture that showed the box where the finger left it and a
  50 ms slice between pictures made a jerk at the lift, a stop of a picture
  or two and then most of the way in one jump on that board (2026-12-03).
  A finger that stopped before
  it lifted throws nothing; a finger on the screen again, the wheel or a
  frame's buttons turning a page stop it where it shows. It runs on the
  UI's timer (`uiTimer`, the dispatcher's tick, which every host has), and
  every UI that scrolls gets it: an app's boxes, the scene switcher's list,
  the settings. A control plane that draws each picture in a fresh process
  keeps the box where it comes to rest (`lastingUiInput`). E-paper does not
  glide: nothing moves under the finger there, and a box going on by itself
  after the lift would be the only motion it ever showed.
- **A step moves what the panel shows**: on an LCD each picture of a drag,
  a glide or the wheel moves the pixels already in the box by the step and
  draws only the strip that scrolled in ("Repainting what changed": "A box
  that scrolled moves"). A box gets it when what is behind its content is
  one flat color under square corners (`bg-zinc-900` on it or around it,
  not `rounded-xl` on the box itself or a gradient behind it) and its rows
  hold text, solid boxes and small shapes; a picture or a gradient in a row
  is drawn again each step, the rest still moves.
- **It needs a height**: a box that scrolls is as tall as its own classes
  or its container make it (`h-*`, `max-h-*`, `flex-1` in a column with a
  height), and lays its children out at their own heights however tall,
  so nothing shrinks to fit it. Without one it is as tall as what it holds
  and there is nothing to scroll.
- **What shows answers the pointer**: the elements inside it are hit where
  they are drawn, and only where it shows them.
- **A focused field inside it** is scrolled into sight, with the keyboard
  up too. A `<textarea>` taller than the box (a code editor's lines) has the
  line of its caret scrolled into sight, or the line a tap placed it on.
- **A drag along a way the box under it does not scroll** (down, over a row
  that scrolls sideways) scrolls the box around it that does, as in a browser.
  So does the wheel.
- **`onScroll`** hears every scroll a finger or the wheel makes (on a slow
  panel, once the finger lifts) and each picture of a box let go:
  `e.scrollTop` and `e.scrollLeft` (also on `e.target`, as React's), in the
  UI's pixels. A scroll the layout makes itself (a caret brought into sight)
  is heard with the next event (a key, a tap): the layout runs inside a
  render, where no handler can. Like any
  handler it runs `get()` again, unless it returns `false` and set no
  signal: then it changed nothing `get()` reads, and the box scrolls on the
  tree laid out last, as one with no `onScroll` does (2026.11.15+; a
  `get()` after every one before). A virtualized list returns `false` while
  the rows it built still cover what shows.
- **`scrollTop={y}`** scrolls the box to `y` when the app changes it (a file
  opened at the top, or where it was left), kept in range; the same value
  render after render leaves the box where a finger took it, as a browser
  does. So another list shown in the same place at the same `y` is where the
  last one was left: give it another place in the tree (the Scene store's
  `place`, an empty box before it). The two together make a **virtualized list**: a box as tall as all
  its rows, spacers for the rows out of sight, and only the rows around
  `scrollTop` built and laid out. The Code editor does this with 2,000-line
  files (`docs/code-editor.md` "The file open").
- **A bar** at its right edge says where in it you are, in the text color.
- **`overflow-hidden`** clips at the padding box without scrolling: a
  picture in a box, a long name cut at the box's edge. Clipping is
  rectangular: a `rounded-*` box does not round off what it clips.
- **Where the scroll is kept**: with the UI's input, by the box's place in
  the tree, as hover and the focused field are; a box that moves to another
  place starts at the top.

How: the box's children are emitted, unscrolled, inside a group of the
display list that cuts them to its padding box and moves them by the scroll
(every item inside is drawn into a view of the canvas that is that box). Its
regions are moved by the scroll and cut to the box. A scroll repaints the box
on an LCD, or moves its pixels ("A box that scrolled moves"); what did not
change in the tree is still taken back unbuilt, and the children of a box
that only scrolled are the same items, under a group moved.

## Themes

The UIs FrameOS builds in Nim (the scene settings and the frame page, the
scene switcher, the keyboard on the screen) take their look from
the layout around the frame's scene, so a desktop's settings look like that
desktop's (`frameos/ui/theme.nim`), and so does a JS app that gives its
elements a `look` ([below](#a-js-app-in-the-desktops-look)). A layout gives its theme in its state as
**`theme`**, an object of roles; the samples set it from their "Look of the
settings pages" field (`Windows 98`: Windows Standard, `macOS`: Light and Dark,
`BeOS`, `Classic Mac`: Classic, `NeXTSTEP`, `OS/2 Warp`: Warp 4, `Omarchy`: its theme's colors, `Commander`, each with High contrast
and FrameOS, the built-in look; `Tiling`: FrameOS and High contrast):

```js
frameos.setState('theme', {
  page: 'bg-[#c0c0c0] text-black',
  button: ['bg-[#c0c0c0] border-t-1 border-l-1 border-white', 'border-b-1 border-r-1 border-black'],
})
```

A role is a string of classes, one box, or a list of them, a box each, one
inside the other: a bevel is two or three boxes, as a box has one border color.
The element keeps its place and size (`w-`, `h-`, `shrink-0`, position, the text
size) on the outermost box, which also takes its presses, and how its content is
laid out (`flex`, `items-`, `justify-`, padding, gaps) on the innermost; its own
look (`bg-`, `text-` colors, `border`, `rounded`, font weights, `opacity-`, with
their `active:`, `focus:` and `placeholder:` forms) gives way to the role's. A
role the theme leaves out keeps the element's own look.

| Role | What |
|---|---|
| `page`, `bar` | the page (its background and text color) and its header's line |
| `button`, `primary`, `selected` | a button, the one that does it (Save with something to save), one lit while what it opens shows |
| `field`, `option`, `picked` | a select box or a line to type on, a select box's option, the option it holds |
| `switch`, `switchOn`, `knob`, `knobOn` | a switch's track and knob, off and on |
| `muted`, `accent` | quieter text, the switcher's dot for the scene it was opened from |
| `card` | the frame page's facts |
| `tile`, `tileLit` | a scene in the switcher, the one the keys are on |
| `keyboard`, `key`, `keyMod`, `keyLit` | the keyboard on the screen, a key, a key that does something else, one lit (shift, held, just typed) |

`page`, `bar`, `muted`, `accent`, `option`, `picked` and `keyboard` are one box
always (a list's innermost). A `look="field"` box around one text field (a magnifier
and an `<input>`, say) is that field to a finger as well: a tap anywhere on it,
its glyph and padding too, focuses the field as an HTML `<label>` would
(`UiRegion.labelFor`), with or without a theme. A child of it with a handler
of its own (a clear button) keeps its taps. The samples set no theme on
e-paper, where the pages keep their black on white, except High contrast.

On every host, an ESP32 included: there a layout's theme costs about 7 KB of
the S3's flash (2026-11-15).

### A JS app in the desktop's look

A JS app takes the same theme where it asks for it: **`look`**, one of the
roles above, on any element (2026.11.10+):

```tsx
<div look="page" className="flex flex-col bg-slate-900 text-white">
  <div look="bar" className="flex items-center h-12 px-4">Files</div>
  <div look="button" className="px-3 py-2 rounded-lg bg-slate-700" onClick={up}>Up</div>
</div>
```

An element with `look` takes the desktop's look for that role where a layout
around the frame's scene gives a theme (a desktop, its windows included): it is
dressed as a Nim UI's element of that role is, its own look giving way to the
role's, a list of boxes going around it, the outermost taking its place and its
presses. With no theme, an empty one, or a role the theme leaves out, it keeps
its own classes, so an app writes its own look as it always did and is drawn in
it everywhere else. **An element without `look` always keeps its own classes**:
that is how a scene with a look of its own opts out, a custom button among
themed ones included. `role` is not used for theming: it stays the app's own
(ARIA's) attribute. `option` is a row that lights while pressed, as a select's
option does, and `tile` a square picture's box. A memo()'d element keeps the
look it was read in until its props change.

The **Theme roles** sample (`repo/scenes/samples/Theme roles`) draws every
role, each with its name, live where it can be (the buttons press, the switch
toggles, the field types): open it in a desktop to see that desktop's theme, or
full screen for FrameOS's own look. `frameos/src/frameos/tests/test_theme_roles_scene.nim`
renders it under every theme the desktop samples give; with
`FRAMEOS_THEME_SHOTS=<dir>` it writes one picture per theme there.

**`app.frame.theme`** is the theme itself (its roles' class strings, or lists
of them), undefined with none: for what `look` cannot dress, such as an
`<svg>` drawn in the accent's color or a mask in the page's color. The Files
sample (`repo/scenes/samples/Files`) does both: its folders take the accent's
`bg-[#…]`, and its thumbnails' rounded corners, masked in the page's color, are
square where the theme's tiles are.

How: the JSX walker (`js_runtime/jsx.nim`) reads `look` instead of keeping it
as an attribute and hands the element to `ui/theme.nim`'s `role`, as the Nim
UIs do; `themeSource` is the layout's `theme` during its pass
(`interpreter.layoutTheme`), on the Pi, the ESP32 and in the browser alike.
On the ESP32-S3 image the walker's part is about 0.4 KB and `app.frame.theme`
0.1 KB of flash (2026-11-16).

## Text and fonts

Text is the frame's default face (Ubuntu) unless `font-*` names another. A
frame finds families and bold or italic faces among the fonts in its assets
folder (`fonts/`), as SVG `<text>` does: on an ESP32 that is its SD card,
where every TrueType file is read where it lies (docs/esp32-fonts.md), and
`font-[File-Name.ttf]` names one file. A bold weight no face has is drawn as
its outline thickened. A layout keeps up to 128 family names. Emoji draw in
colour where the frame's fonts folder has the emoji font (Noto Color Emoji):
a colour glyph is a picture, so each is an `<image>` at the pen in the same
tree as the glyph paths, drawn by the same pass, its box damage like any
element's, kept at the size drawn in pixie's colour glyph cache
(docs/esp32-fonts.md "Emoji"); its advance is in the layout and in
`frameos.measureText`. SVG `<text>` does the same. White space collapses as in
HTML; lines wrap at spaces.

**Content that has to fit**: nothing in the layout shrinks text to its box
(`render/text`'s `overflow: fit-bounds`). An app measures and decides:
`frameos.measure(<div className="text-[40px]">...</div>, { width })` is the
size that block comes to when it is laid out that wide, `{ width, height }`,
its own width where its classes say one and as tall as what is in it: text
of several sizes that wraps, a card, a list. Nothing is drawn and nothing of
it kept (its handlers are nothing, as in `frameos.draw`). The app makes it
smaller until `height` fits, a loop of a few measures (down in steps, then
back up between the last two). It
is `measureUi` in `ui/layout.nim`, the layout's own build and layout of
that tree and no more; `frameos.measureText` stays what a list of plain
lines asks, many at once.

**Letters with a line around them**: `stroke-2 stroke-black` on an element
(or one above it: both are inherited, like the text's color) outlines its
letters, 2 px wide and black, outside them: the line never eats into a
letter, and no letter's line is over another letter. It is what makes text
readable over a photo without a band behind it. Tailwind's names, where they are
an SVG shape's stroke; here they are the text's too, and both are needed: a
width with no color, or a color with no width, draws none. The width is a
whole number of pixels up to 8 (`stroke-[3px]` too), in the layout's pixels.
The line is no stroke: under all the fills, each letter has one more node
with its glyph and the line's color, which pixie fills at whole pixels
around the letter's place and not at it, a ring of eight copies for every
two of the panel's pixels of width (`SvgNode.stamp`, set by `emitOutline`
in `ui/layout.nim`: at a render scale of 2, `stroke-2` is four pixels and
two rings). Whole pixels, so every copy is the mask the glyph cache
holds for the letter itself, and there is no scratch picture: the Text
app's outline grows the text's coverage in one, which a caption across a
13.3" panel had no room for on an 8 MB board (2026-11-27). An outlined
letter is two nodes whatever the width, and 9 fills at 1 or 2 px, 17 at 3
or 4: it is for a caption or a headline, not a page of text. Such a node
never counts as moved when a box scrolls (`movable` in
`ui/display_list.nim`): it is drawn again.

### The glyph cache

A text is drawn a glyph at a time, and a glyph is drawn from the coverage it
had the last time it was drawn at that size and quarter-pixel offset, as
LVGL draws its pre-rasterized fonts, with pixie's own rasterizer and blends
(`pixie/paths.nim`, "The glyph cache"):

- The layout emits each glyph as a **glyph path** (pixie's `glyphPath`): the
  face, the rune, the size and the glyph's box, read from its glyf header,
  and no outline. The SVG reader makes `<text>` in one colour and without a
  stroke the same way, and pixie's `fillText` (the Text app, status
  screens, error frames) draws through the same cache.
- A fill of a glyph path at a translation and a uniform scale, in one
  colour, blended normally, is a lookup and a blit: the mask's rows go
  through the surface's own coverage store (`fillCoverage`), so RGBX, 565,
  luma and sixteen greys with their dithering are drawn as a fresh fill
  draws them. A miss reads the outline, rasterizes it through the filler a
  fill runs, trims it to the pixels it covers and keeps it at **four bits a
  pixel**; the outline is let go.
- Keyed by the face's serial (never reused, as an address would be), the
  rune, the size under the scale (1/64 px) and the offset's quarter pixel
  each way. The least recently used glyph goes first when the budget is
  full: on an ESP32 a 32nd of the memory the panel leaves the scenes
  (`memory.sceneMemoryBytes`, `glyphCacheBudgetBytes`), 64 to 128 KB on an
  8 MB board, up to 512 KB on 16 MB and 1 MB on 32 MB, where many faces
  from the SD card fill it (docs/esp32-fonts.md): the budget is a ceiling the
  cache fills and keeps, so it is what a board can spare, not what its
  panel's size suggests (a glyph's mask follows its font size; the 13.3"
  E1004 gets 78 KB, the E1003, whose layout and scene drew 69-83 KB of
  letters, 128 KB); 1 MB on a Pi's render thread, 512 KB in the browser preview,
  nothing in pixie's own tests unless they ask. It is emptied with pixie's
  coverage cache when render memory runs short. It is the render thread's
  own (`{.threadvar.}`): a value nobody else touches.
- A host that starts a **pass** per render (`newGlyphCachePass`; the
  ESP32's two render paths do) keeps what fits when a render needs more
  than the budget: a miss never puts out a glyph the same render drew, it
  draws from a mask made and let go. Plain LRU put out each glyph just
  before the render drew it again: 3 hits in 62 a render on the E1003 at
  64 KB (v2026.11.13), 44 with passes, all of them with 128 KB.
- A glyph lands at most an eighth of a pixel from where the typesetter put
  it, and its edge pixels may differ from a fresh fill by up to half a step
  of sixteen. What the cache cannot do exactly is filled from an outline
  made for that fill: a rotation or a skew, a gradient, a stroke, a mask
  blend, a glyph larger than 48 K pixels.
- The typeface no longer keeps the outline of every glyph it ever drew
  (`opentype.getGlyphPath` reads it from the font each time, about a
  microsecond on a laptop), and the layout no longer keeps a path per glyph
  and size with its flattened shapes.
- The built-in face itself is read where it lies: an indexed font in the
  program's read-only data, its tables searched in place and a glyph's
  outline inflated from its block only on a glyph-cache miss
  (`docs/esp32-memory.md` "The built-in face is read where it lies").

`set debug 1` shows it on the render line: `glyphs 312/4 9K` is hits,
misses and what it holds, and the `glyph` fill kind is its blits.

It cost +8.8 KB of flash on the ESP32-S3 image (2026-11-19, against main
built the same way): the mask's making and the fill 2.9 KB, SVG `<text>` as
glyphs 1.3 KB, `fillText`'s glyph runs 0.75 KB, the LRU and its lookups
1.3 KB, glyph paths and their boxes 0.7 KB, the probe 0.3 KB, less the
layout's own glyph table.

## Motion

*2026-12-19, greenfield step 4.6.* Motion is declared with Tailwind's classes
and run by the runtime: no `get()` and no JavaScript a frame.

- **Transforms**: `translate-*`, `scale-*` and `rotate-*` move a box and what
  is in it about its center, or the point `origin-*` names (`origin-top`,
  `origin-bottom-right`, ... Tailwind's nine), in one `<g transform>` around
  what it draws, so what is in it keeps the nodes it emitted. A box's pointer
  region is where the transform puts its bounds. A value of its own is a
  class with brackets (`translate-x-[13px]`, `rotate-[17deg]`, `scale-[1.7]`):
  classes are the one way to style (no `style` object), and the transform of
  a box that moves under a drag is its component's to set (docs "Signals").
- **Transitions**: a box whose classes say `transition` (colours, opacity
  and transform; or `transition-colors`, `-opacity`, `-transform`, `-all`)
  eases from what it showed to its new value when its classes change: a
  tap, a state, a `hover:`. `duration-*` (150 ms by itself), `delay-*` and
  `ease-*` are CSS's, `ease-*` its cubic curves. Colours are the box's
  background and border.
- **Animations**: `animate-spin`, `animate-ping`, `animate-pulse` and
  `animate-bounce`, Tailwind's keyframes and timings, on the runtime's clock
  from when the box first came.
- **Frames**: a render that drew motion under way asks for the next frame a
  thirtieth of a second away (`MotionFrameSeconds`), and that render lays the
  last tree out again with the clock moved, as the pointer's render does: no
  `get()`, the damage the moved box's bounds. The app's own interval still
  runs `get()` when it comes round. A Pi paces it by the next sleep; an
  ESP32 and the browser preview by the scene's interval, which a UI in
  motion reports as a frame's (`embedded_runtime.sceneRefreshSeconds`), so an
  LCD's animation mode carries it.
- **A panel that is not fast** (`app.frame.fast` false: e-paper) draws the end
  of a transition at once and no animation: a still frame where nothing
  waits for a frame that will not come.
- Not yet: transitions of text colour and of a box's size, of `origin-*`,
  and `@keyframes` of an app's own. A moved box is drawn again where it
  is, its shapes from their kept coverage (pixie's coverage cache, at a
  quarter pixel once they move: as fast as whole pixels on a SenseCAP
  Indicator and smoother, exact placement 10 ms a frame slower), not
  blitted from a layer.

## Not supported (yet)

Rounded clipping (a picture in a `rounded-full` box keeping its corners;
`overflow-hidden` clips to a rectangle), shadows, `z-*` (the
order is the tree's, absolute children last), group opacity (an element's opacity multiplies into each of
its paints instead of compositing the group once), letter spacing, inline
boxes with their own background or padding inside a line of text, `min-content`
/ `max-content` sizes as classes (`w-min`, `w-max`), handlers on inline text (a `<span onClick>` in a block's line; one in a
flex row is an element and works), `<input type="checkbox">` as an element,
and a field without a `value` (kept by the runtime, as a browser keeps one):
`docs/ui-todo.md` has what is planned.
