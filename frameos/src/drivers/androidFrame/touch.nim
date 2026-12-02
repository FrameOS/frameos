## The app's lines about a finger, as its window writes them: `d id x y` (down),
## `m id x y` (move), `u id x y` (up), each with the id the app gave the finger,
## and `c` (every finger up). A line with no id after the kind is an app from
## before multitouch: finger 0.
##
## Pure and tested (tests/test_touch.nim): the driver only reads the socket and
## sends what this makes of a line (frameos/driver_abi).

import std/[options, strutils]

const
  MaxFinger* = 14
    ## The app's fingers are 0..14: `pointerId` 17 + finger is 17..31, and 32
    ## would read as the next device's (`id div PointersPerDevice`,
    ## frameos/input_state.nim `cancelPointers`).

type
  Touch* = object
    kind*: char        ## 'd', 'm', 'u' or 'c'
    pointerId*: int    ## 0 for an app that sent no id
    x*, y*: int        ## panel pixels, as the app measured them

proc parseTouch*(line: string): Option[Touch] =
  let parts = line.strip().splitWhitespace()
  if parts.len == 0 or parts[0].len != 1 or parts[0][0] notin {'d', 'm', 'u', 'c'}:
    return none(Touch)
  var touch = Touch(kind: parts[0][0])
  if touch.kind == 'c':
    return some(touch)
  if parts.len < 3:
    return none(Touch)
  try:
    if parts.len >= 4:
      touch.pointerId = max(0, min(MaxFinger, parseInt(parts[1])))
      touch.x = parseInt(parts[2])
      touch.y = parseInt(parts[3])
    else:
      touch.x = parseInt(parts[1])
      touch.y = parseInt(parts[2])
  except CatchableError:
    return none(Touch)
  some(touch)
