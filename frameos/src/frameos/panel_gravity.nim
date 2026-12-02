## The latest gravity a panel driver read, in g along the picture's axes as
## the frame shows it (docs/accelerometer.md). A host whose accelerometer lives
## outside the runtime (the Android app, docs/android-frame.md) writes it on
## its input thread and the runtime reads it on the render thread; a Pi or the
## browser preview never sets one, which is "no accelerometer".
##
## The three axes travel in one word: a reading must not mix one sample's x
## with another's y, and a driver sends fifty a second.
##
## shortcut: a driver built as a .so has its own copy of this module, so only a
## driver linked into the runtime (the Android frame's build) reaches the host.
## A .so host with an accelerometer needs a driver→host ABI hook first.

import std/[atomics, math]

const
  Valid = 1'u64 shl 48

var packed: Atomic[uint64]

proc milli(value: float): uint64 {.inline.} =
  ## Thousandths of g in 16 bits: a panel's gravity is within ±32 g.
  uint64(cast[uint16](int16(round(max(-32768.0, min(32767.0, value * 1000.0))).int)))

proc setPanelGravity*(x, y, z: float) =
  packed.store(milli(x) or (milli(y) shl 16) or (milli(z) shl 32) or Valid, moRelaxed)

proc panelGravity*(x, y, z: var float): bool =
  ## The latest reading, in g; false where no driver ever set one.
  let word = packed.load(moRelaxed)
  if (word and Valid) == 0:
    return false
  x = cast[int16](uint16(word and 0xFFFF)).float / 1000.0
  y = cast[int16](uint16((word shr 16) and 0xFFFF)).float / 1000.0
  z = cast[int16](uint16((word shr 32) and 0xFFFF)).float / 1000.0
  true
