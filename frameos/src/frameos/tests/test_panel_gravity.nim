## panel_gravity.nim: the latest gravity a panel driver read, packed into one
## word so a scene reads one sample, and the runtime's fallback
## (`readAccelerometer`) where no host reader is set.

import std/[math, unittest]
import ../panel_gravity
import ../js_runtime/app_runtime

suite "the panel's gravity":
  test "no reading is no accelerometer":
    var x, y, z: float
    check not readAccelerometer(x, y, z)

  test "a reading comes back along the same axes, in g":
    setPanelGravity(0.0, 1.0, 0.0)          # standing upright
    var x, y, z: float
    check readAccelerometer(x, y, z)
    check abs(x) < 0.002 and abs(y - 1.0) < 0.002 and abs(z) < 0.002

    setPanelGravity(-0.25, 0.5, -0.75)
    check readAccelerometer(x, y, z)
    check abs(x + 0.25) < 0.002 and abs(y - 0.5) < 0.002 and abs(z + 0.75) < 0.002

  test "thousandths of g are clamped to what 16 bits hold":
    setPanelGravity(40.0, -40.0, 100.0)
    var x, y, z: float
    check readAccelerometer(x, y, z)
    check abs(y + 32.767) < 0.002
