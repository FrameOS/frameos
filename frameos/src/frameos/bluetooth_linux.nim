## Bluetooth keyboards and mice on a Linux frame, for the frame page
## (system/sceneSettings, docs/scene-settings.md "The frame page"): the Pi's
## twin of the ESP32's main/fos_bt.c, behind the same facts and the same
## actions, so the page is one page. BlueZ does the radio, the pairing and the
## bonds (bluetooth/fos_bluez.c, over the system bus); the kernel makes each
## keyboard and mouse an input device, which the evdev driver opens as it
## comes (drivers/evdev): what is typed reaches the scene the way a USB
## keyboard's keys do, and a mouse moves the cursor a USB mouse moves.
##
## The switch is the adapter's Powered. What the owner set last is kept in
## `state/bluetooth` and set again at every start, because BlueZ powers an
## adapter on by itself when it starts (AutoEnable); a frame whose owner never
## touched it keeps what its system does.
##
## Threads: everything on the bus runs on this module's worker, which the
## runner's hooks hand jobs and whose facts they read, as values under
## `btLock`. It sleeps on its channel while nothing shows the page and nothing
## is being paired, and reads BlueZ once a second while something does.

import std/[json, locks, os, strutils, times]
from std/posix import ENODEV, ENOENT, ECONNREFUSED
import frameos/channels
import frameos/events_gen

const bluezDir = currentSourcePath().parentDir / "bluetooth"
{.passC: "-I" & bluezDir.}
{.compile: "bluetooth/fos_bluez.c".}
{.passL: "-ldl".} # dlopen before glibc 2.34

const
  PairSeconds* = 60.0 ## the window Pair opens, as the ESP32's FOS_BT_PAIR_SECONDS
  FoundMax* = 6       ## new devices listed while pairing, as the ESP32 lists
  ReadEverySeconds = 1.0
  PowerRetrySeconds = 120.0
    ## How long a start keeps setting the saved switch while BlueZ is not up
    ## yet: bluetoothd and FrameOS start side by side.
  KindKeyboard* = 1
  KindMouse* = 2
  KindInput* = 4

var bluetoothStatePath* = "./state/bluetooth"
  ## The switch as the frame page left it ("on", "off"): under state/, the
  ## frame's own and no plane's, as the ESP32 keeps its in NVS.

# ------------------------------------------------------------------ the C

type
  CDevice {.importc: "fos_bluez_device_t", header: "fos_bluez.h", bycopy.} = object
    address: array[18, char]
    name: array[64, char]
    icon: array[24, char]
    device_class: uint32
    appearance: uint16
    hid_service, paired, trusted, connected, heard: uint8
    rssi: int16

  CState {.importc: "fos_bluez_state_t", header: "fos_bluez.h", bycopy.} = object
    adapter, powered, discovering, blocked: uint8
    count: cint
    devices: array[64, CDevice]

proc fos_bluez_kinds(device: ptr CDevice): cint {.importc, header: "fos_bluez.h".}
proc fos_bluez_address_ok(address: cstring): bool {.importc, header: "fos_bluez.h".}
proc fos_bluez_read(state: ptr CState): cint {.importc, header: "fos_bluez.h".}
proc fos_bluez_set_powered(on: bool): cint {.importc, header: "fos_bluez.h".}
proc fos_bluez_discover(on: bool): cint {.importc, header: "fos_bluez.h".}
proc fos_bluez_pair(address: cstring): cint {.importc, header: "fos_bluez.h".}
proc fos_bluez_forget(address: cstring): cint {.importc, header: "fos_bluez.h".}
proc fos_bluez_pump(waitUs: uint64): cint {.importc, header: "fos_bluez.h".}
proc fos_bluez_pairing(): cstring {.importc, header: "fos_bluez.h".}
proc fos_bluez_pair_result(note: cstring, cap: csize_t): cint {.importc, header: "fos_bluez.h".}
proc fos_bluez_error(): cstring {.importc, header: "fos_bluez.h".}

proc text(chars: openArray[char]): string =
  for c in chars:
    if c == '\0':
      break
    result.add c

proc deviceKinds*(icon = "", deviceClass = 0'u32, appearance = 0'u16, hidService = false): int =
  ## What BlueZ's properties say a device is (fos_bluez_kinds): KindKeyboard,
  ## KindMouse, KindInput.
  var device: CDevice
  for i, c in icon:
    if i >= device.icon.len - 1:
      break
    device.icon[i] = c
  device.device_class = deviceClass
  device.appearance = appearance
  device.hid_service = if hidService: 1 else: 0
  fos_bluez_kinds(addr device).int

proc addressOk*(address: string): bool =
  ## "aa:bb:cc:dd:ee:ff", as the page names a device.
  address.len == 17 and fos_bluez_address_ok(address.cstring)

# ------------------------------------------------------------------ the facts

type
  BtSeen* = object
    ## One device of the adapter, as BlueZ said.
    address*, name*: string
    kinds*: int ## KindKeyboard, KindMouse, KindInput
    paired*, connected*, heard*: bool

  BtDevice* = object
    address*, name*: string
    keyboard*, mouse*: bool
    connected*: bool  ## a paired one: linked now
    connecting*: bool ## a found one: the one being paired

  BtFacts* = object
    ## What the worker last read, as values.
    present*: bool ## BlueZ answers, with an adapter
    on*: bool      ## the adapter is powered
    pairing*: bool ## the window Pair opened is open
    devices*: seq[BtDevice]
    found*: seq[BtDevice]
    note*: string  ## what the last ask could not do

proc seenOf(device: CDevice): BtSeen =
  var copy = device
  BtSeen(address: text(device.address).toUpperAscii(), name: text(device.name),
    kinds: fos_bluez_kinds(addr copy).int, paired: device.paired != 0,
    connected: device.connected != 0, heard: device.heard != 0)

proc listed*(seen: openArray[BtSeen], order: var seq[string], connecting: string,
    pairing: bool): tuple[devices, found: seq[BtDevice]] =
  ## The page's two lists: every paired keyboard and mouse (any human
  ## interface device; a paired phone or speaker is not the page's), and
  ## while pairing the new ones heard, in the order they were first heard so
  ## a Pair button stays where the finger is, the one being paired kept.
  ## `order` collects the addresses heard while the window is open.
  for device in seen:
    if (device.kinds and KindInput) == 0:
      continue
    let item = BtDevice(address: device.address, name: device.name,
      keyboard: (device.kinds and KindKeyboard) != 0, mouse: (device.kinds and KindMouse) != 0)
    if device.paired:
      var paired = item
      paired.connected = device.connected
      result.devices.add paired
    elif pairing and (device.heard or device.address == connecting) and device.address notin order:
      order.add device.address
  if not pairing:
    return
  for address in order:
    if result.found.len >= FoundMax:
      break
    for device in seen:
      if device.address == address and not device.paired and (device.kinds and KindInput) != 0 and
          (device.heard or device.address == connecting):
        result.found.add BtDevice(address: device.address, name: device.name,
          keyboard: (device.kinds and KindKeyboard) != 0, mouse: (device.kinds and KindMouse) != 0,
          connecting: device.address == connecting)
        break

proc bluetoothJson*(facts: BtFacts): JsonNode =
  ## The frame page's `bluetooth` (docs/scene-settings.md "The frame page"),
  ## the ESP32's shape: nil where there is no Bluetooth to show (no BlueZ,
  ## no adapter), so the page has no section.
  if not facts.present:
    return nil
  var devices = newJArray()
  for device in facts.devices:
    devices.add %*{"address": device.address, "name": device.name, "keyboard": device.keyboard,
      "mouse": device.mouse, "connected": device.connected}
  result = %*{"on": facts.on, "ready": facts.on, "pairing": facts.pairing, "devices": devices}
  if facts.pairing:
    var found = newJArray()
    for device in facts.found:
      found.add %*{"address": device.address, "name": device.name, "keyboard": device.keyboard,
        "mouse": device.mouse, "connecting": device.connecting}
    result["found"] = found

# ------------------------------------------------------------------ the worker

type
  BtJobKind = enum bjRead, bjOpen, bjClose, bjPower, bjPair, bjStop, bjConnect, bjForget
  BtJob = object
    kind: BtJobKind
    on: bool
    address: string

var
  btLock: Lock
  published: BtFacts
  publishedOnce = false
  jobs: Channel[BtJob]
  worker: Thread[void]
  workerStarted = false ## the runner's

initLock(btLock)

proc readSavedSwitch*(): int =
  ## The switch as the page left it: 1 on, 0 off, -1 never set here.
  try:
    case readFile(bluetoothStatePath).strip()
    of "on": return 1
    of "off": return 0
    else: discard
  except CatchableError:
    discard
  -1

proc saveSwitch(on: bool) =
  try:
    createDir(parentDir(bluetoothStatePath))
    writeFile(bluetoothStatePath, if on: "on\n" else: "off\n")
  except CatchableError as error:
    log(%*{"event": "settings:frame:bluetooth:error", "origin": "panel", "error": error.msg})

proc failure(): string = $fos_bluez_error()

proc workerLoop() {.thread.} =
  {.cast(gcsafe).}:
    var
      state = create(CState)
      pageOpen = false
      pairUntil = 0.0
      order: seq[string]
      names: seq[(string, string)] ## address → name, for a note
      note = ""
      pairingWith = "" ## the address of the pairing under way, for its note
      wantPower = readSavedSwitch() ## the saved switch, until set
      powerUntil = epochTime() + PowerRetrySeconds
      nextPowerTry = 0.0
      nextRead = 0.0
      last: BtFacts
      first = true

    proc nameOf(address: string): string =
      for (a, n) in names:
        if a == address and n.len > 0:
          return n
      address

    while true:
      let
        now = epochTime()
        pairingNow = ($fos_bluez_pairing()).len > 0
        busy = pageOpen or pairUntil > 0 or pairingNow or (wantPower >= 0 and now < powerUntil)
      var
        job: BtJob
        got = false
      if busy:
        (got, job) = jobs.tryRecv()
      else:
        job = jobs.recv()
        got = true

      if got:
        nextRead = 0
        case job.kind
        of bjRead: discard
        of bjOpen: pageOpen = true
        of bjClose:
          pageOpen = false
          note = ""
          # Leaving the page closes the window, as nothing shows what is heard.
          if pairUntil > 0:
            discard fos_bluez_discover(false)
            pairUntil = 0
        of bjPower:
          wantPower = if job.on: 1 else: 0
          powerUntil = epochTime() + PowerRetrySeconds
          nextPowerTry = 0
        of bjPair:
          note = ""
          order.setLen(0)
          if fos_bluez_discover(true) < 0:
            note = "Could not look for keyboards and mice: " & failure()
          else:
            pairUntil = epochTime() + PairSeconds
        of bjStop:
          if pairUntil > 0:
            discard fos_bluez_discover(false)
          pairUntil = 0
        of bjConnect:
          note = ""
          if fos_bluez_pair(job.address.cstring) < 0:
            note = "Could not pair with \xe2\x80\x9c" & nameOf(job.address) & "\xe2\x80\x9d: " & failure()
          else:
            pairingWith = job.address
            # The minute starts again from the pick, as on the ESP32.
            if pairUntil > 0:
              pairUntil = epochTime() + PairSeconds
          log(%*{"event": "settings:frame:bluetooth", "origin": "panel", "pair": job.address})
        of bjForget:
          note = ""
          if fos_bluez_forget(job.address.cstring) < 0:
            note = "Could not forget \xe2\x80\x9c" & nameOf(job.address) & "\xe2\x80\x9d: " & failure()
          log(%*{"event": "settings:frame:bluetooth", "origin": "panel", "forget": job.address})

      # The saved switch, set once BlueZ has the adapter (it may start after
      # FrameOS, and powers the adapter on by itself when it does).
      if wantPower >= 0 and epochTime() >= nextPowerTry:
        if epochTime() >= powerUntil:
          wantPower = -1
        else:
          let r = fos_bluez_set_powered(wantPower == 1)
          if r >= 0:
            log(%*{"event": "settings:frame:bluetooth", "on": wantPower == 1})
            wantPower = -1
            nextRead = 0
          elif r in [-ENODEV, -ENOENT, -ECONNREFUSED]: # no adapter yet, or no BlueZ
            nextPowerTry = epochTime() + 2.0
          else:
            if pageOpen:
              note = "Could not turn Bluetooth " & (if wantPower == 1: "on" else: "off") & ": " & failure()
            log(%*{"event": "settings:frame:bluetooth:error", "on": wantPower == 1, "error": failure()})
            wantPower = -1
            nextRead = 0

      # The pairing's replies, and a wait for them while something shows.
      let stillBusy = pageOpen or pairUntil > 0 or ($fos_bluez_pairing()).len > 0 or wantPower >= 0
      let pumped = fos_bluez_pump(if stillBusy and not got: 250_000'u64 else: 0'u64)
      if pumped < 0 and stillBusy and not got:
        sleep(250) # no bus: nothing to wait on
      if pumped == 1:
        var buffer: array[128, char]
        let ended = fos_bluez_pair_result(cast[cstring](addr buffer[0]), csize_t(buffer.len))
        let words = text(buffer)
        if ended < 0:
          note = "Could not pair with \xe2\x80\x9c" & nameOf(pairingWith) & "\xe2\x80\x9d: " &
            (if words.len > 0: words else: "no answer")
        log(%*{"event": "settings:frame:bluetooth", "paired": ended > 0, "address": pairingWith, "error": words})
        nextRead = 0

      if pairUntil > 0 and epochTime() >= pairUntil:
        discard fos_bluez_discover(false)
        pairUntil = 0
        nextRead = 0

      if epochTime() >= nextRead:
        nextRead = epochTime() + ReadEverySeconds
        var facts: BtFacts
        if fos_bluez_read(state) >= 0 and state.adapter != 0:
          var seen: seq[BtSeen]
          for i in 0 ..< min(state.count.int, state.devices.len):
            let one = seenOf(state.devices[i])
            seen.add one
            if one.name.len > 0:
              var known = false
              for entry in names.mitems:
                if entry[0] == one.address:
                  entry[1] = one.name
                  known = true
              if not known:
                names.add (one.address, one.name)
          let lists = listed(seen, order, ($fos_bluez_pairing()).toUpperAscii(), pairUntil > 0)
          facts = BtFacts(present: true, on: state.powered != 0 and state.blocked == 0,
            pairing: pairUntil > 0, devices: lists.devices, found: lists.found)
        facts.note = note
        if first or facts != last:
          first = false
          last = facts
          withLock btLock:
            published = facts
            publishedOnce = true
          if pageOpen:
            sendEvent(evRender, newJObject(), eoSystem)

proc queue(job: sink BtJob) =
  if not workerStarted:
    jobs.open()
    createThread(worker, workerLoop)
    workerStarted = true
  jobs.send(job)

# ------------------------------------------------------------------ the hooks' side

proc bluetoothFacts*(): JsonNode =
  ## The page's `bluetooth`, as the worker last read it: nil before the first
  ## read and where there is none.
  var facts: BtFacts
  withLock btLock:
    if not publishedOnce:
      return nil
    facts = published
  bluetoothJson(facts)

proc bluetoothNote*(): string =
  withLock btLock:
    result = published.note

proc bluetoothPageOpen*(open: bool) =
  ## The frame page came up (its facts read now and once a second) or went.
  if open or workerStarted:
    queue(BtJob(kind: if open: bjOpen else: bjClose))

proc bluetoothAction*(action: string): bool =
  ## The page's Bluetooth buttons, the ESP32's words: "btPair", "btStop",
  ## "btConnect <address>", "btForget <address>". False for any other action.
  if action == "btPair":
    queue(BtJob(kind: bjPair))
  elif action == "btStop":
    queue(BtJob(kind: bjStop))
  elif action.startsWith("btConnect ") or action.startsWith("btForget "):
    let address = action.split(' ', 1)[1].strip().toUpperAscii()
    if addressOk(address):
      queue(BtJob(kind: if action.startsWith("btConnect "): bjConnect else: bjForget, address: address))
  else:
    return false
  true

proc bluetoothSetOn*(on: bool) =
  ## Save's switch: kept for the next start and set now.
  saveSwitch(on)
  queue(BtJob(kind: bjPower, on: on))

proc startBluetoothHost*() =
  ## At startup: the switch as the page last left it, set again once BlueZ
  ## has the adapter. Nothing runs on a frame whose owner never touched it
  ## until its page opens.
  if readSavedSwitch() >= 0:
    queue(BtJob(kind: bjRead))
