## The pointer over JSX UIs (docs/jsx-ui.md "Events"): where the last render
## of each one put the elements the pointer can do something to, and what a
## tap, a press or a move over them does.
##
## **The rules are C** (fos_ui_events.c, one file every host compiles;
## docs/greenfield.md step 5.5): what a press captures, what a drag scrolls,
## where a tap puts the keyboard, what a key of it types, where Tab goes, when
## a timer is due. They run over plain values: a UI's regions, its `UiInput`
## and the state below, which is `fos_ui_target_t` field for field. This
## module is their Nim side: which UIs there are, an event's JSON read once
## into numbers, a field's text, a JSON payload made for a handler, and the
## handler itself, each asked for through fos_ui_host.h. A new rule is a case
## in the C file; nothing here decides what an event does.
##
## One target per app node that draws a UI. The interpreter hands it the
## pointer events of its scene (runEventInner, every host) and renders again
## when one changed something: a handler ran, or the elements the pointer is
## over or pressing are not the ones the last render drew. The next layout
## reads those (`input`) for its hover:, active: and group-hover: classes.
##
## A press is captured, as a browser captures a touch: the innermost element
## with an onPointerDown or onPointerMove under it gets that pointer's moves
## and its release until it lifts, wherever they land (`captures`), with
## localX / localY still from its corner, so a slider follows a finger that
## slides off its end. A move with no press goes to the element under it.
## Every call also says how big the element is (`width`, `height`), so a
## slider works out how far along it a finger is at any frame size.
##
## Time passes for the keyboard on the screen too (`uiTimerDue`, asked by the
## dispatcher's tick, which sends the scene `uiTimer`): a key just typed
## stays lit for a moment once a render has shown it, and backspace held
## erases again and again until the finger lifts.

import std/[json, macros, monotimes, strutils]
from frameos/events_gen import evUiAction
import frameos/ui/layout
import frameos/ui/keyboard
import frameos/ui/glide
import frameos/cursor_shape

const uiDir = currentSourcePath().rsplit({'/', '\\'}, 1)[0]
{.passC: "-I" & uiDir.}
{.passC: "-I" & uiDir & "/../input".} # fos_input_gen.h: how far a finger moves before it is no tap
{.emit: "/*INCLUDESECTION*/\n#include \"fos_ui_events.h\"\n".} # for `sameInC`
{.compile: "fos_ui_events.c".} # the firmware's CMake has it of its own (components/frameos_nim)
# `nim c -r` looks for changes in Nim files alone: after one in the C, compile
# with -f.

type
  UiHit* = array[4, float32]
    ## Where in an element the pointer is, from its corner, and the
    ## element's size: localX, localY, width, height. One array for the
    ## four, not four arguments: on the ESP32 each argument past the sixth
    ## goes on the stack at every call.
  UiHandlerCall* = proc(handler: int, name: string, event: JsonNode, hit: UiHit) {.closure, raises: [].}
    ## Runs handler number `handler` of the UI's last render, in its app,
    ## with the event, where in the element it landed and the element's size.

  UiTargetObj = object
    # As far as `captures`, fos_ui_target_t (fos_ui_events.h) field for field:
    # the C reads and writes these, and `sameInC` below holds the two alike.
    regions*: seq[UiRegion]     ## the last render's, in paint order
    call*: UiHandlerCall
    input*: UiInput             ## what the pointer and the keyboard are doing, for the next one
    offsetX*, offsetY*: float32 ## the UI's corner in the scene's canvas
    scale*: float32             ## canvas pixels per layout pixel (render_scale.nim); 0 = 1
    inputOnly*: bool            ## the pointer changed what it is over or
                                ## pressing, and no handler ran: the next
                                ## render needs no new tree (app_runtime.get)
    declined*: bool             ## the pointer handler just run returned false: no render for it
                                ## (a scroll handler's: no get() for it)
    # A press on a box that scrolls: the pointer, the box and where the press
    # was last seen; `dragging` once it moved far enough to be a scroll
    # rather than a tap.
    dragging, dragged: bool
    dragPointer, dragKey: int
    dragX, dragY: float32
    # The finger dragging a box, timed. A box let go while it moved, on a
    # fast panel (fos_ui_glide.h): its key + 1 (0: none), the way it goes, how
    # long each way takes, timed from `coastAt` (ms on the host's monotonic
    # clock: on a 32-bit board it wraps after 24 days).
    finger: Finger
    coasting: int
    coastFrom, coastTo, coastFor: Axes
    coastAt: int
    holdPointer: int            ## the pointer whose hold opened a key's accents, -1 for none
    # A key held that types again (backspace): its pointer (-1 for none), the
    # key, how many times it has typed and when it next does.
    repeatPointer, repeatCode, repeats: int
    repeatDue: MonoTime
    # The key just typed (`input.flash`): when it goes out, once a render
    # has shown it (`flashSeen`). And a tap quicker than a render on a fast
    # panel (its press and its lift handled before a render drew the press):
    # its `active:` look stays with its answer for a moment once a render
    # shows it (`pressSeen`), as a key's light does.
    flashDue, pressDue: MonoTime
    flashSeen, pressLinger, pressSeen: bool
    # A finger that went down on the space bar (-1 for none): where, in the
    # UI's pixels, how far apart its steps are, the steps it has made the
    # caret take, and whether it moved enough to be a drag. A drag's tap
    # (the one its release makes) types no space (`swallowTap`).
    spaceDragging: bool
    spacePointer: int
    spaceX, spaceY, spaceStep, spaceRow: float32
    spaceCols, spaceRows: int
    swallowTap: int
    # The character key a finger went down on (-1: none), where, how wide and
    # when. Its tap lifting on another character well to the side, quickly,
    # is two thumbs a touch controller took for one finger, the second
    # landing before the first lifted: the FT6336U glides its one point from
    # the first to the second, and the first key was lost (SenseCAP
    # Indicator, 2026-11-14). Both are typed.
    glidePointer, glideCode: int
    glideX, glideY, glideW: float32
    glideAt: MonoTime
    # A press that selects text in the focused field as it drags (-1: none):
    # a mouse's on a field. Where it went down, from the field's corner,
    # is the selection's other end, unless shift kept the one before; a
    # handle: from where the finger holds it to the end it drags.
    selectPointer: int
    selectX, selectY, selectDX, selectDY: float32
    selectKept: bool
    # (pointerId, region key) of each press held: `held` of them, the oldest
    # let go past the twelfth.
    held: uint8
    captures: array[12, (int, int)]
    # Nim's alone from here on.
    sceneId*: string
    nodeId*: int
    owner*: pointer             ## the app that last drew here. Two instances of a scene share this target:
                                ## a layout worn by the scene and by the switcher opened over it
    when defined(frameosWasm):
      texts*: seq[TextSeen]     ## the last layout's texts, while layout.textsSeenOn (tools/ux-bench)
      sceneX*, sceneY*: float32 ## where its scene's canvas is on the frame's: a scene a layout wraps
                                ## (FrameScene.canvasX), for the reports in the frame's pixels
    memo*: UiMemo               ## the last layout's type, for the next one
    partial*, full*: bool       ## since the last render: a handler set signals (and only that) / did not
    otherAsked*: bool           ## since the last whole get(): something other than a box's onScroll asked
                                ## for one (another handler, a state change): its scroll layers go first
    motion*: bool               ## the last render drew motion under way (docs/jsx-ui.md "Motion"): the
                                ## next one is its next frame, the last tree laid out again (app_runtime.get)
    autoFocused: int            ## the field that said `autoFocus` in the last layout, its key + 1 (0: none)
    heard: seq[(int, float32, float32)] ## where each box with an onScroll was when it last heard

  UiTarget* = ref UiTargetObj

  Ui = ptr UiTargetObj
    ## A target as the C has it, and as it hands it back (fos_ui_host.h).

  Heard = object
    ## fos_ui_event_t: an event as the rules read it.
    kind: uint8
    placed, touch, primary, shift, ctrl, alt, meta, keysOnly, capturing, handled: bool
    x, y, deltaX, deltaY: float64
    pointer, atMs: int
    now: int64
    key, code: cstring
    name, payload: pointer ## the event as a handler is handed it: its name (a string's address) and its JSON

const
  MaxTargets = when defined(frameosEmbedded): 16 else: 64
    ## The UIs kept live at once, the oldest let go past it: one let go loses
    ## its press, hover, field and scroll. More off an ESP32, where a desktop
    ## may have any number of windows, each one a UI or more
    ## (docs/scene-layouts.md "Windows"); an ESP32 runs two to four
    ## (app_runtime.windowLimit).
  # fos_ui_events.h's numbers for an event and a key (`inC` holds them to it).
  evPinch = ord(uePinch)
  evWheel = 9
  evKeyDown = 10
  evTextInput = 11
  evTimer = 12
  evButton = 13
  keyEnter = 8
  keyEscape = 9
  keyTab = 10
  keyNone = 11

macro sameInC(T: typed, inC: static string, upTo: static string = ""): untyped =
  ## C's own word that `T` is the struct `inC`, every field where it is there
  ## (`offsetX` is `offset_x`, `input` is `in`); with `upTo`, as far as that
  ## field, and the struct no longer than that.
  result = newStmtList()
  var claims = @[(if upTo.len == 0: ("sizeof(", ") == sizeof(" & inC & ")")
    else: ("sizeof(" & inC & ") <= offsetof(", ", sceneId)"))]
  block fields:
    for field in T.getImpl[2][2]:
      for i in 0 ..< field.len - 2:
        let name = field[i].basename.strVal
        var snake = ""
        for at, ch in name:
          if ch in {'A' .. 'Z'} and at > 0 and name[at - 1] notin {'A' .. 'Z'}: snake.add '_'
          snake.add ch.toLowerAscii
        if snake == "input": snake = "in"
        claims.add(("offsetof(", ", " & name & ") == offsetof(" & inC & ", " & snake & ")"))
        if name == upTo:
          break fields
  for (left, right) in claims:
    result.add nnkPragma.newTree(nnkExprColonExpr.newTree(ident"emit", nnkBracket.newTree(
      newLit("_Static_assert(" & left), T,
      newLit(right & ", \"ui/events.nim and ui/fos_ui_events.h say different things\");"))))

macro inC(claim: static string): untyped =
  nnkPragma.newTree(nnkExprColonExpr.newTree(ident"emit",
    newLit("_Static_assert(" & claim & ", \"ui/events.nim and ui/fos_ui_events.h say different things\");")))

sameInC(UiRegion, "fos_ui_region_t")
sameInC(UiInput, "fos_ui_input_t")
sameInC(UiTargetObj, "fos_ui_target_t", "captures")
sameInC(Heard, "fos_ui_event_t")
inC("FOS_UE_COUNT == " & $(ord(high(UiEvent)) + 1) & " && FOS_UE_SCROLL == " & $ord(ueScroll) &
  " && FOS_UE_PINCH == " & $ord(uePinch) & " && FOS_UE_POINTER_MOVE == " & $ord(uePointerMove))
inC("FOS_UI_KEY_BASE == " & $KeyBase & " && FOS_UI_ACCENT_BASE == " & $AccentBase & " && FOS_UI_SELECT_BASE == " &
  $SelectBase & " && FOS_UI_OPTION_BASE == " & $OptionBase & " && FOS_UI_LINK_OPEN == " & $LinkOpen &
  " && FOS_UI_LINK_CLOSE == " & $LinkClose)
inC("FOS_UI_WHEEL == " & $evWheel & " && FOS_UI_KEY_DOWN == " & $evKeyDown & " && FOS_UI_TEXT_INPUT == " & $evTextInput & " && FOS_UI_TIMER == " &
  $evTimer & " && FOS_UI_BUTTON == " & $evButton & " && FOS_UI_KEY_ENTER == " & $keyEnter &
  " && FOS_UI_KEY_ESCAPE == " & $keyEscape & " && FOS_UI_KEY_TAB == " & $keyTab &
  " && FOS_UI_KEY_NONE == " & $keyNone)
inC("sizeof(((fos_ui_target_t *)0)->captures) / sizeof(((fos_ui_target_t *)0)->captures[0]) == FOS_UI_CAPTURES")
static:
  # What the C writes as numbers (ui/keyboard.nim's keys, pages and menu; a
  # region's kinds of field are numbers on both sides).
  doAssert [ord(kShift), ord(kBackspace), ord(kEnter), ord(kLetters), ord(kSymbols), ord(kMore),
    ord(kCapsLock), ord(kTab)] == [1, 2, 3, 4, 5, 6, 7, 8]
  doAssert [ord(kpLetters), ord(kpSymbols), ord(kpMore), ord(kpNumbers)] == [0, 1, 2, 3]
  doAssert [EditCut, EditCopy, EditPaste, EditSelectAll] == [2, 3, 4, 5]
  doAssert sizeof(MonoTime) == 8 and sizeof(KeyboardPage) == 1

{.push header: "fos_ui_events.h", importc.}
proc fos_ui_event_of(name: cstring): cint
proc fos_ui_key_of(name: cstring): cint
proc fos_ui_key_name(key: cint): cstring
proc fos_ui_before(t: pointer, e: pointer, mine: bool): bool
proc fos_ui_event(t: pointer, e: pointer): bool
proc fos_ui_timer_pending(t: pointer): bool
proc fos_ui_timer_due(t: pointer, mine: bool, now: int64): bool
proc fos_ui_time_passed(t: pointer, now: int64): bool
proc fos_ui_listens(t: pointer, event: cint): bool
proc fos_ui_over_scene(t: pointer, event: cint, x, y: float32, finger: int): bool
proc fos_ui_takes(r: pointer): bool
proc fos_ui_takes_press_at(t: pointer, x, y: float32): bool
proc fos_ui_keyboard_at(t: pointer, x, y: float32): bool
proc fos_ui_keyboard_field(t: pointer, field: pointer): bool
proc fos_ui_region_of(t: pointer, key: int): int
proc fos_ui_capture_of(t: pointer, finger: int): int
proc fos_ui_stop(r: pointer, list: bool): bool
proc fos_ui_under(r: pointer, lx, ly: float32, active: bool): bool
proc fos_ui_scene_at(t: pointer, x, y: float64, hit: pointer): int
proc fos_ui_cursor_at(t: pointer, x, y: float32, finger: int, local: pointer, held: pointer): int
proc fos_ui_back_closes(t: pointer): bool
proc fos_ui_close_for_back(t: pointer): bool
proc fos_ui_focus(t: pointer, key: int): bool
proc fos_ui_keys(list: pointer, n: int, key: cint, back, typed, dry: bool): bool
proc fos_ui_act(t: pointer, i: int, what: cint, text, submit: bool, by: float32, e: pointer): bool
proc fos_ui_button_key(role, action: cstring, back: pointer, times: pointer): cint
{.pop.}

var
  typedKeys {.importc: "fos_ui_typed_keys", header: "fos_ui_events.h".}: bool
    ## A key was typed on a keyboard: fields need no keyboard on the screen.
  wheelScrolled* {.importc: "fos_ui_wheel_scrolled", header: "fos_ui_events.h".}: bool
    ## A wheel scrolled a box (set, never cleared, here): a layout that handed
    ## the wheel to the scene under it scrolls its own box under the pointer
    ## only when the scene's did not move (interpreter.runEventInner).

var quickTapLingers* {.exportc: "fos_ui_quick_tap_lingers".} = defined(frameosEmbedded)
  ## Whether a quick tap's press lingers: on an ESP32, where a tap's two ends
  ## are often handled in one go behind a render. A test turns it on; a Pi and
  ## the browser draw every frame they are asked for.

# Flash on an ESP32: no checks the code above them already makes, and
# nothing raises (see ui/layout.nim).
{.push boundChecks: off, overflowChecks: off, rangeChecks: off, raises: [].}

var
  targets {.threadvar.}: seq[UiTarget]
  uiOpenLink* {.threadvar.}: proc(url: string): bool {.nimcall, raises: [].}
    ## A host that can open a link itself (the browser's preview, which opens
    ## a tab: wasm_main.nim): true when it did. Nil, or false, and the link's
    ## QR code goes up over the UI instead (docs/jsx-ui.md "Links").

when defined(testing):
  var uiClockForTests*: int64
    ## Tests: what the clock says (a MonoTime's ticks) while it is not 0.

  proc forgetTypedKeys*() =
    ## Tests: as if no key had been typed on a keyboard yet.
    typedKeys = false

proc clock(): int64 =
  when defined(testing):
    if uiClockForTests != 0:
      return uiClockForTests
  getMonoTime().ticks

template c(target: UiTarget): pointer = cast[pointer](target)

# An event's fields, each read in one call (flash: `payload{"x"}.getFloat()`
# written out is an array of one key made on the stack and two calls).
proc num(payload: JsonNode, key: string, default = 0.0): float {.noinline.} = payload{key}.getFloat(default)
proc flag(payload: JsonNode, key: string): bool {.noinline.} = payload{key}.getBool()
proc word(payload: JsonNode, key: string): cstring {.noinline.} =
  ## A text of the event where it lies, no copy made: "" for none. The rules
  ## read it while the event is handled, and keep none.
  let node = payload{key}
  if not node.isNil and node.kind == JString: node.str.cstring else: ""

proc next(sceneId: string, at: var int): Ui {.noinline.} =
  ## The scene's next UI from `at` on, which moves past it; nil when it has
  ## no more.
  while at < targets.len:
    let target = cast[Ui](targets[at])
    inc at
    if target.sceneId == sceneId:
      return target

template eachUi(sceneId: string, t, body: untyped) =
  ## `body` for every UI of the scene, `t` each one as the C has it.
  var at = 0
  while true:
    let t = next(sceneId, at)
    if t.isNil:
      break
    body

proc pressingScroller*(t: UiTarget): bool =
  ## A finger on a box that scrolls, not yet moving it (a tap, or a drag about
  ## to begin).
  not t.isNil and t.dragKey >= 0 and not t.dragging

proc inMotion*(t: UiTarget): bool =
  ## A finger scrolling one of its boxes, or a box gliding after one let go.
  not t.isNil and (t.dragging or t.coasting != 0)

proc uiTarget*(sceneId: string, nodeId: int, create = true): UiTarget =
  ## The target of an app node's UI; nil when it has none and `create` is off.
  for target in targets:
    if target.sceneId == sceneId and target.nodeId == nodeId:
      return target
  if create:
    if targets.len >= MaxTargets:
      targets.delete(0)
    result = UiTarget(sceneId: sceneId, nodeId: nodeId, memo: UiMemo(), dragKey: -1, holdPointer: -1,
      repeatPointer: -1, spacePointer: -1, swallowTap: -1, glidePointer: -1, selectPointer: -1)
    result.input.accentLit = -1
    targets.add result

proc forgetUiTarget*(sceneId: string, nodeId: int, owner: pointer = nil, keepLayout = false) =
  ## The app node's scene is torn down: its regions, what the pointer was
  ## doing over them and its way into the app go with it. A target kept
  ## called the app the scene had before, which was gone. With `owner`, only
  ## if that app is the one that last drew here: another instance of the scene
  ## may have, and its taps are not this one's to take away. With
  ## `keepLayout` (a system app, whose scene id is the same at every opening:
  ## docs/system-apps.md) the text the last layout set in type stays for the
  ## next opening, so it is not set again; nothing else does, the tree it laid
  ## out included (`forNextOpening`).
  for i in countdown(targets.high, 0):
    if targets[i].sceneId == sceneId and targets[i].nodeId == nodeId and
        (owner.isNil or targets[i].owner.isNil or targets[i].owner == owner):
      let memo = targets[i].memo
      targets.delete(i)
      if keepLayout:
        memo.forNextOpening()
        uiTarget(sceneId, nodeId).memo = memo

when not defined(frameosEmbedded):
  const
    MaxKeptText = 8192
    MaxKeptScrolls = 64

  proc lastingUiInput*(): JsonNode =
    ## What every UI on the glass keeps between pictures — the field with the
    ## keyboard, its caret and text, the keyboard's page and shift, the open
    ## <select>, how far each box is scrolled, the keys' ring — for a host
    ## that draws each picture in a fresh process: the wasm runtime a control
    ## plane renders a frame with (docs/server-rendering.md, "Kept between
    ## pulls"), which hands it back with the next pull
    ## (`restoreLastingUiInput`). What the pointer is doing this moment
    ## (hover, press, a key's light, its accents, a caret yet to be placed)
    ## is not kept: the pull that carried it is over. A UI this process did
    ## not draw (no regions) is not on the glass any more and is left out.
    ## `{}` when nothing is kept. Not in the firmware: a device keeps its UIs
    ## in its own memory.
    var kept = newJArray()
    for target in targets:
      if target.regions.len == 0:
        continue
      let i = target.input
      var scrolls = newJArray()
      for (key, x, y) in i.scrolls:
        # A box coasting is kept where it comes to rest: no timer runs on
        # in a process that drew one picture.
        let (x, y) = if target.coasting == key + 1: (target.coastTo[0], target.coastTo[1]) else: (x, y)
        if (x != 0 or y != 0) and scrolls.len < MaxKeptScrolls:
          scrolls.add %*[newJInt(key), newJFloat(x.float), newJFloat(y.float)]
      if i.focus <= 0 and i.open <= 0 and i.link.len == 0 and i.ring <= 0 and scrolls.len == 0:
        continue
      var entry = newJObject()
      entry["sceneId"] = newJString(target.sceneId)
      entry["nodeId"] = newJInt(target.nodeId)
      if i.focus > 0:
        entry["focus"] = newJInt(i.focus)
        entry["caret"] = newJInt(i.caret)
        if i.sel > 0:
          entry["sel"] = newJInt(i.sel)
        entry["text"] = newJString(i.text)
        entry["keyboard"] = newJBool(i.keyboard)
        entry["page"] = newJInt(ord(i.page))
        entry["shift"] = newJInt(i.shift)
      if i.open > 0:
        entry["open"] = newJInt(i.open)
      if i.link.len > 0:
        entry["link"] = newJString(i.link)
      if i.ring > 0:
        entry["ring"] = newJInt(i.ring)
      if scrolls.len > 0:
        entry["scrolls"] = scrolls
      kept.add entry
    result = newJObject()
    if kept.len > 0:
      result["targets"] = kept

  proc restoreLastingUiInput*(state: JsonNode): int =
    ## What `lastingUiInput` kept, put back on the UIs it names before
    ## anything lays them out, as if this process had drawn the pictures
    ## before it. How many UIs it put back; anything malformed is skipped.
    if state.isNil or state.kind != JObject:
      return 0
    let entries = state{"targets"}
    if entries.isNil or entries.kind != JArray:
      return 0
    for entry in entries:
      if result >= MaxTargets:
        break
      if entry.kind != JObject:
        continue
      let
        sceneId = entry{"sceneId"}.getStr()
        nodeId = entry{"nodeId"}
      if sceneId.len == 0 or nodeId.isNil or nodeId.kind != JInt:
        continue
      let target = uiTarget(sceneId, nodeId.getInt())
      template i: untyped = target.input
      i.focus = max(entry{"focus"}.getInt(), 0)
      if i.focus > 0:
        i.text = entry{"text"}.getStr()
        if i.text.len > MaxKeptText:
          i.text.setLen(MaxKeptText)
        i.caret = clamp(entry{"caret"}.getInt(i.text.len), 0, i.text.len)
        i.sel = clamp(entry{"sel"}.getInt(), 0, i.text.len + 1)
        i.keyboard = entry{"keyboard"}.getBool()
        i.page = KeyboardPage(clamp(entry{"page"}.getInt(), ord(low(KeyboardPage)), ord(high(KeyboardPage))))
        i.shift = clamp(entry{"shift"}.getInt(), 0, 2)
      else:
        i.text = ""
        i.caret = 0
        i.sel = 0
        i.keyboard = false
      i.open = max(entry{"open"}.getInt(), 0)
      i.ring = max(entry{"ring"}.getInt(), 0)
      let link = entry{"link"}.getStr()
      if link.isLink:
        i.link = link
      i.scrolls.setLen(0)
      let scrolls = entry{"scrolls"}
      if not scrolls.isNil and scrolls.kind == JArray:
        for scroll in scrolls:
          if i.scrolls.len >= MaxKeptScrolls:
            break
          if scroll.kind == JArray and scroll.len == 3 and scroll[0].kind == JInt:
            i.scrolls.add (scroll[0].getInt(), scroll[1].getFloat().float32, scroll[2].getFloat().float32)
      inc result

proc uiSceneEvent*(sceneId: string) =
  ## Anything but the pointer happened to the scene (a state change, a
  ## button, a scheduled event): its UIs' next render runs get() again.
  eachUi(sceneId, t):
    t.inputOnly = false
    t.otherAsked = true

proc uiMoving*(sceneIds: openArray[string]): bool =
  ## Whether a finger is on a box that scrolls in these scenes, or one glides:
  ## what a frame shows next is the box moving, and work that can wait for it
  ## to stop waits (single_scene_host's covered scene). A scene no longer
  ## showing may keep a UI whose finger never lifted: it is not asked.
  for target in targets:
    if target.sceneId in sceneIds and (target.inMotion or target.pressingScroller):
      return true

proc uiTimersPending*(): bool =
  ## Whether a UI is timing something (a key's light, a key held): a host
  ## that ticks only while input is held keeps ticking.
  for target in targets:
    if fos_ui_timer_pending(target.c):
      return true

proc uiGlideDue*(): bool =
  ## Whether a box let go is ready for its next picture (a layout drew the
  ## last): a host ticks at once then, not at the end of its slice, so the
  ## glide goes on at the pace the renders allow, as the drag before it did.
  ## A tick's wait on top of each render showed as a stutter.
  for target in targets:
    if target.coasting > 0 and target.input.glideDrawn:
      return true

proc uiTimerDue*(sceneId: string, now: MonoTime): bool =
  ## Whether a UI of the scene showing has a timer due: the dispatcher's tick
  ## asks, and sends the scene `uiTimer`. A key's light starts its time when
  ## a render has shown it. A held key of a scene no longer showing lets go:
  ## its release went to another scene; a box gliding there stops where it is.
  for target in targets:
    if fos_ui_timer_due(target.c, target.sceneId == sceneId, now.ticks):
      result = true

proc uiListens*(sceneId, event: string): bool =
  ## Whether a UI in the scene wants `event`: the dispatcher builds a pointer
  ## event only for a scene that listens (event_loop.nim). A field with the
  ## keyboard wants keys, and a tap anywhere (one elsewhere puts it away);
  ## a key's accents want the finger that holds it, wherever it slides.
  let kind = fos_ui_event_of(event)
  eachUi(sceneId, t):
    if fos_ui_listens(t, kind):
      return true

proc keyboardShown*(sceneId: string): bool =
  ## Whether a UI of the scene has the keyboard on the screen up.
  eachUi(sceneId, t):
    if t.input.keyboard and t.input.focus > 0:
      return true

proc keyboardState*(sceneId: string, scale: var float32, accents: var int, field: var array[4, float32]): bool =
  ## The scene's UI with the keyboard on the screen up, for the frame's keyboard
  ## (ui/layout.nim KeyboardDock): its canvas pixels to each of its own, the
  ## key whose accents show (0: none) and where its focused field is in the
  ## scene's canvas (x, y, w, h). False when none has it up.
  eachUi(sceneId, t):
    if fos_ui_keyboard_field(t, addr field):
      scale = if t.scale > 0: t.scale else: 1'f32
      accents = t.input.accents
      return true

proc keyboardAt*(sceneId: string, x, y: float32): bool =
  ## Whether the scene's keyboard on the screen is under (x, y), in its
  ## canvas's pixels, as the last render drew it. The dispatcher asks of a
  ## press (input_state.nim): the keyboard's outer keys reach the screen's
  ## edges, and a finger there is a key, never an edge swipe.
  eachUi(sceneId, t):
    if fos_ui_keyboard_at(t, x, y):
      return true

proc focusNew*(t: UiTarget, regions: var seq[UiRegion]): bool =
  ## After a layout that left `regions`: a field that says `autoFocus` and did
  ## not in the layout before takes the keyboard, once. True when it did: the
  ## UI is to be laid out again, with it.
  if autoFocused == t.autoFocused:
    return false
  t.autoFocused = autoFocused
  if autoFocused > 0 and t.input.focus != autoFocused:
    let asked = t.inputOnly
    swap(t.regions, regions)
    result = fos_ui_focus(t.c, autoFocused - 1)
    swap(t.regions, regions)
    t.inputOnly = asked # no pointer asked: the next render is what it was

proc dismissKeyboard*(sceneId: string, nodeId: int): bool =
  ## The frame's `back` for one UI (a built-in scene's form): what `uiBack`
  ## puts away there.
  let target = uiTarget(sceneId, nodeId, create = false)
  not target.isNil and fos_ui_close_for_back(target.c)

proc uiBack*(sceneIds: openArray[string], dry = false): bool =
  ## The frame's `back` for the UIs of `sceneIds` (the scene showing and the
  ## layout it wears), before anything else hears it (interpreter.runEvent):
  ## while one has a field with the keyboard, a <select>'s list or a link's
  ## code up, that goes away (a link's QR code first, then a selection made by
  ## touch or a key's accents, the field keeping the keyboard) and the `back`
  ## goes no further. True when it did (with `dry`, would).
  for id in sceneIds:
    eachUi(id, t):
      if fos_ui_back_closes(t):
        return dry or fos_ui_close_for_back(t)

# ------------------------------------------------------------------ fields
#
# What the rules ask of a field's text, of a JSON payload or of a handler
# (fos_ui_host.h): the `fos_ui_host_*` procs below, and what they are made of.

proc changeOf(value: string): JsonNode =
  ## What a field's or a <select>'s onChange hears.
  result = newJObject()
  result["value"] = newJString(value)

proc fieldCall(t: Ui, kind: UiEvent, name: string, payload: JsonNode) =
  ## The focused field's onChange or onKeyDown, if it has one.
  let i = fos_ui_region_of(t, t.input.focus - 1)
  if i >= 0 and t.regions[i].handlers[kind] > 0 and not t.call.isNil:
    t.call(t.regions[i].handlers[kind] - 1, name, payload, [0'f32, 0, t.regions[i].w, t.regions[i].h])
    t.inputOnly = false # whatever the handler changed, get() shows it

proc keyDown(t: Ui, key: string) =
  let payload = newJObject()
  payload["key"] = newJString(key)
  t.fieldCall(ueKeyDown, "keyDown", payload)

proc changed(t: Ui) =
  ## The field's text changed: its onChange hears it as `value` (a JS app as
  ## React's `target.value` too), and the next render shows what the app
  ## made of it.
  template i: untyped = t.input
  i.place = false
  i.goal = false
  i.lineStep = 0
  i.reveal = true
  i.handles = false # typed over: the selection's handles and menu go
  i.menu = false
  t.fieldCall(ueChange, "change", changeOf(i.text))
  t.inputOnly = false

proc cut(text: var string, a, z: int) =
  ## Bytes a ..< z taken out, in place (strutils' `delete` brings a `$` of
  ## its slice for the error it raises: half a KiB on an ESP32).
  let n = z - a
  for k in a ..< text.len - n:
    text[k] = text[k + n]
  text.setLen(text.len - n)

proc dropSelected(t: Ui): bool =
  ## The selected text taken out, the caret where it was. False for none.
  template i: untyped = t.input
  let (a, z) = i.selected
  i.sel = 0
  i.anchor = false
  if z > a:
    i.text.cut(a, z)
    i.caret = a
    result = true

proc insert(t: Ui, text: string) =
  ## Typed (or pasted) at the caret, over what is selected.
  template i: untyped = t.input
  discard t.dropSelected()
  i.caret = clamp(i.caret, 0, i.text.len)
  i.text.insert(text, i.caret)
  i.caret += text.len
  if i.shift == 1:
    i.shift = 0
  t.changed()

proc step(text: string, at: int, forward: bool): int =
  ## The next rune's start after (or before) byte `at`.
  result = at
  if forward:
    if result < text.len:
      inc result
      while result < text.len and (ord(text[result]) and 0xC0) == 0x80:
        inc result
  elif result > 0:
    dec result
    while result > 0 and (ord(text[result]) and 0xC0) == 0x80:
      dec result

proc erase(t: Ui, forward: bool) =
  ## Backspace (the rune before the caret) or Delete (the one after); with
  ## text selected, that text.
  template i: untyped = t.input
  if t.dropSelected():
    t.changed()
    return
  i.caret = clamp(i.caret, 0, i.text.len)
  let
    other = step(i.text, i.caret, forward)
    a = min(i.caret, other)
    b = max(i.caret, other)
  if b > a:
    i.text.cut(a, b)
    i.caret = a
    t.changed()

proc copySelected(t: Ui, cut: bool) =
  ## Copy (or Cut) the selected text to the frame's clipboard. Never a
  ## password's: a cut of one only takes the text out.
  let (a, z) = t.input.selected
  if z <= a:
    return
  if not t.input.secret:
    setUiClipboard(t.input.text[a ..< z])
  if cut and t.dropSelected():
    t.changed()

proc paste(t: Ui) =
  ## The clipboard typed at the caret, over what is selected. A field of
  ## one line takes the first line of it.
  var text = uiClipboard()
  let r = fos_ui_region_of(t, t.input.focus - 1)
  if r >= 0 and t.regions[r].field != 2:
    let nl = text.find('\n')
    if nl >= 0:
      text.setLen(nl)
  if text.len > 0:
    t.insert(text)

proc typeText(t: Ui, text: string) =
  ## A character of the keyboard on the screen: the field's onKeyDown hears
  ## it, and it is typed.
  t.keyDown(text)
  t.insert(text)

proc fos_ui_host_do(t: Ui, what: cint, arg: int, e: ptr Heard): bool {.exportc, cdecl.} =
  ## What only this side can do to a field's text and the like
  ## (fos_ui_host.h FOS_UI_DO_*, in its order).
  template i: untyped = t.input
  case what
  of 0: t.insert(cast[JsonNode](e.payload){"text"}.getStr())
  of 1: t.fieldCall(ueKeyDown, "keyDown", cast[JsonNode](e.payload))
  of 2: t.erase(arg != 0)
  of 3: t.insert("\n")
  of 4: t.typeText(typed(arg, i.shift))
  of 5:
    # Accent number `arg` of the held key, typed as a key is (a capital
    # under shift); the row goes away. Once: the release that picked it is
    # followed by no tap, but a tap on a row the next render has not yet
    # taken down finds nothing to pick.
    if i.accents != 0:
      let text = formText(i.accents, arg, i.shift, i.page)
      i.accents = 0
      t.inputOnly = true
      if text.len > 0:
        t.typeText(text)
  of 6: t.copySelected(arg != 0)
  of 7: t.paste()
  of 8:
    # Option `arg` of an open <select>'s list, which its onChange hears as
    # `value`, as a field's text. The list closes.
    var change = 0
    let value = t.memo.selectOption(i.open - 1, arg, change)
    i.open = 0
    t.inputOnly = true
    if change > 0:
      t.call(change - 1, "change", changeOf(value), [0'f32, 0, 0, 0])
      t.inputOnly = false # whatever the handler changed, get() shows it
  of 9:
    # A link: the host opens it if it can (a browser tab), else its QR code
    # goes up over the UI for a phone to open it (true: the rules put the
    # keyboard and any <select>'s list away for it).
    let url = t.memo.linkAt(arg)
    if url.isLink and (uiOpenLink.isNil or not uiOpenLink(url)):
      i.link = url
      result = true
  else: i.text = t.memo.fieldText(arg)

proc fos_ui_host_key(t: Ui, key: cstring) {.exportc, cdecl.} =
  ## The focused field's onKeyDown hears `key`.
  t.keyDown($key)

proc fos_ui_host_step(input: ptr UiInput, at: int, forward: bool): int {.exportc, cdecl.} =
  step(input.text, at, forward)

proc fos_ui_host_forms(code: int, page: cint): cint {.exportc, cdecl.} =
  ## How many forms a key of the keyboard on the screen has when held, 256
  ## more when the first is a symbol drawn in its corner.
  result = cint(formCount(code, KeyboardPage(page)))
  if hintOf(code, KeyboardPage(page)).len > 0:
    result += 256

proc fos_ui_host_scroll(input: ptr UiInput, key: int, at: ptr Axes) {.exportc, cdecl.} =
  let (x, y) = input[].scrolled(key)
  at[] = [x, y]

proc fos_ui_host_scroll_to(input: ptr UiInput, key: int, x, y: float32) {.exportc, cdecl.} =
  input[].scrollTo(key, x, y)

proc fos_ui_host_over(t: Ui, lx, ly: float32, active: bool) {.exportc, cdecl.} =
  ## The elements under the point: hover ones (and groups), or active ones.
  var keys: seq[int]
  for r in t.regions:
    if fos_ui_under(addr r, lx, ly, active):
      keys.add r.key
  if active: t.input.pressed = keys
  else: t.input.hovered = keys

proc fos_ui_host_scrolled(t: Ui, region: int, unheard: bool) {.exportc, cdecl.} =
  ## A finger, the wheel or the keys scrolled the box: its onScroll hears
  ## where to, as `scrollTop` and `scrollLeft` (a code editor's lines that
  ## show). With `unheard`, only when it is not where it last heard: a scroll
  ## the layout made (the caret brought into sight) is heard with the next
  ## event.
  template r: untyped = t.regions[region]
  let (x, y) = t.input.scrolled(r.key)
  var at = t.heard.len
  for i in 0 ..< t.heard.len:
    if t.heard[i][0] == r.key: at = i
  if at == t.heard.len:
    t.heard.add((r.key, x, y))
    if unheard: return # first seen: where the app put it
  elif unheard and t.heard[at][1] == x and t.heard[at][2] == y:
    return
  t.heard[at] = (r.key, x, y)
  let payload = newJObject()
  payload["scrollTop"] = newJFloat(y)
  payload["scrollLeft"] = newJFloat(x)
  t.declined = false
  t.call(r.handlers[ueScroll] - 1, "scroll", payload, [0'f32, 0, r.w, r.h])
  # Whatever the handler changed, get() shows it; one that returned false
  # changed nothing it reads, and the box scrolls on the tree laid out last.
  if not t.declined:
    t.inputOnly = false

proc fos_ui_host_call(t: Ui, e: ptr Heard, handler, region: int, hit: ptr UiHit) {.exportc, cdecl.} =
  ## A pointer handler: the event, a coalesced move's `points` (docs/events.md
  ## "Pointer") in the element's own pixels, as localX and localY are.
  var payload = cast[JsonNode](e.payload)
  let points = payload{"points"}
  if not points.isNil and points.kind == JArray and points.len > 0:
    let scale = if t.scale > 0: t.scale else: 1'f32
    template r: untyped = t.regions[region]
    payload = copy(payload)
    let local = newJArray()
    for i in 0 ..< points.len:
      let v = points[i].getFloat()
      local.add(%(if (i and 1) == 0: (v - t.offsetX) / scale - r.x else: (v - t.offsetY) / scale - r.y))
    payload["points"] = local
  t.call(handler, cast[ptr string](e.name)[], payload, hit[])

proc fos_ui_host_tap(t: Ui, handler, region: int, lx, ly: float32, key: cstring) {.exportc, cdecl.} =
  ## An element pressed: its tap handler, as a tap at lx, ly (the UI's
  ## pixels) would run it, `key` in its event when a key pressed it (the
  ## ring's Enter), else a touch (`uiAction`).
  template r: untyped = t.regions[region]
  let
    scale = if t.scale > 0: t.scale else: 1'f32
    event = newJObject()
  event["x"] = newJFloat(t.offsetX + lx * scale)
  event["y"] = newJFloat(t.offsetY + ly * scale)
  event["pointerId"] = newJInt(0)
  if key.len > 0:
    event["key"] = newJString($key)
  else:
    event["pointerType"] = newJString("touch")
  t.call(handler, "tap", event, [lx - r.x, ly - r.y, r.w, r.h])

# ------------------------------------------------------------------ keys
#
# Tab, Enter and Escape, from a keyboard or the frame's buttons (docs/jsx-ui.md
# "Keys"): the walk is fos_ui_events.c's (`fos_ui_keys`). The UIs of a scene
# and of the layout it wears are one walk, so there is one ring on the frame,
# never one in each.

proc keys(sceneIds: openArray[string], key: cint, back, typed, dry: bool): bool =
  var list: seq[UiTarget]
  for id in sceneIds:
    for target in targets:
      if target.sceneId == id and target.regions.len > 0:
        list.add target
  fos_ui_keys(if list.len > 0: addr list[0] else: nil, list.len, key, back, typed, dry)

proc uiKeys*(sceneIds: openArray[string], key: string, back = false, typed = false, dry = false): bool =
  ## Tab (back: Shift+Tab), Enter or Escape for the UIs of `sceneIds` as one:
  ## the scene showing and the layout it wears. True when it did something,
  ## and a new picture is due; with `dry`, whether it would, nothing done.
  ## `typed`: on a keyboard, whose Tab gives a field the keys at once.
  keys(sceneIds, fos_ui_key_of(key), back, typed, dry)

proc keyOf(event: string, payload: JsonNode, back: var bool, times: var cint): cint =
  ## `uiKeyOf`, the key by its number.
  result = keyNone
  let kind = fos_ui_event_of(event).int
  if kind == evButton:
    result = fos_ui_button_key(payload.word("role"), payload.word("action"), addr back, addr times)
  elif kind == evKeyDown:
    result = fos_ui_key_of(payload.word("key"))
    if result.int in [keyTab, keyEnter, keyEscape] and not payload.flag("ctrl") and
        not payload.flag("alt") and not payload.flag("meta"):
      back = payload.flag("shift")
      times = 1

proc uiKeyOf*(event: string, payload: JsonNode): tuple[key: string, back: bool, times: int] =
  ## The key an event is to a UI, and how many times; none (0) for any other.
  ## A frame's button goes by its role and its action (`fos_ui_button_key`:
  ## a press is one, a double press two and a triple press three, and a long
  ## press is the frame's event map's, never a key). A keyboard's Tab,
  ## Shift+Tab, Enter and Escape, once; with Ctrl, Alt or Cmd held, the
  ## scene's own.
  if payload.isNil or payload.kind != JObject:
    return
  var times: cint
  let key = keyOf(event, payload, result.back, times)
  result.times = times
  result.key = if event == "button": $fos_ui_key_name(key) else: payload{"key"}.getStr()

proc uiKeysFor*(sceneIds: openArray[string], event: string, payload: JsonNode, dry = false): bool =
  ## A frame's button, or a key typed on a keyboard, as the keys
  ## (`uiKeyOf`), as many times as it says. True when any of them did
  ## something (with `dry`, would).
  if payload.isNil or payload.kind != JObject:
    return
  var
    times: cint
    back: bool
  let key = keyOf(event, payload, back, times)
  for _ in 1 .. times:
    if keys(sceneIds, key, back, typed = event == "keyDown", dry = dry):
      result = true
      if dry:
        return

proc uiButtonKeys*(sceneIds: openArray[string], payload: JsonNode): bool =
  ## A frame's button as the keys (`uiKeysFor`).
  uiKeysFor(sceneIds, "button", payload)

proc uiTypedKeys*(sceneIds: openArray[string], payload: JsonNode): bool =
  ## A keyboard's Tab, Shift+Tab, Enter and Escape as the keys (`uiKeysFor`).
  uiKeysFor(sceneIds, "keyDown", payload)

# ------------------------------------------------------------------ dispatch

proc uiOverScene*(sceneId, event: string; x, y: float32; pointer: int): bool =
  ## Whether a pointer event at (x, y), in the scene's pixels, over a
  ## `<Scene>` or `<yield />` it embeds, is its UI's instead: an element
  ## drawn over the scene there that wants the event (a menu, a window on
  ## top, a pane that takes a press to bring its window forward), or a UI
  ## holding this pointer's press. Otherwise the scene under it has it
  ## (interpreter.routePointer).
  let kind = fos_ui_event_of(event)
  eachUi(sceneId, t):
    if fos_ui_over_scene(t, kind, x, y, pointer):
      return true

proc uiHoldsPointer*(sceneId: string, pointer: int): bool =
  ## Whether an element of the scene's UI holds this pointer's press (a title
  ## bar being dragged): its moves and its release are that element's,
  ## wherever they land.
  eachUi(sceneId, t):
    if fos_ui_capture_of(t, pointer) >= 0:
      return true

proc uiSceneHandler*(sceneId, event: string, payload: JsonNode): bool =
  ## A layout's own handler on the `<Scene>` an event reached
  ## (`<Scene id onPointerDown={...} />`, interpreter.routePointer): the
  ## topmost scene at the event's point, as it starts (a gesture's start).
  ## The scene has the event all the same; this is the layout hearing it,
  ## to give that scene the focus where it is. True when one ran.
  let kind = fos_ui_event_of(event).int
  if kind > evPinch or payload.isNil or payload.kind != JObject:
    return false
  let
    x = payload.num("startX", payload.num("x", -1))
    y = payload.num("startY", payload.num("y", -1))
  eachUi(sceneId, t):
    if t.call.isNil:
      continue
    var hit: UiHit
    let i = fos_ui_scene_at(t, x, y, addr hit)
    if i >= 0:
      let handler = t.regions[i].handlers[UiEvent(kind)]
      if handler == 0:
        return false
      t.call(handler - 1, event, payload, hit)
      t.inputOnly = false # whatever the handler changed, get() shows it
      return true

proc uiCursorAt*(sceneId: string; x, y: float32; pointer = 0): int =
  ## The mouse cursor a UI of the scene asks for at (x, y), in the scene's
  ## pixels, as the last render drew it: the shape (`ord`) of the topmost
  ## element there, from its `cursor-*` class, the arrow for one without.
  ## -1 when no element is there or a `<Scene>` / `<yield />` is on top:
  ## the scene in it, or the scene's own, decides (interpreter
  ## `cursorShapeAt`). A press the UI holds is its element's to the end, so
  ## a window being resized keeps its arrows wherever the pointer goes.
  result = -1
  eachUi(sceneId, t):
    var
      local: array[2, float32]
      held: bool
    let i = fos_ui_cursor_at(t, x, y, pointer, addr local, addr held)
    if i < 0:
      continue
    template r: untyped = t.regions[i]
    result =
      if r.scene and not held: -1
      elif r.cursor == CursorEdges: ord(edgeCursor(local[0], local[1], r.w, r.h, r.cursorBand))
      else: ord(cursorOfCode(r.cursor))
    if held:
      return

proc uiTakesPressAt*(sceneId: string; x, y: float32): bool =
  ## Whether a press at (x, y), in the scene's pixels, lands on something a UI
  ## of the scene has to press: an element with a handler for it, a field. Not
  ## a box that only scrolls. Asked of what the last render drew.
  eachUi(sceneId, t):
    if fos_ui_takes_press_at(t, x, y):
      return true

proc uiPressRects*(sceneId: string; into: var seq[array[4, float32]]) =
  ## Where a press lands on something a UI of the scene has to press
  ## (uiTakesPressAt's regions), in the scene's pixels: x0, y0, x1, y1. What
  ## a control plane hands a board with its picture (interpreter.pressMap),
  ## so the board can click at the press without asking.
  eachUi(sceneId, t):
    let scale = if t.scale > 0: t.scale else: 1'f32
    for r in t.regions:
      if fos_ui_takes(addr r) and r.visible[2] > r.visible[0] and r.visible[3] > r.visible[1]:
        into.add [t.offsetX + r.visible[0] * scale, t.offsetY + r.visible[1] * scale,
                  t.offsetX + r.visible[2] * scale, t.offsetY + r.visible[3] * scale]

proc uiElementsReport*(): JsonNode =
  ## Every element of every UI's last render, where the layout put it whole
  ## (`box`, not cut by the canvas or a scroller) and what of it shows
  ## (`visible`: what no scrolling box cut off), in the frame's pixels, and
  ## whether it sits in a box that scrolls; its UI (`node`) and `key`, which
  ## the keys' ring names (`lastingUiInput`'s `ring` is the key + 1), and
  ## whether the keys stop at it (`stop`). For a harness to ask whether every
  ## element is on the screen and in the keys' reach (tools/ux-bench,
  ## wasm_main frameos_wasm_ui_elements); nothing on a frame calls it.
  result = newJArray()
  for target in targets:
    let scale = if target.scale > 0: target.scale else: 1'f32
    for r in target.regions:
      if r.scene:
        continue
      var takes = r.field > 0 or r.labelFor > 0
      for handler in r.handlers:
        if handler > 0:
          takes = true
      let
        ox = target.offsetX + (when defined(frameosWasm): target.sceneX else: 0'f32)
        oy = target.offsetY + (when defined(frameosWasm): target.sceneY else: 0'f32)
      result.add %*{
        "scene": target.sceneId, "node": target.nodeId, "key": r.key,
        "box": [ox + r.x * scale, oy + r.y * scale, ox + (r.x + r.w) * scale, oy + (r.y + r.h) * scale],
        "visible": [ox + r.visible[0] * scale, oy + r.visible[1] * scale,
                    ox + r.visible[2] * scale, oy + r.visible[3] * scale],
        "scroller": r.scroller, "scrolls": r.scrollX > 0 or r.scrollY > 0,
        "takes": takes, "field": r.field.int,
        "stop": fos_ui_stop(addr r, false), # one the keys walk to
      }

when defined(frameosWasm):
  proc uiTextsReport*(): JsonNode =
    ## Every text of every UI's last layout (layout.TextSeen), in the frame's
    ## pixels: its box, its glyphs' extent and what of that shows, its type
    ## size in canvas pixels, cut with an ellipsis or broken inside a word,
    ## the box that scrolls around it. For tools/ux-bench to ask whether every
    ## text is whole, on the screen, big enough and clear of the others
    ## (wasm_main frameos_wasm_ui_texts); nothing on a frame calls it.
    result = newJArray()
    for target in targets:
      let
        scale = if target.scale > 0: target.scale else: 1'f32
        ox = target.offsetX + target.sceneX
        oy = target.offsetY + target.sceneY
      template q(a: array[4, float32]): JsonNode =
        %*[ox + a[0] * scale, oy + a[1] * scale, ox + a[2] * scale, oy + a[3] * scale]
      for t in target.texts:
        result.add %*{
          "scene": target.sceneId, "node": target.nodeId, "box": q(t.box), "ink": q(t.ink),
          "visible": q(t.visible), "size": t.size * scale, "cut": t.cut, "broken": t.broken,
          "scroller": t.scroller, "text": t.text,
        }

# ------------------------------------------------------------------ by voice

proc uiScreen*(sceneIds: openArray[string], into: var string, keyboard: var bool) =
  ## What a person could do on the UIs of `sceneIds` (the scene showing, the
  ## layout it wears) as the last renders drew them: the voice key's screen
  ## digest (docs/voice-chat.md "Voice actions"), one JSON object per element
  ## a tap, a field or a scroll can reach, added to `into` comma-separated.
  ## An element scrolled out of sight is left out. Its `id` is what
  ## `uiAction` takes: `<node>:<key>`, and `:<scene>` after it for a UI of
  ## any scene but the first.
  for target in targets:
    var at = -1
    for i, id in sceneIds:
      if id == target.sceneId:
        at = i
        break
    if at < 0 or target.regions.len == 0:
      continue
    if target.input.keyboard and target.input.focus > 0:
      keyboard = true
    for spot in target.memo.uiSpots():
      let r = fos_ui_region_of(target.c, spot.key)
      if r < 0:
        continue
      let v = target.regions[r].visible
      if v[2] <= v[0] or v[3] <= v[1]:
        continue
      if into.len > 0 and into[^1] != '[':
        into.add ','
      into.add "{\"id\":\""
      into.addInt target.nodeId
      into.add ':'
      into.addInt spot.key
      if at > 0:
        into.add ':'
        into.add target.sceneId
      into.add "\",\"do\":\""
      into.add(if spot.field == 4: "pick" elif spot.field > 0: "type" elif spot.tap: "tap" else: "scroll")
      into.add '"'
      if spot.field == 2: into.add ",\"lines\":true"
      if spot.field == 3: into.add ",\"number\":true"
      if spot.scroll and (spot.tap or spot.field > 0): into.add ",\"scroll\":true"
      if spot.key == target.input.focus - 1: into.add ",\"focus\":true"
      for (name, text) in [("text", spot.text), ("label", spot.label), ("near", spot.near)]:
        if text.len > 0:
          into.add ",\""
          into.add name
          into.add "\":"
          into.add escapeJson(text)
      into.add '}'

proc actionTarget(sceneId, id: string, key: var int): UiTarget =
  ## The UI a `uiAction` names and its element's key, of the target
  ## `<node>:<key>[:<scene>]`: nil for what is no target and for a UI that is
  ## gone.
  let first = id.find(':')
  if first > 0:
    var second = id.find(':', first + 1)
    if second < 0: second = id.len
    try:
      let node = parseInt(id[0 ..< first])
      key = parseInt(id[first + 1 ..< second])
      result = uiTarget(if second < id.len: id[second + 1 .. ^1] else: sceneId, node, create = false)
    except ValueError:
      discard

proc uiAction(sceneId: string, payload: JsonNode): bool =
  ## `uiAction` (docs/events.md): an element of a UI pressed, typed into or
  ## scrolled by its key, as a person would at the screen. The target is
  ## `<node>:<key>[:<scene>]` as uiScreen listed it; one that is gone does
  ## nothing. True when the UI changed. What the action does is
  ## fos_ui_events.c's (`fos_ui_act`).
  if payload.isNil or payload.kind != JObject:
    return
  var key: int
  let target = actionTarget(sceneId, payload{"target"}.getStr(), key)
  let at = if target.isNil: -1 else: fos_ui_region_of(target.c, key)
  if at >= 0:
    let what =
      case payload{"do"}.getStr("tap")
      of "type": 1
      of "set": 2
      of "scroll": 3
      else: 0
    var
      name = evUiAction
      e = Heard(now: clock(), key: "", code: "", name: addr name, payload: cast[pointer](payload))
    result = fos_ui_act(target.c, at, what.cint, payload{"text"}.getStr().len > 0, payload{"submit"}.getBool(),
      payload{"by"}.getFloat(0.8).float32, addr e)

proc dispatchUiEvent*(sceneId, event: string, payload: JsonNode, keysOnly = false): bool =
  ## Hands a pointer event, or a key for a field, to the scene's UIs. True
  ## when the frame should render again: a handler ran (whatever it changed,
  ## the picture is the UI's), what the pointer is over or pressing changed,
  ## a field's text or caret moved, or a box scrolled. `keysOnly`: a press on
  ## the frame's keyboard, for the UI whose field has it and no other.
  ## What the event does is fos_ui_events.c's (`fos_ui_event`); here its JSON
  ## is read once, as numbers.
  if event == evUiAction:
    return uiAction(sceneId, payload)
  var e = Heard(keysOnly: keysOnly, now: clock(), key: "", code: "", name: addr event,
    payload: cast[pointer](payload))
  let kind = fos_ui_event_of(event).int
  e.kind = uint8(kind)
  if kind == evTimer:
    for target in targets:
      if target.sceneId == sceneId and fos_ui_time_passed(target.c, e.now):
        result = true
    return
  if not payload.isNil and payload.kind == JObject:
    e.pointer = payload{"pointerId"}.getInt(0)
    e.shift = payload.flag("shift")
    if kind == evKeyDown or kind == evTextInput:
      e.key = payload.word("key")
      e.code = payload.word("code")
      e.ctrl = payload.flag("ctrl")
      e.alt = payload.flag("alt")
      e.meta = payload.flag("meta")
    else:
      var
        x = payload{"x"}
        y = payload{"y"}
      e.placed = not x.isNil and not y.isNil
      if e.placed:
        if kind in [ord(ueSwipe), evPinch]:
          # A swipe belongs to where it began: a card swiped is the card the
          # finger went down on, wherever it lifted. A pinch too, from between
          # its fingers.
          let
            startX = payload{"startX"}
            startY = payload{"startY"}
          if not startX.isNil and not startY.isNil:
            x = startX
            y = startY
        elif kind == evWheel:
          e.deltaX = payload.num("deltaX")
          e.deltaY = payload.num("deltaY")
        e.x = x.getFloat()
        e.y = y.getFloat()
        e.touch = payload.word("pointerType") == cstring"touch"
        e.primary = payload{"button"}.getInt() == 0
        # When it was seen (`atMs`, the host's monotonic ms; every press,
        # move and release input_state.nim delivers says). One without says
        # 0: its drag never glides.
        e.atMs = int(payload{"atMs"}.getBiggestInt())
  for target in targets:
    if fos_ui_before(target.c, addr e, target.sceneId == sceneId):
      result = true
  for target in targets:
    if target.sceneId == sceneId and fos_ui_event(target.c, addr e):
      result = true
    elif target.sceneId == sceneId and kind == ord(uePointerDown) and target.pressingScroller and not target.input.slow:
      # A finger on a box that scrolls, on a fast panel: one render of the
      # last tree (no get()), whose layout makes the box's ring, drawn before
      # the finger moves (svg_frames.nim scrollLayersIdle).
      target.inputOnly = true
      result = true

{.pop.}
