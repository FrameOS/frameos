import std/[json, os, unittest]
import frameos/bluetooth_linux

# Bluetooth keyboards and mice on a Linux frame (bluetooth_linux.nim,
# bluetooth/fos_bluez.c): what the frame page is shown of what BlueZ says. The
# bus itself is not here: no CI box runs bluetoothd, and nothing below starts
# the worker.

proc seen(address, name: string, kinds: int, paired = false, connected = false, heard = false): BtSeen =
  BtSeen(address: address, name: name, kinds: kinds, paired: paired, connected: connected, heard: heard)

const
  Keyboard = KindKeyboard or KindInput
  Mouse = KindMouse or KindInput

suite "Bluetooth on a Linux frame":
  test "an address is six hex pairs":
    check addressOk("AA:BB:CC:00:11:ff")
    check not addressOk("AA:BB:CC:00:11")
    check not addressOk("AA:BB:CC:00:11:FF:")
    check not addressOk("AA-BB-CC-00-11-FF")
    check not addressOk("GG:BB:CC:00:11:FF")
    check not addressOk("../../../hci0/x")

  test "what a device is, from its class, its appearance, its icon or its services":
    # Class of Device: peripheral (major 5), keyboard / pointing / both.
    check deviceKinds(deviceClass = 0x000540) == Keyboard
    check deviceKinds(deviceClass = 0x002580) == Mouse
    check deviceKinds(deviceClass = 0x0005C0) == (KindKeyboard or KindMouse or KindInput)
    check deviceKinds(deviceClass = 0x000508) == KindInput     # a gamepad
    check deviceKinds(deviceClass = 0x000514) == Mouse         # a digitizer tablet
    check deviceKinds(deviceClass = 0x240414) == 0             # a loudspeaker
    # GAP Appearance (LE): 0x03c1 a keyboard, 0x03c2 a mouse, 0x03c4 a gamepad.
    check deviceKinds(appearance = 0x03C1) == Keyboard
    check deviceKinds(appearance = 0x03C2) == Mouse
    check deviceKinds(appearance = 0x03C4) == KindInput
    check deviceKinds(appearance = 0x0341) == 0                # a heart rate sensor
    # BlueZ's icon, and a device that only lists the HID service.
    check deviceKinds(icon = "input-keyboard") == Keyboard
    check deviceKinds(icon = "input-mouse") == Mouse
    check deviceKinds(icon = "input-gaming") == KindInput
    check deviceKinds(icon = "phone") == 0
    check deviceKinds(hidService = true) == KindInput

  test "the page's lists: paired input devices, then the new ones in the order heard":
    var order: seq[string]
    let devices = @[
      seen("AA:00:00:00:00:01", "K380", Keyboard, paired = true, connected = true),
      seen("AA:00:00:00:00:02", "Phone", 0, paired = true),           # paired, not the page's
      seen("AA:00:00:00:00:03", "Speaker", 0, heard = true),          # heard, no input device
      seen("AA:00:00:00:00:05", "Mouse", Mouse, heard = true),
      seen("AA:00:00:00:00:04", "", Keyboard, heard = true),
      seen("AA:00:00:00:00:06", "Old", Keyboard),                     # known, not heard now
    ]
    let closed = listed(devices, order, "", pairing = false)
    check closed.devices.len == 1
    check closed.devices[0] == BtDevice(address: "AA:00:00:00:00:01", name: "K380", keyboard: true, connected: true)
    check closed.found.len == 0
    check order.len == 0
    let open = listed(devices, order, "", pairing = true)
    check open.devices.len == 1
    check order == @["AA:00:00:00:00:05", "AA:00:00:00:00:04"]
    check open.found.len == 2
    check open.found[0].address == "AA:00:00:00:00:05" and open.found[0].mouse and not open.found[0].keyboard
    check open.found[1].name == "" and open.found[1].keyboard
    # Heard again in another order (BlueZ lists by address): a button stays
    # where it was; one gone quiet goes, the one being paired stays.
    let again = listed(@[
      seen("AA:00:00:00:00:04", "", Keyboard, heard = false),
      seen("AA:00:00:00:00:05", "Mouse", Mouse, heard = true),
      seen("AA:00:00:00:00:07", "Pad", Mouse, heard = true),
    ], order, "AA:00:00:00:00:04", pairing = true)
    check again.found.len == 3
    check again.found[0].address == "AA:00:00:00:00:05"
    check again.found[1].address == "AA:00:00:00:00:04" and again.found[1].connecting
    check again.found[2].address == "AA:00:00:00:00:07"
    # Paired now: it moves to the devices.
    let paired = listed(@[seen("AA:00:00:00:00:04", "", Keyboard, paired = true)], order, "", pairing = true)
    check paired.devices.len == 1 and paired.found.len == 0

  test "at most six new devices are listed":
    var order: seq[string]
    var devices: seq[BtSeen]
    for i in 0 ..< 9:
      devices.add seen("AA:00:00:00:00:0" & $i, "", Keyboard, heard = true)
    check listed(devices, order, "", pairing = true).found.len == FoundMax

  test "the facts the page reads, the ESP32's shape":
    check bluetoothJson(BtFacts(present: false, on: true)).isNil
    let off = bluetoothJson(BtFacts(present: true))
    check off == %*{"on": false, "ready": false, "pairing": false, "devices": []}
    let on = bluetoothJson(BtFacts(present: true, on: true, pairing: true,
      devices: @[BtDevice(address: "AA:00:00:00:00:01", name: "K380", keyboard: true, connected: true)],
      found: @[BtDevice(address: "AA:00:00:00:00:05", name: "Mouse", mouse: true, connecting: true)]))
    check on == %*{"on": true, "ready": true, "pairing": true,
      "devices": [{"address": "AA:00:00:00:00:01", "name": "K380", "keyboard": true, "mouse": false, "connected": true}],
      "found": [{"address": "AA:00:00:00:00:05", "name": "Mouse", "keyboard": false, "mouse": true, "connecting": true}]}

  test "no facts before the worker read any":
    check bluetoothFacts().isNil
    check bluetoothNote() == ""

  test "the page's other actions are not Bluetooth's":
    for action in ["open", "close", "scan", "restart", "unlink", "bt", "btPairs"]:
      check not bluetoothAction(action)

  test "the switch kept for the next start":
    let dir = getTempDir() / "frameos-bluetooth-linux-test"
    removeDir(dir)
    createDir(dir)
    bluetoothStatePath = dir / "state" / "bluetooth"
    check readSavedSwitch() == -1
    createDir(dir / "state")
    writeFile(bluetoothStatePath, "off\n")
    check readSavedSwitch() == 0
    writeFile(bluetoothStatePath, "on")
    check readSavedSwitch() == 1
    writeFile(bluetoothStatePath, "maybe")
    check readSavedSwitch() == -1
    removeDir(dir)
