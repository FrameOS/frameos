## The input state (frameos/input_state.nim): what a scene hears out of what
## a driver, a preview or a request said. Positions are scene pixels on the
## way out; the wire is 0..PointerWireMax across the panel on the way in.

import std/[json, monotimes, os, sequtils, strutils, times]
import ../input_state
import ../input_event
import ../keyboard_tables
import ../driver_abi
import ../events
import ../types

proc config(width, height: int, rotate = 0, layout = "us"): FrameConfig =
  FrameConfig(width: width, height: height, rotate: rotate, flip: "",
    inputSettings: InputSettingsConfig(keyboardLayout: layout, grabKeyboard: true),
    gpioButtons: @[GPIOButton(pin: 5, label: "A", role: "menu"), GPIOButton(pin: 6, label: "B")])

let t0 = getMonoTime()
proc at(ms: int): MonoTime = t0 + initDuration(milliseconds = ms)

proc abs(id, x, y: int, pointerType = dptTouch): DriverInputEvent =
  DriverInputEvent(kind: ord(dikPointerAbs).cint, pointerId: id.cint, pointerType: ord(pointerType).cint,
    x: x.cint, y: y.cint)

proc rel(dx, dy: int): DriverInputEvent =
  DriverInputEvent(kind: ord(dikPointerRel).cint, x: dx.cint, y: dy.cint)

proc down(id, button: int, pointerType = dptTouch): DriverInputEvent =
  DriverInputEvent(kind: ord(dikPointerDown).cint, pointerId: id.cint, pointerType: ord(pointerType).cint,
    code: button.cint)

proc up(id, button: int, pointerType = dptTouch): DriverInputEvent =
  DriverInputEvent(kind: ord(dikPointerUp).cint, pointerId: id.cint, pointerType: ord(pointerType).cint,
    code: button.cint)

proc key(code: int, value: int): DriverInputEvent =
  let kind = if value == 0: dikKeyUp else: dikKeyDown
  DriverInputEvent(kind: ord(kind).cint, code: code.cint, value: value.cint)

proc names(deliveries: seq[InputDelivery]): seq[string] =
  for d in deliveries: result.add(d.name)

block test_a_wire_position_becomes_a_scene_pixel_on_every_pointer_event:
  var state = initInputState(config(800, 480))
  var output: seq[InputDelivery]
  state.applyDriverInput(abs(17, PointerWireMax div 2, PointerWireMax), eoDriver, at(0), output)
  doAssert output.names == @[evPointerMove]
  doAssert output[0].payload["x"].getInt() == 399 and output[0].payload["y"].getInt() == 479
  doAssert output[0].payload["pointerId"].getInt() == 17 and output[0].payload["pointerType"].getStr() == "touch"
  doAssert output[0].payload["buttons"].getInt() == 0
  # Off the bottom edge before it presses: a press there is an edge swipe's
  # to decide (test_a_press_at_an_edge_is_the_frames_swipe_or_the_scenes_press).
  state.applyDriverInput(abs(17, PointerWireMax div 2, PointerWireMax div 2), eoDriver, at(5), output)
  output.setLen(0)
  state.applyDriverInput(down(17, 0), eoDriver, at(10), output)
  doAssert output.names == @[evPointerDown]
  doAssert output[0].payload["x"].getInt() == 399 and output[0].payload["button"].getInt() == 0
  doAssert output[0].payload["buttons"].getInt() == 1
  # A move says what is held: a slider in a JSX UI follows the pointer only
  # while it is set (docs/jsx-ui.md "Events"); a hover is 0, as above.
  output.setLen(0)
  state.applyDriverInput(abs(17, PointerWireMax div 4, PointerWireMax div 2), eoDriver, at(20), output)
  doAssert output.names == @[evPointerMove] and output[0].payload["buttons"].getInt() == 1
  output.setLen(0)
  state.applyDriverInput(up(17, 0), eoDriver, at(30), output)
  state.applyDriverInput(abs(17, PointerWireMax div 3, PointerWireMax div 2), eoDriver, at(40), output)
  doAssert output[^1].name == evPointerMove and output[^1].payload["buttons"].getInt() == 0

block test_the_position_follows_rotation:
  # A 480x800 panel rotated 90: the scene is 800x480, and the top-right of
  # the panel is the top-left of the picture (utils/image panelToScenePoint).
  var state = initInputState(config(480, 800, rotate = 90))
  var output: seq[InputDelivery]
  state.applyDriverInput(abs(1, PointerWireMax, 0), eoDriver, at(0), output)
  doAssert output[0].payload["x"].getInt() == 0 and output[0].payload["y"].getInt() == 0
  output.setLen(0)
  state.applyDriverInput(abs(1, 0, PointerWireMax), eoDriver, at(0), output)
  doAssert output[0].payload["x"].getInt() == 799 and output[0].payload["y"].getInt() == 479

block test_a_relative_mouse_moves_the_hosts_cursor_in_scene_pixels:
  var state = initInputState(config(480, 800, rotate = 90))
  var output: seq[InputDelivery]
  # The scene is 800x480; the cursor starts in the centre.
  doAssert state.cursorX == 400 and state.cursorY == 240
  state.applyDriverInput(rel(10, -4), eoDriver, at(0), output)
  doAssert output.names == @[evPointerMove]
  doAssert output[0].payload["x"].getInt() == 410 and output[0].payload["y"].getInt() == 236
  doAssert output[0].payload["pointerId"].getInt() == 0 and output[0].payload["pointerType"].getStr() == "mouse"
  doAssert state.cursorVisible and state.takeCursorDirty()
  doAssert not state.takeCursorDirty()
  # The edge does not store the overshoot.
  output.setLen(0)
  state.applyDriverInput(rel(5000, 5000), eoDriver, at(1), output)
  doAssert output[0].payload["x"].getInt() == 799 and output[0].payload["y"].getInt() == 479
  output.setLen(0)
  state.applyDriverInput(rel(-1, -1), eoDriver, at(2), output)
  doAssert output[0].payload["x"].getInt() == 798
  # A click of the mouse is at the cursor.
  output.setLen(0)
  state.applyDriverInput(down(0, 1, dptMouse), eoDriver, at(3), output)
  doAssert output[0].name == evPointerDown and output[0].payload["x"].getInt() == 798 and
    output[0].payload["button"].getInt() == 1 and output[0].payload["buttons"].getInt() == 2
  # It hides when nobody moves it.
  output.setLen(0)
  state.tick(at(2 + CursorHideMs), output)
  doAssert not state.cursorVisible and state.takeCursorDirty()


block test_a_relative_mouse_moves_further_on_a_scaled_scene:
  # A render scale of 2 lays the UI out at half the panel and stretches it:
  # the cursor crosses it as fast as an unscaled one, two scene pixels a count.
  var state = initInputState(config(800, 480))
  var scale = 2.0
  state.cursorScale = proc (): float = scale
  var output: seq[InputDelivery]
  state.applyDriverInput(rel(10, -4), eoDriver, at(0), output)
  doAssert state.cursorX == 420 and state.cursorY == 232, $(state.cursorX, state.cursorY)
  # A fractional scale carries what is left of a pixel: three counts at 1.5
  # one at a time are the same 4.5 pixels as one move of three.
  scale = 1.5
  for i in 0 ..< 3:
    state.applyDriverInput(rel(1, -1), eoDriver, at(1 + i), output)
  doAssert state.cursorX == 424 and state.cursorY == 228, $(state.cursorX, state.cursorY)
  state.applyDriverInput(rel(1, -1), eoDriver, at(5), output)
  doAssert state.cursorX == 426 and state.cursorY == 226, $(state.cursorX, state.cursorY)
  # No scale (or a nonsense one) is one pixel a count.
  scale = 0.0
  state.applyDriverInput(rel(3, 3), eoDriver, at(6), output)
  doAssert state.cursorX == 429 and state.cursorY == 229, $(state.cursorX, state.cursorY)
block test_a_mouse_picked_up_after_a_touch_continues_from_the_finger:
  var state = initInputState(config(800, 480))
  var output: seq[InputDelivery]
  state.applyDriverInput(abs(17, 0, 0), eoDriver, at(0), output)
  state.applyDriverInput(rel(1, 1), eoDriver, at(1), output)
  doAssert output[1].payload["x"].getInt() == 1 and output[1].payload["y"].getInt() == 1

block test_a_touch_or_a_mouse_going_away_puts_the_drawn_cursor_away:
  var state = initInputState(config(800, 480))
  var output: seq[InputDelivery]
  doAssert state.cursorSpace == (800, 480)
  # A touch-only frame never shows one.
  state.applyDriverInput(abs(17, 4000, 4000), eoDriver, at(0), output)
  doAssert not state.cursorVisible and not state.takeCursorDirty()
  # A mouse shows it; a finger then puts it away, as on a touch laptop.
  state.applyDriverInput(rel(3, 3), eoDriver, at(1), output)
  doAssert state.cursorVisible and state.takeCursorDirty()
  state.applyDriverInput(abs(17, 8000, 8000), eoDriver, at(2), output)
  doAssert not state.cursorVisible and state.takeCursorDirty()
  # The mouse brings it back; unplugged, the mouse takes it along.
  state.applyDriverInput(rel(3, 3), eoDriver, at(3), output)
  doAssert state.cursorVisible and state.takeCursorDirty()
  state.applyDriverInput(DriverInputEvent(kind: ord(dikPointerCancel).cint, deviceId: 2, pointerId: -1,
    pointerType: ord(dptMouse).cint), eoDriver, at(4), output)
  doAssert not state.cursorVisible and state.takeCursorDirty()
  # A touch device going away leaves a mouse's cursor alone.
  state.applyDriverInput(rel(3, 3), eoDriver, at(5), output)
  discard state.takeCursorDirty()
  state.applyDriverInput(DriverInputEvent(kind: ord(dikPointerCancel).cint, deviceId: 3, pointerId: -1,
    pointerType: ord(dptTouch).cint), eoDriver, at(6), output)
  doAssert state.cursorVisible and not state.takeCursorDirty()

block test_a_tap_is_a_down_and_an_up_in_one_place:
  var state = initInputState(config(800, 480))
  var output: seq[InputDelivery]
  state.applyDriverInput(abs(1, 4000, 4000), eoDriver, at(0), output)
  state.applyDriverInput(down(1, 0), eoDriver, at(0), output)
  state.applyDriverInput(abs(1, 4200, 4100), eoDriver, at(50), output) # inside the slop
  state.applyDriverInput(up(1, 0), eoDriver, at(120), output)
  doAssert output.names == @[evPointerMove, evPointerDown, evPointerMove, evPointerUp, evTap]
  doAssert output[4].payload["pointerId"].getInt() == 1
  # A second one right after, right there: a doubleTap too.
  output.setLen(0)
  state.applyDriverInput(down(1, 0), eoDriver, at(300), output)
  state.applyDriverInput(up(1, 0), eoDriver, at(380), output)
  doAssert output.names == @[evPointerDown, evPointerUp, evTap, evDoubleTap]
  # A third is a tap again (the pair was used up).
  output.setLen(0)
  state.applyDriverInput(down(1, 0), eoDriver, at(500), output)
  state.applyDriverInput(up(1, 0), eoDriver, at(560), output)
  doAssert output.names == @[evPointerDown, evPointerUp, evTap]
  # Too slow for a tap, but not moved: nothing.
  output.setLen(0)
  state.applyDriverInput(down(1, 0), eoDriver, at(1000), output)
  state.applyDriverInput(up(1, 0), eoDriver, at(1000 + GestureTapMs + 1), output)
  doAssert output.names == @[evPointerDown, evPointerUp, evLongPress]

block test_a_right_click_is_not_a_tap:
  var state = initInputState(config(800, 480))
  var output: seq[InputDelivery]
  state.applyDriverInput(down(0, 1, dptMouse), eoDriver, at(0), output)
  state.applyDriverInput(up(0, 1, dptMouse), eoDriver, at(50), output)
  doAssert output.names == @[evPointerDown, evPointerUp]

block test_a_long_press_is_delivered_while_held_when_the_host_ticks:
  var state = initInputState(config(800, 480))
  var output: seq[InputDelivery]
  state.applyDriverInput(abs(1, 8000, 8000), eoPreview, at(0), output)
  state.applyDriverInput(down(1, 0), eoPreview, at(0), output)
  output.setLen(0)
  state.tick(at(GestureLongPressMs - 1), output)
  doAssert output.len == 0
  state.tick(at(GestureLongPressMs), output)
  doAssert output.names == @[evLongPress]
  doAssert output[0].payload["durationMs"].getInt() == GestureLongPressMs
  doAssert output[0].origin == eoPreview
  output.setLen(0)
  state.tick(at(GestureLongPressMs + 100), output)
  doAssert output.len == 0 # once
  state.applyDriverInput(up(1, 0), eoPreview, at(GestureLongPressMs + 200), output)
  doAssert output.names == @[evPointerUp] # no tap after a long press

block test_a_swipe_is_a_down_and_an_up_far_apart:
  var state = initInputState(config(800, 480))
  var output: seq[InputDelivery]
  state.applyDriverInput(abs(1, 4000, 16000), eoDriver, at(0), output)
  state.applyDriverInput(down(1, 0), eoDriver, at(0), output)
  state.applyDriverInput(abs(1, 20000, 16500), eoDriver, at(100), output)
  state.applyDriverInput(up(1, 0), eoDriver, at(200), output)
  doAssert output.names == @[evPointerMove, evPointerDown, evPointerMove, evPointerUp, evSwipe]
  doAssert output[4].payload["direction"].getStr() == "right"
  doAssert output[4].payload["startX"].getInt() == 97 and output[4].payload["x"].getInt() == 488
  output.setLen(0)
  state.applyDriverInput(down(1, 0), eoDriver, at(300), output)
  state.applyDriverInput(abs(1, 20000, 2000), eoDriver, at(350), output)
  state.applyDriverInput(up(1, 0), eoDriver, at(400), output)
  doAssert output[^1].name == evSwipe and output[^1].payload["direction"].getStr() == "up"

block test_a_release_far_from_its_press_is_a_swipe_whichever_event_carried_the_position:
  # A press and a release with positions of their own, no move between them
  # (an HTTP request, a driver whose press carries the frame's position).
  var state = initInputState(config(800, 480))
  var output: seq[InputDelivery]
  doAssert state.applyNamedInput(evPointerDown, %*{"x": 8192, "y": 10922, "pointerId": 1, "pointerType": "touch",
    "button": 0}, eoHttpWrite, at(0), output)
  doAssert state.applyNamedInput(evPointerUp, %*{"x": 24576, "y": 10922, "pointerId": 1, "pointerType": "touch",
    "button": 0}, eoHttpWrite, at(100), output)
  doAssert output.names == @[evPointerDown, evPointerUp, evSwipe]
  doAssert output[2].payload["direction"].getStr() == "right"
  doAssert output[2].payload["startX"].getInt() == 200 and output[2].payload["x"].getInt() == 600

block test_two_fingers_that_move_are_a_pinch_when_the_first_lifts:
  # Two fingers drawn together over a map (the reTerminal E1003, 2026-11-16):
  # each made a swipe of its own, the two the opposite ways, and a scene that
  # takes a drag as one `swipe` (e-paper, a frame rendered on its plane)
  # could not zoom. A pair that moved is one `pinch` at the first lift, and
  # neither finger makes a gesture of its own.
  var state = initInputState(config(800, 480))
  var output: seq[InputDelivery]
  let wx = proc (x: int): int = x * PointerWireMax div 799
  let wy = proc (y: int): int = y * PointerWireMax div 479
  state.applyDriverInput(abs(1, wx(200), wy(240)), eoDriver, at(0), output)
  state.applyDriverInput(down(1, 0), eoDriver, at(0), output)
  state.applyDriverInput(abs(2, wx(600), wy(240)), eoDriver, at(30), output)
  state.applyDriverInput(down(2, 0), eoDriver, at(30), output)
  # Held still past a long press first: a pair is no long press.
  state.tick(at(GestureLongPressMs + 100), output)
  state.applyDriverInput(abs(1, wx(350), wy(250)), eoDriver, at(700), output)
  state.applyDriverInput(abs(2, wx(450), wy(250)), eoDriver, at(700), output)
  state.applyDriverInput(up(2, 0), eoDriver, at(800), output)
  doAssert output.names == @[evPointerMove, evPointerDown, evPointerMove, evPointerDown,
    evPointerMove, evPointerMove, evPointerUp, evPinch], $output.names
  let pinch = output[^1].payload
  doAssert pinch["pointerId"].getInt() == 2 and pinch["pointerType"].getStr() == "touch"
  doAssert pinch["startX"].getInt() == 400 and pinch["startY"].getInt() == 240, $pinch
  doAssert pinch["x"].getInt() == 400 and pinch["y"].getInt() == 250, $pinch
  doAssert pinch["scale"].getFloat() == 0.25, $pinch
  # The finger left behind drags on and lifts: no swipe, it was the pinch's.
  output.setLen(0)
  state.applyDriverInput(abs(1, wx(100), wy(250)), eoDriver, at(900), output)
  state.applyDriverInput(up(1, 0), eoDriver, at(1000), output)
  doAssert output.names == @[evPointerMove, evPointerUp], $output.names
  # Spread apart: above one.
  output.setLen(0)
  state.applyDriverInput(abs(1, wx(380), wy(240)), eoDriver, at(2000), output)
  state.applyDriverInput(down(1, 0), eoDriver, at(2000), output)
  state.applyDriverInput(abs(2, wx(420), wy(240)), eoDriver, at(2000), output)
  state.applyDriverInput(down(2, 0), eoDriver, at(2000), output)
  state.applyDriverInput(abs(1, wx(200), wy(240)), eoDriver, at(2100), output)
  state.applyDriverInput(abs(2, wx(600), wy(240)), eoDriver, at(2100), output)
  state.applyDriverInput(up(1, 0), eoDriver, at(2200), output)
  state.applyDriverInput(up(2, 0), eoDriver, at(2210), output)
  doAssert output.names[^3 .. ^1] == @[evPointerUp, evPinch, evPointerUp], $output.names
  doAssert output.names.count(evSwipe) == 0, $output.names
  for d in output:
    if d.name == evPinch:
      doAssert d.payload["scale"].getFloat() == 10.0 and d.payload["pointerId"].getInt() == 1, $d.payload

block test_two_fingers_that_stay_put_are_two_taps:
  # A two-finger tap moved nothing: no pinch, each finger its own tap, as before.
  var state = initInputState(config(800, 480))
  var output: seq[InputDelivery]
  state.applyDriverInput(abs(1, 8000, 16000), eoDriver, at(0), output)
  state.applyDriverInput(down(1, 0), eoDriver, at(0), output)
  state.applyDriverInput(abs(2, 24000, 16000), eoDriver, at(10), output)
  state.applyDriverInput(down(2, 0), eoDriver, at(10), output)
  state.applyDriverInput(up(1, 0), eoDriver, at(100), output)
  state.applyDriverInput(up(2, 0), eoDriver, at(110), output)
  doAssert output.names.count(evTap) == 2 and output.names.count(evPinch) == 0, $output.names
  # A pair whose finger is cancelled is no pinch: the other is one finger again.
  output.setLen(0)
  state.applyDriverInput(down(1, 0), eoDriver, at(1000), output)
  state.applyDriverInput(down(2, 0), eoDriver, at(1000), output)
  state.applyDriverInput(DriverInputEvent(kind: ord(dikPointerCancel).cint, pointerId: 2,
    pointerType: ord(dptTouch).cint), eoDriver, at(1050), output)
  state.applyDriverInput(abs(1, 20000, 16000), eoDriver, at(1100), output)
  state.applyDriverInput(up(1, 0), eoDriver, at(1200), output)
  doAssert output.names[^1] == evSwipe and output.names.count(evPinch) == 0, $output.names

block test_a_cancel_lets_go_of_what_is_down:
  var state = initInputState(config(800, 480))
  var output: seq[InputDelivery]
  state.applyDriverInput(down(17, 0), eoDriver, at(0), output)
  state.applyDriverInput(down(0, 0, dptMouse), eoDriver, at(0), output)
  output.setLen(0)
  # The device (id 1: pointers 17..32) goes away; the mouse is another device.
  state.applyDriverInput(DriverInputEvent(kind: ord(dikPointerCancel).cint, deviceId: 1, pointerId: -1,
    pointerType: ord(dptTouch).cint), eoDriver, at(1), output)
  doAssert output.names == @[evPointerCancel] and output[0].payload["pointerId"].getInt() == 17
  output.setLen(0)
  state.pointerInputLost = true
  state.cancelPointers(eoDriver, output)
  doAssert output.names == @[evPointerCancel] and output[0].payload["pointerId"].getInt() == 0
  doAssert not state.pointerInputLost
  # Nothing is down any more: a second cancel says nothing.
  output.setLen(0)
  state.cancelPointers(eoDriver, output)
  doAssert output.len == 0

block test_the_old_names_arrive_and_are_the_new_events:
  var state = initInputState(config(800, 480))
  var output: seq[InputDelivery]
  doAssert state.applyNamedInput(evMouseMove, %*{"x": PointerWireMax, "y": 0}, eoPreview, at(0), output)
  doAssert state.applyNamedInput(evMouseDown, %*{"button": 0}, eoPreview, at(1), output)
  doAssert state.applyNamedInput(evMouseUp, %*{"button": 0}, eoPreview, at(50), output)
  doAssert output.names == @[evPointerMove, evPointerDown, evPointerUp, evTap]
  doAssert output[1].payload["x"].getInt() == 799 and output[1].payload["y"].getInt() == 0
  doAssert output[1].payload["pointerType"].getStr() == "mouse" and output[1].payload["pointerId"].getInt() == 0
  doAssert not state.applyNamedInput("nextPage", %*{}, eoScene, at(0), output)

block test_the_packed_tables_and_a_frames_own_layout:
  # keyboard_tables.nim over the generated text: every layout's keys, its
  # parent's, the letters by themselves, and a frame's own over its parent.
  doAssert linuxKeyCode(1) == "Escape" and linuxKeyCode(30) == "KeyA" and linuxKeyCode(28) == "Enter"
  doAssert linuxKeyCode(0) == "" and linuxKeyCode(100000) == ""
  doAssert keyNamedValue("Enter") == "Enter" and keyNamedValue("NumpadEnter") == "Enter"
  doAssert keyNamedValue("AltRight") == "AltGraph" and keyNamedValue("KeyA") == ""
  doAssert keyboardLayoutKey("us", "KeyA") == ("a", "A", "")
  doAssert keyboardLayoutKey("us", "Digit2") == ("2", "@", "")
  doAssert keyboardLayoutKey("de", "KeyY") == ("z", "Z", "")
  doAssert keyboardLayoutKey("de", "Digit1") == ("1", "!", ""), "inherited from us"
  doAssert keyboardLayoutKey("de", "KeyQ") == ("q", "Q", "@")
  doAssert keyboardLayoutKey("nope", "Digit2") == ("2", "@", ""), "an unknown layout is us"
  doAssert keyboardLayoutKey("us", "Enter") == ("", "", "")
  let own = customKeyboardLayout("""{"label": "Mine", "inherits": "us", "keys": {"KeyY": ["z", "Z"], "Digit2": ["2", "\"", "²"]}}""")
  doAssert keyboardLayoutKey("us", "KeyY", own) == ("z", "Z", "")
  doAssert keyboardLayoutKey("us", "Digit2", own) == ("2", "\"", "\xc2\xb2")
  doAssert keyboardLayoutKey("us", "Digit3", own) == ("3", "#", ""), "the rest is its parent's"
  doAssert keyboardLayoutKey("us", "KeyQ", own) == ("q", "Q", "")
  var state = initInputState(config(800, 480))
  state.setCustomKeyboardLayout("""{"KeyY": ["z", "Z"]}""")
  var output: seq[InputDelivery]
  doAssert state.applyNamedInput(evKeyDown, %*{"linuxCode": 21}, eoDriver, at(0), output)
  doAssert output[0].payload["key"].getStr() == "z" and output[1].payload["text"].getStr() == "z", $output.names
  var refused = false
  try:
    state.setCustomKeyboardLayout("""{"KeyY": "z"}""")
  except ValueError:
    refused = true
  doAssert refused, "a layout that does not read is refused"
  output.setLen(0)
  doAssert state.applyNamedInput(evKeyDown, %*{"linuxCode": 21}, eoDriver, at(10), output)
  doAssert output[0].payload["key"].getStr() == "z", "and the one before stays"
  state.setCustomKeyboardLayout("")
  output.setLen(0)
  doAssert state.applyNamedInput(evKeyDown, %*{"linuxCode": 21}, eoDriver, at(20), output)
  doAssert output[0].payload["key"].getStr() == "y"

block test_a_key_from_the_driver_is_mapped_through_the_layout:
  var state = initInputState(config(800, 480, layout = "de"))
  var output: seq[InputDelivery]
  state.applyDriverInput(key(21, 1), eoDriver, at(0), output) # KEY_Y: z on a German keyboard
  doAssert output.names == @[evKeyDown, evTextInput]
  doAssert output[0].payload["code"].getStr() == "KeyY" and output[0].payload["key"].getStr() == "z"
  doAssert output[0].payload["linuxCode"].getInt() == 21 and not output[0].payload["repeat"].getBool()
  doAssert not output[0].payload["shift"].getBool()
  doAssert output[1].payload["text"].getStr() == "z"
  output.setLen(0)
  state.applyDriverInput(key(21, 2), eoDriver, at(30), output) # auto-repeat
  doAssert output.names == @[evKeyDown, evTextInput] and output[0].payload["repeat"].getBool()
  output.setLen(0)
  state.applyDriverInput(key(21, 0), eoDriver, at(60), output)
  doAssert output.names == @[evKeyUp] and not output[0].payload.hasKey("repeat")
  # Shift held: Z. Caps lock: the same. Both: z.
  output.setLen(0)
  state.applyDriverInput(key(42, 1), eoDriver, at(100), output) # KEY_LEFTSHIFT
  doAssert output.names == @[evKeyDown] and output[0].payload["key"].getStr() == "Shift"
  state.applyDriverInput(key(21, 1), eoDriver, at(110), output)
  doAssert output[1].payload["key"].getStr() == "Z" and output[1].payload["shift"].getBool()
  doAssert output[2].name == evTextInput and output[2].payload["text"].getStr() == "Z"
  state.applyDriverInput(key(21, 0), eoDriver, at(120), output)
  state.applyDriverInput(key(42, 0), eoDriver, at(130), output)
  output.setLen(0)
  state.applyDriverInput(key(58, 1), eoDriver, at(200), output) # KEY_CAPSLOCK
  state.applyDriverInput(key(58, 0), eoDriver, at(210), output)
  state.applyDriverInput(key(21, 1), eoDriver, at(220), output)
  doAssert output[2].payload["key"].getStr() == "Z" and not output[2].payload["shift"].getBool()
  state.applyDriverInput(key(21, 0), eoDriver, at(230), output)
  output.setLen(0)
  state.applyDriverInput(key(42, 1), eoDriver, at(240), output)
  state.applyDriverInput(key(21, 1), eoDriver, at(250), output)
  doAssert output[1].payload["key"].getStr() == "z"
  state.applyDriverInput(key(21, 0), eoDriver, at(260), output)
  state.applyDriverInput(key(42, 0), eoDriver, at(270), output)
  state.applyDriverInput(key(58, 1), eoDriver, at(280), output)
  state.applyDriverInput(key(58, 0), eoDriver, at(290), output)
  # A number is not a letter: caps lock leaves it alone; shift takes the layout's.
  output.setLen(0)
  state.applyDriverInput(key(3, 1), eoDriver, at(300), output) # KEY_2
  doAssert output[0].payload["key"].getStr() == "2"
  state.applyDriverInput(key(3, 0), eoDriver, at(310), output)
  # AltGr + Q on the German layout: @. And no textInput for Ctrl+C.
  output.setLen(0)
  state.applyDriverInput(key(100, 1), eoDriver, at(400), output) # KEY_RIGHTALT
  doAssert output[0].payload["key"].getStr() == "AltGraph"
  state.applyDriverInput(key(16, 1), eoDriver, at(410), output) # KEY_Q
  doAssert output[1].payload["key"].getStr() == "@" and output[1].payload["alt"].getBool()
  doAssert output[2].name == evTextInput and output[2].payload["text"].getStr() == "@"
  state.applyDriverInput(key(16, 0), eoDriver, at(420), output)
  state.applyDriverInput(key(100, 0), eoDriver, at(430), output)
  output.setLen(0)
  state.applyDriverInput(key(29, 1), eoDriver, at(500), output) # KEY_LEFTCTRL
  state.applyDriverInput(key(46, 1), eoDriver, at(510), output) # KEY_C
  doAssert output.names == @[evKeyDown, evKeyDown]
  doAssert output[1].payload["key"].getStr() == "c" and output[1].payload["ctrl"].getBool()
  # Named keys and the ones nobody knows.
  output.setLen(0)
  state.applyDriverInput(key(28, 1), eoDriver, at(600), output) # KEY_ENTER
  doAssert output.names == @[evKeyDown] and output[0].payload["key"].getStr() == "Enter"
  state.applyDriverInput(key(0x130, 1), eoDriver, at(610), output) # BTN_SOUTH
  doAssert output[1].payload["code"].getStr() == "Unidentified" and output[1].payload["linuxCode"].getInt() == 0x130

block test_a_key_from_the_preview_is_taken_as_it_is:
  var state = initInputState(config(800, 480))
  var output: seq[InputDelivery]
  doAssert state.applyNamedInput(evKeyDown, %*{"code": "KeyA", "key": "A", "shift": true, "ctrl": false,
    "alt": false, "meta": false, "repeat": false}, eoPreview, at(0), output)
  doAssert output.names == @[evKeyDown] # the browser sends its own textInput
  doAssert output[0].payload["key"].getStr() == "A" and output[0].payload["shift"].getBool()
  doAssert not output[0].payload.hasKey("linuxCode")
  output.setLen(0)
  # A request with a code alone: the layout says what it means, and a
  # textInput follows.
  doAssert state.applyNamedInput(evKeyDown, %*{"code": "Digit1", "shift": true}, eoHttpWrite, at(0), output)
  doAssert output.names == @[evKeyDown, evTextInput] and output[1].payload["text"].getStr() == "!"
  output.setLen(0)
  # The 2026.9.21 payload: the Linux name and number.
  doAssert state.applyNamedInput(evKeyDown, %*{"key": "KEY_P", "code": 25}, eoHttpAdmin, at(0), output)
  doAssert output[0].payload["code"].getStr() == "KeyP" and output[0].payload["key"].getStr() == "p"
  doAssert output[0].payload["linuxCode"].getInt() == 25
  doAssert output[1].name == evTextInput

block test_a_modifier_held_is_on_the_press_and_the_tap_only_while_held:
  # Shift+click extends a selection in a JSX field (docs/jsx-ui.md): the
  # press and its tap say which modifiers are down, and only those.
  var state = initInputState(config(800, 480))
  var output: seq[InputDelivery]
  proc click(state: var InputState, t: int, output: var seq[InputDelivery]) =
    doAssert state.applyNamedInput(evPointerDown, %*{"x": 100, "y": 100, "pointerId": 0,
      "pointerType": "mouse", "button": 0}, eoPreview, at(t), output)
    doAssert state.applyNamedInput(evPointerUp, %*{"x": 100, "y": 100, "pointerId": 0,
      "pointerType": "mouse", "button": 0}, eoPreview, at(t + 40), output)
  state.click(0, output)
  doAssert output.names == @[evPointerDown, evPointerUp, evTap], $output.names
  for d in output:
    for flag in ["shift", "ctrl", "alt", "meta"]:
      doAssert not d.payload.hasKey(flag)
  output.setLen(0)
  # A preview's keys carry their own flags: the modifier key itself still
  # holds it for the pointer.
  doAssert state.applyNamedInput(evKeyDown, %*{"code": "ShiftLeft", "key": "Shift", "shift": true,
    "ctrl": false, "alt": false, "meta": false}, eoPreview, at(1000), output)
  doAssert state.applyNamedInput(evKeyDown, %*{"code": "MetaLeft", "key": "Meta", "shift": true,
    "ctrl": false, "alt": false, "meta": true}, eoPreview, at(1010), output)
  output.setLen(0)
  state.click(1100, output)
  doAssert output[0].payload["shift"].getBool() and output[0].payload["meta"].getBool()
  doAssert not output[0].payload.hasKey("ctrl") and not output[0].payload.hasKey("alt")
  doAssert output[2].name == evTap and output[2].payload["shift"].getBool()
  doAssert not output[1].payload.hasKey("shift") # a release says nothing of them
  output.setLen(0)
  doAssert state.applyNamedInput(evKeyUp, %*{"code": "ShiftLeft", "key": "Shift", "shift": false,
    "ctrl": false, "alt": false, "meta": true}, eoPreview, at(1200), output)
  doAssert state.applyNamedInput(evKeyUp, %*{"code": "MetaLeft", "key": "Meta", "shift": false,
    "ctrl": false, "alt": false, "meta": false}, eoPreview, at(1210), output)
  output.setLen(0)
  state.click(1300, output)
  doAssert not output[0].payload.hasKey("shift") and not output[2].payload.hasKey("meta")
  # A request that says shift with another key holds nothing after it.
  output.setLen(0)
  doAssert state.applyNamedInput(evKeyDown, %*{"code": "KeyA", "shift": true}, eoHttpWrite, at(1400), output)
  output.setLen(0)
  state.click(1500, output)
  doAssert not output[0].payload.hasKey("shift")

proc kinds(output: seq[InputDelivery]): seq[string] =
  ## `gpio:down`, `button:press`: which event, and its action.
  for d in output:
    result.add(d.name & ":" & d.payload["action"].getStr())

block test_a_button_has_a_role_and_two_events:
  var state = initInputState(config(800, 480))
  var output: seq[InputDelivery]
  # The line at once, as `gpio`: the down edge, with the role its label carries.
  doAssert state.applyNamedInput(evGpio, %*{"pin": 6, "label": "B", "level": 0}, eoDriver, at(0), output)
  doAssert output.kinds == @["gpio:down"]
  doAssert output[0].payload["role"].getStr() == "prev" and output[0].payload["level"].getInt() == 0
  # The configured role wins over the label's default. A producer from before
  # 2026.10.16 sent its edges as `button` (named press / release before that):
  # the level decides, and they are `gpio` edges all the same.
  output.setLen(0)
  discard state.applyNamedInput(evButton, %*{"pin": 5, "label": "A", "level": 0, "action": "press"}, eoDriver, at(0), output)
  doAssert output.kinds == @["gpio:down"] and output[0].payload["role"].getStr() == "menu"
  # Held: a long press as soon as a tick finds it held longPressMs, while it
  # is still down, with how long it was held then. Both keys (6, then 5).
  output.setLen(0)
  state.tick(at(ButtonLongPressMs - 1), output)
  doAssert output.len == 0
  state.tick(at(ButtonLongPressMs), output)
  doAssert output.kinds == @["button:longPress", "button:longPress"], $output.kinds
  doAssert output[1].payload["durationMs"].getInt() == ButtonLongPressMs
  doAssert output[1].payload["role"].getStr() == "menu" and not output[1].payload.hasKey("level")
  # Once: holding on makes nothing more.
  output.setLen(0)
  state.tick(at(2 * ButtonLongPressMs), output)
  doAssert output.len == 0
  # The up says how long, and nothing follows it: the long press came. A long
  # press is not also a press.
  discard state.applyNamedInput(evButton, %*{"pin": 5, "label": "A", "level": 1, "action": "release"}, eoDriver,
    at(2500), output)
  doAssert output.kinds == @["gpio:up"]
  doAssert output[0].payload["durationMs"].getInt() == 2500 and output[0].payload["role"].getStr() == "menu"
  output.setLen(0)
  state.tick(at(4000), output)
  doAssert output.len == 0
  doAssert state.buttonsHeld == 1 and state.buttonsBusy == 1 # pin 6, still down
  # An up with no down to measure from (a key held since before the driver
  # started): the host's count if it gave one.
  output.setLen(0)
  discard state.applyNamedInput(evGpio, %*{"pin": 9, "label": "BOOT", "level": 1, "action": "up",
    "durationMs": 3400}, eoDriver, at(4500), output)
  doAssert output.kinds == @["gpio:up"]
  doAssert output[0].payload["durationMs"].getInt() == 3400
  # The down that woke the device is a press like any other: its up is the
  # press, which says it woke the device.
  output.setLen(0)
  discard state.applyNamedInput(evGpio, %*{"pin": 9, "label": "BOOT", "level": 0, "action": "down", "wake": true},
    eoDriver, at(5000), output)
  doAssert output.kinds == @["gpio:down"] and output[0].payload["wake"].getBool()
  discard state.applyNamedInput(evGpio, %*{"pin": 9, "label": "BOOT", "level": 1, "action": "up"},
    eoDriver, at(5050), output)
  state.tick(at(5050 + ButtonDoublePressMs + 1), output)
  doAssert output.kinds == @["gpio:down", "gpio:up", "button:press"], $output.kinds
  doAssert output[2].payload["wake"].getBool() and output[2].payload["role"].getStr() == "primary"
  # A label nobody knows has no role.
  output.setLen(0)
  discard state.applyNamedInput(evGpio, %*{"pin": 20, "label": "Zork", "level": 0}, eoDriver, at(9000), output)
  doAssert output.kinds == @["gpio:down"] and output[^1].payload["role"].getStr() == ""

block test_a_long_press_comes_at_the_hold:
  var state = initInputState(config(800, 480))
  var output: seq[InputDelivery]
  # A host busy the whole hold (an ESP32 in a refresh): the edge's own time
  # decides, so the long press comes first, then the up it was before, and
  # once.
  discard state.applyNamedInput(evGpio, %*{"pin": 4, "label": "RIGHT", "level": 0}, eoDriver, at(0), output)
  discard state.applyNamedInput(evGpio, %*{"pin": 4, "label": "RIGHT", "level": 1}, eoDriver, at(1300), output)
  doAssert output.kinds == @["gpio:down", "button:longPress", "gpio:up"], $output.kinds
  doAssert output[1].payload["durationMs"].getInt() == 1300 and output[2].payload["durationMs"].getInt() == 1300
  output.setLen(0)
  state.tick(at(3000), output)
  doAssert output.len == 0 and state.buttonsBusy == 0
  # Let go just short of it: a press, never a long press.
  discard state.applyNamedInput(evGpio, %*{"pin": 4, "label": "RIGHT", "level": 0}, eoDriver, at(5000), output)
  state.tick(at(5000 + ButtonLongPressMs - 1), output)
  discard state.applyNamedInput(evGpio, %*{"pin": 4, "label": "RIGHT", "level": 1}, eoDriver,
    at(5000 + ButtonLongPressMs - 1), output)
  state.tick(at(7000), output)
  doAssert output.kinds == @["gpio:down", "gpio:up", "button:press"], $output.kinds
  # A key the frame takes at the hold (the voice key): left to its up, which
  # comes claimed and makes nothing; unclaimed, the long press then.
  output.setLen(0)
  state.bound = proc (pin: int, label, role, action: string): bool = label == "OK" and action == "longPress"
  discard state.applyNamedInput(evGpio, %*{"pin": 18, "label": "OK", "level": 0}, eoDriver, at(8000), output)
  state.tick(at(9500), output)
  discard state.applyNamedInput(evGpio, %*{"pin": 18, "label": "OK", "level": 1, "claimed": true}, eoDriver,
    at(9600), output)
  state.tick(at(11000), output)
  doAssert output.kinds == @["gpio:down", "gpio:up"], $output.kinds
  output.setLen(0)
  discard state.applyNamedInput(evGpio, %*{"pin": 18, "label": "OK", "level": 0}, eoDriver, at(12000), output)
  state.tick(at(13500), output)
  discard state.applyNamedInput(evGpio, %*{"pin": 18, "label": "OK", "level": 1}, eoDriver, at(13600), output)
  doAssert output.kinds == @["gpio:down", "gpio:up", "button:longPress"], $output.kinds

block test_a_host_that_sleeps_between_ticks_wakes_for_a_hold:
  # The ESP32's idle wait sleeps a second at a time unless something is to
  # come (embedded_main.nim fos_nim_next_async_ms_impl): whoever holds the
  # key or the pointer, its longPress is on time, and a hold that has had it
  # wakes nobody again.
  type Edge = tuple[name: string, payload: JsonNode]
  proc lateness(origin: EventOrigin, down: Edge, phase: int): int =
    var state = initInputState(config(800, 480))
    var output: seq[InputDelivery]
    var now = 0
    var nextSlice = phase
    var wakes = 0
    discard state.applyNamedInput(down.name, down.payload, origin, at(0), output)
    result = -1
    while now < 10_000:
      now = if state.waitsOnTime: min(now + 50, nextSlice) else: nextSlice
      if now == nextSlice:
        nextSlice += 1000
      inc wakes
      output.setLen(0)
      state.tick(at(now), output)
      for d in output:
        if d.name == evLongPress or d.payload{"action"}.getStr() == "longPress":
          doAssert result < 0 # once
          result = now - (if d.name == evLongPress: GestureLongPressMs else: ButtonLongPressMs)
    doAssert not state.waitsOnTime and wakes < 40
  for phase in [1, 130, 499, 501, 999]:
    for origin in [eoHttpWrite, eoCloud, eoSystem, eoDriver]:
      let key = lateness(origin, (evGpio, %*{"pin": 4, "label": "OK", "action": "down"}), phase)
      let mouse = lateness(origin, (evPointerDown, %*{"x": 16000, "y": 16000, "pointerId": 0,
        "pointerType": "mouse", "button": 0, "buttons": 1}), phase)
      doAssert key in 0..50 and mouse in 0..50, $(phase, origin, key, mouse)
  # A tap in its double-press window is waited for, a mouse that is dragged
  # and a key whose second press is held are not.
  var state = initInputState(config(800, 480))
  var output: seq[InputDelivery]
  doAssert not state.waitsOnTime
  state.bound = proc (pin: int, label, role, action: string): bool = action == "doublePress"
  discard state.applyNamedInput(evGpio, %*{"pin": 6, "label": "B", "action": "down"}, eoHttpWrite, at(0), output)
  discard state.applyNamedInput(evGpio, %*{"pin": 6, "label": "B", "action": "up"}, eoHttpWrite, at(80), output)
  doAssert state.waitsOnTime
  discard state.applyNamedInput(evGpio, %*{"pin": 6, "label": "B", "action": "down"}, eoHttpWrite, at(200), output)
  doAssert not state.waitsOnTime
  discard state.applyNamedInput(evGpio, %*{"pin": 6, "label": "B", "action": "up"}, eoHttpWrite, at(260), output)
  state.applyDriverInput(abs(1, 8000, 8000), eoDriver, at(1000), output)
  state.applyDriverInput(down(1, 0), eoDriver, at(1000), output)
  doAssert state.waitsOnTime
  state.applyDriverInput(abs(1, 16000, 8000), eoDriver, at(1040), output)
  doAssert not state.waitsOnTime

block test_a_tap_is_a_press_at_its_up:
  # No rule binds a double press of the key: its up is the press, at once,
  # and two quick taps are two presses (the same digit twice on a
  # calculator, two steps of next).
  var state = initInputState(config(800, 480))
  var output: seq[InputDelivery]
  discard state.applyNamedInput(evGpio, %*{"pin": 6, "label": "B", "action": "down"}, eoDriver, at(0), output)
  discard state.applyNamedInput(evGpio, %*{"pin": 6, "label": "B", "action": "up"}, eoDriver, at(80), output)
  doAssert output.kinds == @["gpio:down", "gpio:up", "button:press"], $output.kinds
  doAssert output[2].payload["durationMs"].getInt() == 80 and state.buttonsBusy == 0
  output.setLen(0)
  discard state.applyNamedInput(evGpio, %*{"pin": 6, "label": "B", "action": "down"}, eoDriver, at(150), output)
  discard state.applyNamedInput(evGpio, %*{"pin": 6, "label": "B", "action": "up"}, eoDriver, at(200), output)
  doAssert output.kinds == @["gpio:down", "gpio:up", "button:press"], $output.kinds

block test_a_tap_waits_for_a_second_one_where_a_rule_binds_one:
  var state = initInputState(config(800, 480))
  state.bound = proc (pin: int, label, role, action: string): bool = label == "B" and action == "doublePress"
  var output: seq[InputDelivery]
  discard state.applyNamedInput(evGpio, %*{"pin": 6, "label": "B", "action": "down"}, eoDriver, at(0), output)
  discard state.applyNamedInput(evGpio, %*{"pin": 6, "label": "B", "action": "up"}, eoDriver, at(80), output)
  doAssert output.kinds == @["gpio:down", "gpio:up"] and output[1].payload["durationMs"].getInt() == 80
  # Still in its window: nothing yet, and the host must keep ticking.
  output.setLen(0)
  state.tick(at(80 + ButtonDoublePressMs), output)
  doAssert output.len == 0 and state.buttonsHeld == 0 and state.buttonsBusy == 1
  state.tick(at(80 + ButtonDoublePressMs + 1), output)
  doAssert output.kinds == @["button:press"] and output[0].payload["durationMs"].getInt() == 80
  doAssert state.buttonsBusy == 0
  # A second down inside the window: the pair is one doublePress, no press.
  output.setLen(0)
  discard state.applyNamedInput(evGpio, %*{"pin": 6, "label": "B", "action": "down"}, eoDriver, at(1000), output)
  discard state.applyNamedInput(evGpio, %*{"pin": 6, "label": "B", "action": "up"}, eoDriver, at(1050), output)
  discard state.applyNamedInput(evGpio, %*{"pin": 6, "label": "B", "action": "down"}, eoDriver, at(1200), output)
  discard state.applyNamedInput(evGpio, %*{"pin": 6, "label": "B", "action": "up"}, eoDriver, at(1250), output)
  state.tick(at(3000), output)
  doAssert output.kinds == @["gpio:down", "gpio:up", "gpio:down", "button:doublePress", "gpio:up"], $output.kinds

block test_a_third_press_is_waited_for_only_where_a_rule_binds_one:
  # Only a key whose `triplePress` a rule binds (event_loop.nim asks the
  # maps) holds its pair back: the second down is no doublePress yet, a third
  # down inside the window after the second up is the triplePress, and a
  # window that closes makes the pair the doublePress, late. A key bound
  # twice and not three times is as fast as before (the test above).
  var state = initInputState(config(800, 480))
  state.bound = proc (pin: int, label, role, action: string): bool =
    (label == "AI" and action == "triplePress") or (label == "UP" and action == "doublePress")
  var output: seq[InputDelivery]
  proc edge(state: var InputState, label, action: string, ms: int, output: var seq[InputDelivery]) =
    discard state.applyNamedInput(evGpio, %*{"pin": 4, "label": label, "action": action}, eoDriver, at(ms), output)
  # Three taps: down, up, down (no doublePress), up, down = triplePress, up.
  state.edge("AI", "down", 0, output)
  state.edge("AI", "up", 60, output)
  state.edge("AI", "down", 200, output)
  state.edge("AI", "up", 260, output)
  doAssert output.kinds == @["gpio:down", "gpio:up", "gpio:down", "gpio:up"], $output.kinds
  doAssert state.buttonsBusy == 1
  state.edge("AI", "down", 400, output)
  state.edge("AI", "up", 460, output)
  state.tick(at(3000), output)
  doAssert output.kinds == @["gpio:down", "gpio:up", "gpio:down", "gpio:up", "gpio:down", "button:triplePress",
    "gpio:up"], $output.kinds
  doAssert output[5].payload["role"].getStr() == "primary" and state.buttonsBusy == 0
  # Two taps and the window closes: the doublePress, once it has.
  output.setLen(0)
  state.edge("AI", "down", 5000, output)
  state.edge("AI", "up", 5060, output)
  state.edge("AI", "down", 5200, output)
  state.edge("AI", "up", 5260, output)
  state.tick(at(5260 + ButtonDoublePressMs), output)
  doAssert output.kinds == @["gpio:down", "gpio:up", "gpio:down", "gpio:up"], $output.kinds
  state.tick(at(5260 + ButtonDoublePressMs + 1), output)
  doAssert output.kinds[^1] == "button:doublePress" and state.buttonsBusy == 0, $output.kinds
  # The second press held: no third comes after a hold, so its up decides
  # the doublePress (never a longPress).
  output.setLen(0)
  state.edge("AI", "down", 8000, output)
  state.edge("AI", "up", 8060, output)
  state.edge("AI", "down", 8200, output)
  state.edge("AI", "up", 8200 + ButtonLongPressMs + 500, output)
  doAssert output.kinds == @["gpio:down", "gpio:up", "gpio:down", "gpio:up", "button:doublePress"], $output.kinds
  # A fourth tap starts over: one press of its own.
  output.setLen(0)
  for (action, ms) in [("down", 12000), ("up", 12050), ("down", 12150), ("up", 12200), ("down", 12300),
                       ("up", 12350), ("down", 12450), ("up", 12500)]:
    state.edge("AI", action, ms, output)
  state.tick(at(13000), output)
  doAssert output.kinds.filterIt(it.startsWith("button")) == @["button:triplePress", "button:press"], $output.kinds
  # A key a rule binds twice and not three times: the doublePress at the
  # second down, and the third down starts over.
  output.setLen(0)
  for (action, ms) in [("down", 20000), ("up", 20050), ("down", 20150), ("up", 20200), ("down", 20300),
                       ("up", 20350)]:
    state.edge("UP", action, ms, output)
  doAssert output.kinds[3] == "button:doublePress", $output.kinds
  state.tick(at(21000), output)
  doAssert output.kinds.filterIt(it.startsWith("button")) == @["button:doublePress", "button:press"], $output.kinds

block test_two_keys_held_together_are_back_only_before_a_hold:
  # docs/buttons.md: on a frame whose map binds Back by role, a second key
  # down with the first is the Back key; a second key down after the first
  # has been held a long press (the voice key, listening) is a key of its own.
  var state = initInputState(config(800, 480))
  state.bound = proc (pin: int, label, role, action: string): bool =
    (role == "back" and pin == -1 and action == "press") or (label == "REFRESH" and action == "longPress")
  var output: seq[InputDelivery]
  proc edge(state: var InputState, pin: int, label: string, level, ms: int, output: var seq[InputDelivery]) =
    discard state.applyNamedInput(evGpio, %*{"pin": pin, "label": label, "level": level}, eoDriver, at(ms), output)
  state.edge(3, "REFRESH", 0, 0, output)
  state.edge(4, "LEFT", 0, 1500, output)
  state.edge(4, "LEFT", 1, 1600, output)
  doAssert output.kinds == @["gpio:down", "gpio:down", "gpio:up", "button:press"], $output.kinds
  doAssert output[3].payload["label"].getStr() == "LEFT"
  output.setLen(0)
  state.edge(3, "REFRESH", 1, 3000, output)
  doAssert output.kinds == @["gpio:up", "button:longPress"], $output.kinds

block test_a_finger_delivered_late_says_when_it_moved:
  # A box let go glides by the finger's speed over its last moves
  # (ui/glide.nim). An ESP32 hands the glass's reports over between renders,
  # so a flick comes in one go after a render: each press, move and release
  # says when the glass saw it (`atMs`), and one with no stamp when it was
  # taken. Read at delivery, a flick was no speed and never glided (cloud-w
  # and the SenseCAP, 2026-12-02).
  var state = initInputState(config(800, 480))
  var output: seq[InputDelivery]
  let base = t0.ticks div 1_000_000
  discard state.applyNamedInput(evPointerDown, %*{"x": 16000, "y": 16000, "pointerId": 1,
    "pointerType": "touch", "button": 0, "buttons": 1, "atMs": base + 1000}, eoDriver, at(1900), output)
  for i in 1 .. 3:
    discard state.applyNamedInput(evPointerMove, %*{"x": 16000, "y": 16000 - 1000 * i, "pointerId": 1,
      "pointerType": "touch", "buttons": 1, "atMs": base + 1000 + 16 * i}, eoDriver, at(1900), output)
  discard state.applyNamedInput(evPointerUp, %*{"x": 16000, "y": 13000, "pointerId": 1,
    "pointerType": "touch", "button": 0, "buttons": 0, "atMs": base + 1056}, eoDriver, at(1900), output)
  var stamps: seq[int]
  for d in output:
    if d.name in [evPointerDown, evPointerMove, evPointerUp]:
      stamps.add d.payload["atMs"].getInt() - base
  doAssert stamps == @[1000, 1016, 1032, 1048, 1056], $stamps
  # A producer with no stamp (the preview, a request): when the frame took it.
  output.setLen(0)
  discard state.applyNamedInput(evPointerMove, %*{"x": 100, "y": 100, "pointerId": 2,
    "pointerType": "mouse", "buttons": 0}, eoHttpWrite, at(2500), output)
  doAssert output[0].payload["atMs"].getInt() - base == 2500

block test_someone_elses_press_is_delivered_as_said:
  # HTTP, the cloud, a schedule or a scene: no line moved, nothing to time.
  var state = initInputState(config(800, 480))
  var output: seq[InputDelivery]
  doAssert state.applyNamedInput(evButton, %*{"label": "A"}, eoHttpWrite, at(0), output)
  doAssert output.kinds == @["button:press"] and output[0].payload["role"].getStr() == "primary"
  output.setLen(0)
  discard state.applyNamedInput(evButton, %*{"label": "A", "action": "longPress", "durationMs": 1200}, eoCloud, at(0), output)
  doAssert output.kinds == @["button:longPress"] and output[0].payload["durationMs"].getInt() == 1200
  doAssert state.buttonsBusy == 0
  # A `gpio` that names no edge moved no line: nothing.
  output.setLen(0)
  doAssert state.applyNamedInput(evGpio, %*{"label": "A"}, eoHttpWrite, at(0), output)
  doAssert output.len == 0 and state.buttonsBusy == 0

block test_a_stamped_edge_is_timed_by_its_stamp:
  # The ESP32 drains its button queue between renders: a down and its up made
  # during a 30 s refresh arrive together, half a minute old, each saying
  # when the button task saw it. The hold is theirs.
  var state = initInputState(config(800, 480))
  var output: seq[InputDelivery]
  let base = t0.ticks div 1_000_000
  discard state.applyNamedInput(evGpio, %*{"pin": 6, "label": "B", "level": 0, "action": "down",
    "atMs": base + 1000}, eoDriver, at(31000), output)
  doAssert output.kinds == @["gpio:down"] and output[0].payload["atMs"].getInt() == base + 1000
  output.setLen(0)
  discard state.applyNamedInput(evGpio, %*{"pin": 6, "label": "B", "level": 1, "action": "up",
    "atMs": base + 1200}, eoDriver, at(31000), output)
  # Its up is the press, not a long one: 200 ms by the stamps, not 30 s.
  doAssert output.kinds == @["gpio:up", "button:press"] and output[0].payload["durationMs"].getInt() == 200
  doAssert output[1].payload["atMs"].getInt() == base + 1000
  doAssert state.buttonsBusy == 0
  # One stamp for both edges, read a part of a millisecond apart: the up comes
  # out before its down, and that is a hold of 0, not one of no length.
  proc fine(ms, us: int): MonoTime = t0 + initDuration(nanoseconds = (base + ms) * 1_000_000 + us * 1000 - t0.ticks)
  output.setLen(0)
  for (level, now) in [(0, fine(2000, 900)), (1, fine(2001, 100))]:
    discard state.applyNamedInput(evGpio, %*{"pin": 6, "label": "B", "level": level, "atMs": base + 2000}, eoDriver,
      now, output)
  doAssert output.kinds == @["gpio:down", "gpio:up", "button:press"]
  doAssert output[1].payload["durationMs"].getInt(-1) == 0 and output[2].payload["durationMs"].getInt(-1) == 0

block test_a_stamped_touch_is_timed_by_its_stamps:
  # The ESP32 hands the glass's reports over between renders: a press that
  # started a 1.2 s render is followed by its release only after it. The
  # hold is the 120 ms between their stamps, so it is a tap; unstamped, it
  # would be a long press.
  var state = initInputState(config(800, 480))
  var output: seq[InputDelivery]
  let base = t0.ticks div 1_000_000
  discard state.applyNamedInput(evPointerDown, %*{"x": 8000, "y": 8000, "pointerId": 1,
    "pointerType": "touch", "button": 0, "buttons": 1, "atMs": base + 1000}, eoDriver, at(1000), output)
  state.tick(at(1000), output)
  doAssert output.names == @[evPointerDown]
  output.setLen(0)
  discard state.applyNamedInput(evPointerUp, %*{"x": 8000, "y": 8000, "pointerId": 1,
    "pointerType": "touch", "button": 0, "buttons": 0, "atMs": base + 1120}, eoDriver, at(2200), output)
  doAssert output.names == @[evPointerUp, evTap]
  # A second tap 200 ms after the first one's stamp, delivered as late: a doubleTap.
  output.setLen(0)
  discard state.applyNamedInput(evPointerDown, %*{"x": 8000, "y": 8000, "pointerId": 1,
    "pointerType": "touch", "button": 0, "buttons": 1, "atMs": base + 1320}, eoDriver, at(3400), output)
  discard state.applyNamedInput(evPointerUp, %*{"x": 8000, "y": 8000, "pointerId": 1,
    "pointerType": "touch", "button": 0, "buttons": 0, "atMs": base + 1400}, eoDriver, at(3400), output)
  doAssert output.names == @[evPointerDown, evPointerUp, evTap, evDoubleTap]
  # Held 1200 ms by its stamps: a long press, however soon it is delivered.
  output.setLen(0)
  discard state.applyNamedInput(evPointerDown, %*{"x": 8000, "y": 8000, "pointerId": 1,
    "pointerType": "touch", "button": 0, "buttons": 1, "atMs": base + 5000}, eoDriver, at(7000), output)
  discard state.applyNamedInput(evPointerUp, %*{"x": 8000, "y": 8000, "pointerId": 1,
    "pointerType": "touch", "button": 0, "buttons": 0, "atMs": base + 6200}, eoDriver, at(7000), output)
  doAssert output.names == @[evPointerDown, evPointerUp, evLongPress]
  doAssert output[2].payload["durationMs"].getInt() == 1200
  # Held 400 ms: under half a second, a tap (`tapMs` is `longPressMs`).
  output.setLen(0)
  discard state.applyNamedInput(evPointerDown, %*{"x": 8000, "y": 8000, "pointerId": 1,
    "pointerType": "touch", "button": 0, "buttons": 1, "atMs": base + 8000}, eoDriver, at(9000), output)
  discard state.applyNamedInput(evPointerUp, %*{"x": 8000, "y": 8000, "pointerId": 1,
    "pointerType": "touch", "button": 0, "buttons": 0, "atMs": base + 8400}, eoDriver, at(9000), output)
  doAssert output.names == @[evPointerDown, evPointerUp, evTap]

block test_a_press_at_an_edge_is_the_frames_swipe_or_the_scenes_press:
  # A touch that goes down within GestureEdgePx of an edge is held back until
  # it is a swipe away from that edge (the frame's: the scene hears none of
  # it, so a slider under the finger stays put) or not (the scene's, late).
  var state = initInputState(config(800, 480))
  var output: seq[InputDelivery]
  proc wire(px, size: int): int = (px * 32768 + size div 2) div size
  proc touch(state: var InputState, name: string, x, y, at: int, output: var seq[InputDelivery],
             pointerType = "touch") =
    let buttons = if name == evPointerUp: 0 else: 1
    discard state.applyNamedInput(name, %*{"x": wire(x, 800), "y": wire(y, 480), "pointerId": 1,
      "pointerType": pointerType, "button": 0, "buttons": buttons}, eoDriver, t0 + initDuration(milliseconds = at), output)
  # From the right edge, to the left: an edgeSwipe and nothing else.
  state.touch(evPointerDown, 792, 240, 0, output)
  doAssert output.len == 0, "held: " & $output.names
  state.touch(evPointerMove, 770, 242, 30, output)
  doAssert output.len == 0, "still held inside the swipe distance"
  state.touch(evPointerMove, 700, 250, 60, output)
  doAssert output.len == 0, "92 px of 800: not yet a fifth of the screen across"
  state.touch(evPointerMove, 620, 250, 90, output)
  doAssert output.names == @[evEdgeSwipe], $output.names
  doAssert output[0].payload["edge"].getStr() == "right"
  doAssert output[0].payload["direction"].getStr() == "left"
  doAssert output[0].payload["startX"].getInt() == 792
  output.setLen(0)
  state.touch(evPointerMove, 600, 255, 100, output)
  state.touch(evPointerUp, 590, 255, 120, output)
  doAssert output.len == 0, "the rest of that touch is the frame's: " & $output.names
  # A tap at the left edge: the scene's, delivered at the release.
  state.touch(evPointerDown, 6, 300, 1000, output)
  doAssert output.len == 0
  state.touch(evPointerUp, 7, 300, 1080, output)
  doAssert output.names == @[evPointerDown, evPointerUp, evTap], $output.names
  doAssert output[0].payload["x"].getInt() == 6
  output.setLen(0)
  # Along the left edge: a drag that started there, the scene's from the move
  # that showed it, and a plain swipe at the end.
  state.touch(evPointerDown, 5, 100, 2000, output)
  state.touch(evPointerMove, 8, 200, 2050, output)
  doAssert output.names == @[evPointerDown, evPointerMove], $output.names
  output.setLen(0)
  state.touch(evPointerUp, 8, 220, 2100, output)
  doAssert output.names == @[evPointerUp, evSwipe], $output.names
  doAssert output[1].payload["direction"].getStr() == "down"
  output.setLen(0)
  # Held still at the bottom edge: the scene's long press, its down first.
  state.touch(evPointerDown, 400, 475, 3000, output)
  state.tick(t0 + initDuration(milliseconds = 3000 + GestureLongPressMs), output)
  doAssert output.names == @[evPointerDown, evLongPress], $output.names
  output.setLen(0)
  state.touch(evPointerUp, 400, 475, 3000 + GestureLongPressMs + 100, output)
  doAssert output.names == @[evPointerUp], $output.names
  output.setLen(0)
  # A mouse at an edge is a mouse: nothing held.
  state.touch(evPointerDown, 2, 240, 5000, output, pointerType = "mouse")
  doAssert output.names == @[evPointerDown], $output.names
  state.touch(evPointerUp, 2, 240, 5050, output, pointerType = "mouse")
  output.setLen(0)
  # A held edge press that is cancelled: the scene never heard it, so no cancel.
  state.touch(evPointerDown, 400, 3, 6000, output)
  discard state.applyNamedInput(evPointerCancel, %*{"pointerId": 1, "pointerType": "touch"}, eoDriver,
    t0 + initDuration(milliseconds = 6010), output)
  doAssert output.len == 0, $output.names
  # In a corner, the nearer edge: 3 px from the top, 10 from the left.
  state.touch(evPointerDown, 10, 3, 7000, output)
  state.touch(evPointerMove, 12, 110, 7050, output)
  doAssert output.names == @[evEdgeSwipe] and output[0].payload["edge"].getStr() == "top" and
    output[0].payload["direction"].getStr() == "down", $output.names
  state.touch(evPointerUp, 12, 110, 7100, output)

block test_an_edge_swipe_is_quick_and_long:
  # A stroke drawn near an edge is the scene's: an edge swipe goes a fifth of
  # the screen across that edge (GestureEdgeSwipePercent) within
  # GestureEdgeSwipeMs of going down. Slow drawing near the top of a drawing
  # scene opened the settings on the reTerminal E1003 (2026-11-30).
  doAssert edgeSwipePx("top", 800, 480) == 96 and edgeSwipePx("left", 800, 480) == 160
  doAssert edgeSwipePx("top", 200, 200) == GestureSwipeMinPx, "never under swipeMinPx"
  var state = initInputState(config(800, 480))
  var output: seq[InputDelivery]
  proc wire(px, size: int): int = (px * 32768 + size div 2) div size
  let t0Ms = int(t0.ticks div 1_000_000)
  proc touch(state: var InputState, name: string, x, y, at: int, output: var seq[InputDelivery],
             seen = -1, deliveredAt = -1) =
    ## `seen`: the glass's own stamp (`atMs`), -1 for none; `deliveredAt`
    ## when the dispatcher gets it (else `at`).
    let buttons = if name == evPointerUp: 0 else: 1
    let payload = %*{"x": wire(x, 800), "y": wire(y, 480), "pointerId": 1,
      "pointerType": "touch", "button": 0, "buttons": buttons}
    if seen >= 0:
      payload["atMs"] = %(t0Ms + seen)
    discard state.applyNamedInput(name, payload, eoDriver,
      t0 + initDuration(milliseconds = (if deliveredAt >= 0: deliveredAt else: at)), output)
  # Slowly down from the top: held while it might still be one, the scene's
  # once too slow, its press first and the stroke from there.
  state.touch(evPointerDown, 400, 5, 0, output)
  state.touch(evPointerMove, 400, 30, 150, output)
  doAssert output.len == 0, "held: " & $output.names
  state.touch(evPointerMove, 400, 60, GestureEdgeSwipeMs + 50, output)
  doAssert output.names == @[evPointerDown, evPointerMove], $output.names
  doAssert output[0].payload["y"].getInt() < GestureEdgePx, "the press where it went down"
  output.setLen(0)
  state.touch(evPointerMove, 400, 200, GestureEdgeSwipeMs + 300, output)
  doAssert output.names == @[evPointerMove], "far, but long after: " & $output.names
  output.setLen(0)
  state.touch(evPointerUp, 400, 200, GestureEdgeSwipeMs + 400, output)
  doAssert evEdgeSwipe notin output.names, $output.names
  output.setLen(0)
  # Far enough, but too late: the scene's.
  state.touch(evPointerDown, 400, 5, 1000, output)
  state.touch(evPointerMove, 400, 150, 1000 + GestureEdgeSwipeMs + 1, output)
  doAssert output.names == @[evPointerDown, evPointerMove], $output.names
  state.touch(evPointerUp, 400, 150, 1500, output)
  output.setLen(0)
  # Quick but short (a flick near the top): held, then the scene's tap-less press.
  state.touch(evPointerDown, 400, 5, 2000, output)
  state.touch(evPointerMove, 400, 70, 2060, output)
  doAssert output.len == 0, "65 px of 480 is no fifth: still held"
  state.touch(evPointerUp, 400, 70, 2100, output)
  doAssert output.names == @[evPointerDown, evPointerUp, evSwipe], $output.names
  output.setLen(0)
  # A quick swipe the frame was too busy to read at once (an ESP32 drains its
  # touch queue after a render): timed by its stamps, it is a swipe.
  state.touch(evPointerDown, 400, 5, 3000, output, seen = 3000, deliveredAt = 4500)
  state.touch(evPointerMove, 400, 50, 3060, output, seen = 3060, deliveredAt = 4500)
  state.touch(evPointerMove, 400, 120, 3120, output, seen = 3120, deliveredAt = 4500)
  doAssert output.names == @[evEdgeSwipe], $output.names
  state.touch(evPointerUp, 400, 120, 3150, output, seen = 3150, deliveredAt = 4500)
  output.setLen(0)
  # The same swipe from a firmware that stamps only its downs and ups: its
  # moves cannot say when, and are not held to the time.
  state.touch(evPointerDown, 400, 5, 5000, output, seen = 5000, deliveredAt = 6500)
  state.touch(evPointerMove, 400, 120, 6500, output)
  doAssert output.names == @[evEdgeSwipe], $output.names
  state.touch(evPointerUp, 400, 120, 6500, output, seen = 5150, deliveredAt = 6500)

block test_a_press_on_the_keyboard_on_the_screen_is_a_key:
  # A JSX field's keyboard reaches the screen's edges (the SenseCAP
  # Indicator's 480 px: its outer keys are half in the edge band). A press on
  # its sides is never held for an edge swipe (its bottom edge is: below), and a finger that rolls while it lands
  # and lifts still types the key it lifts on.
  var state = initInputState(config(480, 480))
  state.keyboardAt = proc (x, y: int): bool = y >= 270
  var output: seq[InputDelivery]
  proc wire(px: int): int = (px * 32768 + 240) div 480
  proc touch(state: var InputState, name: string, x, y, at: int, output: var seq[InputDelivery]) =
    let buttons = if name == evPointerUp: 0 else: 1
    discard state.applyNamedInput(name, %*{"x": wire(x), "y": wire(y), "pointerId": 1,
      "pointerType": "touch", "button": 0, "buttons": buttons}, eoDriver, t0 + initDuration(milliseconds = at), output)
  # The rightmost key, moved left further than an edge swipe goes: the key,
  # lit as it went down, and typed where the finger lifted.
  state.touch(evPointerDown, 470, 300, 0, output)
  doAssert output.names == @[evPointerDown], "not held: " & $output.names
  state.touch(evPointerMove, 410, 302, 40, output)
  doAssert output.names == @[evPointerDown, evPointerMove], $output.names
  output.setLen(0)
  state.touch(evPointerUp, 410, 302, 80, output)
  doAssert output.names == @[evPointerUp, evTap], $output.names
  doAssert output[1].payload["x"].getInt() == 410
  output.setLen(0)
  # The leftmost one, rolled past the tap's slop: still a tap.
  state.touch(evPointerDown, 5, 400, 1000, output)
  state.touch(evPointerMove, 30, 400, 1040, output)
  state.touch(evPointerUp, 30, 400, 1080, output)
  doAssert output.names == @[evPointerDown, evPointerMove, evPointerUp, evTap], $output.names
  output.setLen(0)
  # Off the keyboard before it lifts: no key, a swipe.
  state.touch(evPointerDown, 240, 300, 2000, output)
  state.touch(evPointerUp, 240, 200, 2080, output)
  doAssert output.names == @[evPointerDown, evPointerUp, evSwipe], $output.names
  output.setLen(0)
  # Above the keyboard the right edge is the frame's as ever.
  state.touch(evPointerDown, 470, 100, 3000, output)
  state.touch(evPointerMove, 360, 102, 3040, output)
  doAssert output.names == @[evEdgeSwipe], $output.names
  state.touch(evPointerUp, 360, 102, 3080, output)
  output.setLen(0)
  # Its bottom edge is the frame's too: a swipe up from it over the keys.
  state.touch(evPointerDown, 240, 475, 4000, output)
  doAssert output.names.len == 0, "held: " & $output.names
  state.touch(evPointerMove, 242, 370, 4040, output)
  doAssert output.names == @[evEdgeSwipe] and output[0].payload["edge"].getStr() == "bottom", $output.names
  state.touch(evPointerUp, 242, 370, 4080, output)
  output.setLen(0)
  # A key on the bottom row in the band, tapped: held until the lift, then
  # the key as ever.
  state.touch(evPointerDown, 240, 475, 5000, output)
  state.touch(evPointerUp, 240, 475, 5060, output)
  doAssert output.names == @[evPointerDown, evPointerUp, evTap], $output.names
  output.setLen(0)
  # The space bar dragged along the edge: the scene's drag, from where it went down.
  state.touch(evPointerDown, 240, 475, 6000, output)
  state.touch(evPointerMove, 300, 474, 6040, output)
  doAssert output.names == @[evPointerDown, evPointerMove], $output.names
  state.touch(evPointerUp, 300, 474, 6080, output)

block test_on_a_round_screen_an_edge_swipe_starts_at_the_rim:
  # The HyperPixel 2.1" Round shows and reads only the circle inside its
  # square (panel_shape.nim), so its edges are the rim's, each named for the
  # quarter of the circle it is in.
  proc wire(px: int): int = (px * 32768 + 240) div 480
  proc touch(state: var InputState, name: string, x, y, at: int, output: var seq[InputDelivery]) =
    let buttons = if name == evPointerUp: 0 else: 1
    discard state.applyNamedInput(name, %*{"x": wire(x), "y": wire(y), "pointerId": 1,
      "pointerType": "touch", "button": 0, "buttons": buttons}, eoDriver, t0 + initDuration(milliseconds = at), output)
  var round = config(480, 480)
  round.device = "pimoroni.hyperpixel2r"
  var state = initInputState(round)
  var output: seq[InputDelivery]
  # Low on the rim, left of the middle: 12 px in from the rim, 59 px above the
  # square's bottom. Up from there is the bottom edge's swipe.
  state.touch(evPointerDown, 100, 420, 0, output)
  doAssert output.len == 0, "held: " & $output.names
  state.touch(evPointerMove, 104, 310, 50, output)
  doAssert output.names == @[evEdgeSwipe] and output[0].payload["edge"].getStr() == "bottom" and
    output[0].payload["direction"].getStr() == "up", $output.names
  state.touch(evPointerUp, 104, 300, 80, output)
  output.setLen(0)
  # On the rim at the right, inward: the right edge's.
  state.touch(evPointerDown, 470, 260, 1000, output)
  state.touch(evPointerMove, 360, 262, 1050, output)
  doAssert output.names == @[evEdgeSwipe] and output[0].payload["edge"].getStr() == "right" and
    output[0].payload["direction"].getStr() == "left", $output.names
  state.touch(evPointerUp, 360, 262, 1080, output)
  output.setLen(0)
  # Further in than GestureEdgePx from the rim: the scene's at once.
  state.touch(evPointerDown, 240, 440, 2000, output)
  doAssert output.names == @[evPointerDown], $output.names
  state.touch(evPointerUp, 240, 440, 2050, output)
  output.setLen(0)
  # The same low spot on a square screen is nowhere near an edge.
  var square = initInputState(config(480, 480))
  square.touch(evPointerDown, 100, 420, 3000, output)
  doAssert output.names == @[evPointerDown], $output.names

block test_the_corpus:
  # docs/event-fixtures.json `inputState`: the cases every host answers alike.
  const fixturesPath = currentSourcePath().parentDir / ".." / ".." / ".." / ".." / "docs" / "event-fixtures.json"
  let fixtures = parseFile(fixturesPath)
  let base = t0.ticks div 1_000_000

  proc subsetOf(expected, actual: JsonNode): bool =
    for key, value in expected.pairs:
      if not actual.hasKey(key) or actual[key] != value:
        return false
    true

  var ran = 0
  for c in fixtures["inputState"]["cases"]:
    # `rotate`: the frame turned (a key's direction turns with it);
    # `doubleLabels` / `tripleLabels`: the keys a rule binds twice or three
    # times; `holdLabels`: the keys the frame takes at the hold;
    # `backByRole`: a rule binds a `back` press by role (two keys held
    # together are the Back key).
    var state = initInputState(config(800, 480, c{"rotate"}.getInt()))
    var doubleLabels: seq[string]
    for label in c{"doubleLabels"}.getElems():
      doubleLabels.add(label.getStr())
    let backByRole = c{"backByRole"}.getBool()
    var tripleLabels: seq[string]
    for label in c{"tripleLabels"}.getElems():
      tripleLabels.add(label.getStr())
    var holdLabels: seq[string]
    for label in c{"holdLabels"}.getElems():
      holdLabels.add(label.getStr())
    state.bound = proc (pin: int, label, role, action: string): bool =
      case action
      of "triplePress": label in tripleLabels
      of "doublePress": label in doubleLabels
      of "press": backByRole and role == "back" and pin == -1
      else: label in holdLabels
    for step in c["steps"]:
      var output: seq[InputDelivery]
      let now = at(step["at"].getInt())
      if step{"tick"}.getBool():
        state.tick(now, output)
      else:
        var payload = copy(step["send"]["payload"])
        if payload.hasKey("atMs"):
          payload["atMs"] = %(payload["atMs"].getInt() + base)
        let origin = parseEnum[EventOrigin](step["send"]{"origin"}.getStr("driver"))
        doAssert state.applyNamedInput(step["send"]["event"].getStr(), payload, origin, now, output)
      let expected = step["delivered"]
      doAssert output.len == expected.len, c["name"].getStr() & " at " & $step["at"] & ": delivered " &
        $output.len & " events, expected " & $expected.len & ": " & $output.names
      for index, want in expected.elems:
        doAssert output[index].name == want["event"].getStr(), c["name"].getStr() & " at " & $step["at"]
        var got = output[index].payload
        var wantPayload = copy(want["payload"])
        if wantPayload.hasKey("atMs"):
          wantPayload["atMs"] = %(wantPayload["atMs"].getInt() + base)
        doAssert subsetOf(wantPayload, got), c["name"].getStr() & " at " & $step["at"] & " [" & $index &
          "]: got " & $got & ", expected " & $wantPayload
    inc ran
  doAssert ran >= 10

echo "input state ok"

block a_devices_values_mean_what_its_json_meant:
  # The ESP32's touch, keys and Bluetooth hand the dispatcher values
  # (input_event.nim, frameos_nim.h `fos_input_t`), no longer the JSON they
  # wrote: every one means to a scene exactly what that JSON did. The JSON
  # here is the producers' old text, which embedded/esp32/main/tests/
  # test_fos_input.c pins the relay to.
  let w = PointerWireMax
  let nowMs = getMonoTime().ticks div 1_000_000
  let cases: seq[(InputEvent, string, string)] = @[
    (InputEvent(id: eiPointerDown, flags: {ifPosition, ifStamped}, pointerType: 1, action: -1, pointerId: 1,
      buttons: 1, x: int32(w div 4), y: int32(w div 2), atMs: nowMs), "pointerDown",
      """{"x":""" & $(w div 4) & ""","y":""" & $(w div 2) & ""","pointerId":1,"pointerType":"touch","button":0,"buttons":1,"atMs":""" & $nowMs & "}"),
    (InputEvent(id: eiPointerMove, flags: {ifPosition, ifStamped}, pointerType: 1, action: -1, pointerId: 1,
      buttons: 1, x: int32(w div 2), y: int32(w div 2), atMs: nowMs, trail: @[int32(w div 3), int32(w div 2)]),
      "pointerMove", """{"x":""" & $(w div 2) & ""","y":""" & $(w div 2) & ""","pointerId":1,"pointerType":"touch","buttons":1,"atMs":""" & $nowMs &
      ""","points":[""" & $(w div 3) & "," & $(w div 2) & "]}"),
    (InputEvent(id: eiPointerUp, flags: {ifPosition, ifStamped}, pointerType: 1, action: -1, pointerId: 1,
      x: int32(w div 2), y: int32(w div 2), atMs: nowMs), "pointerUp",
      """{"x":""" & $(w div 2) & ""","y":""" & $(w div 2) & ""","pointerId":1,"pointerType":"touch","button":0,"buttons":0,"atMs":""" & $nowMs & "}"),
    (InputEvent(id: eiPointerMove, flags: {ifRelative}, action: -1, buttons: 1, x: 3, y: -4), "pointerMove",
      """{"pointerId":0,"pointerType":"mouse","movementX":3,"movementY":-4,"buttons":1}"""),
    (InputEvent(id: eiPointerDown, flags: {ifStamped}, action: -1, button: 1, buttons: 2, atMs: nowMs), "pointerDown",
      """{"pointerId":0,"pointerType":"mouse","button":1,"buttons":2,"atMs":""" & $nowMs & "}"),
    (InputEvent(id: eiWheel, action: -1, x: 0, y: -1), "wheel", """{"deltaX":0,"deltaY":-1}"""),
    (InputEvent(id: eiPointerCancel, action: -1), "pointerCancel", """{"pointerId":0,"pointerType":"mouse"}"""),
    (InputEvent(id: eiKeyDown, action: -1, code: 42), "keyDown", """{"linuxCode":42}"""),
    (InputEvent(id: eiKeyDown, action: -1, code: 30), "keyDown", """{"linuxCode":30}"""),
    (InputEvent(id: eiKeyDown, flags: {ifRepeat}, action: -1, code: 30), "keyDown", """{"linuxCode":30,"repeat":true}"""),
    (InputEvent(id: eiKeyUp, action: -1, code: 30), "keyUp", """{"linuxCode":30}"""),
    (InputEvent(id: eiKeyUp, action: -1, code: 42), "keyUp", """{"linuxCode":42}"""),
    (InputEvent(id: eiGpio, flags: {ifLevel, ifStamped, ifWake}, action: 0, code: 5, atMs: nowMs, label: "A"), "gpio",
      """{"pin":5,"label":"A","level":0,"action":"down","wake":true,"atMs":""" & $nowMs & "}"),
    (InputEvent(id: eiGpio, flags: {ifLevel, ifStamped}, action: 1, code: 5, atMs: nowMs, label: "A"), "gpio",
      """{"pin":5,"label":"A","level":1,"action":"up","atMs":""" & $nowMs & "}"),
    (InputEvent(id: eiGpio, flags: {ifLevel, ifStamped, ifClaimed}, action: 0, code: 6, atMs: nowMs, label: "B",
      role: "primary"), "gpio",
      """{"pin":6,"label":"B","role":"primary","level":0,"action":"down","claimed":true,"atMs":""" & $nowMs & "}"),
    (InputEvent(id: eiGpio, flags: {ifLevel, ifStamped, ifClaimed}, action: 1, code: 6, atMs: nowMs, label: "B",
      role: "primary"), "gpio",
      """{"pin":6,"label":"B","role":"primary","level":1,"action":"up","claimed":true,"atMs":""" & $nowMs & "}"),
    (InputEvent(id: eiButton, action: 0, code: 7, label: "NEXT", role: "next"), "button",
      """{"pin":7,"label":"NEXT","role":"next","action":"press"}"""),
  ]
  var typed = initInputState(config(800, 480))
  var made: seq[string]
  var named = initInputState(config(800, 480))
  let now = getMonoTime()
  for (event, name, json) in cases:
    var fromValues, fromJson: seq[InputDelivery]
    typed.applyInput(event, eoDriver, now, fromValues)
    discard named.applyNamedInput(name, parseJson(json), eoDriver, now, fromJson)
    made.add fromValues.names
    doAssert fromValues.len == fromJson.len, name & " " & json & ": " & $fromValues.names & " vs " & $fromJson.names
    for i in 0 ..< fromValues.len:
      doAssert fromValues[i].name == fromJson[i].name and fromValues[i].payload == fromJson[i].payload,
        name & " " & json & ": " & fromValues[i].name & " " & $fromValues[i].payload & " vs " &
        fromJson[i].name & " " & $fromJson[i].payload
  # Not a run of nothings: a press, a swipe, keys and text, the keys' edges.
  for wanted in ["pointerDown", "pointerMove", "pointerUp", "swipe", "wheel", "keyDown", "textInput", "keyUp",
                 "gpio", "button"]:
    doAssert wanted in made, wanted & " " & $made
