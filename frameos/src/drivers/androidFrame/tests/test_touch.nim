## The app's touch lines (MainActivity.sendTouch), read by the driver: one
## finger per line with the id the app gave it, and `c` for all of them.

import std/options

import ../touch

proc parsed(line: string): Touch =
  let parsed = parseTouch(line)
  doAssert parsed.isSome, "no touch in: " & line
  parsed.get

block test_a_line_with_an_id_is_that_finger:
  let t = parsed("d 3 120 200")
  doAssert t.kind == 'd'
  doAssert t.pointerId == 3
  doAssert t.x == 120 and t.y == 200

block test_two_fingers_are_two_pointers:
  doAssert parsed("d 0 10 10").pointerId != parsed("d 1 20 20").pointerId

block test_an_app_without_ids_is_finger_zero:
  let t = parsed("m 120 200")
  doAssert t.kind == 'm'
  doAssert t.pointerId == 0 and t.x == 120 and t.y == 200

block test_cancel_lets_every_finger_go:
  doAssert parsed("c").kind == 'c'

block test_a_finger_past_the_panel_is_the_last_one:
  doAssert parsed("u 99 1 2").pointerId == MaxFinger

block test_gravity_is_no_touch:
  doAssert parseTouch("g -12 34 1000").isNone

block test_a_broken_line_is_no_touch:
  doAssert parseTouch("").isNone
  doAssert parseTouch("d").isNone
  doAssert parseTouch("d x 2 3").isNone
  doAssert parseTouch("z 1 2 3").isNone
