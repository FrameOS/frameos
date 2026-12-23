import std/[json, os, strutils, unittest]
import frameos/channels
import frameos/config
import frameos/types
import frameos/frame_settings_linux
from frameos/portal import setPortalHooksForTest, resetPortalHooksForTest

# The frame page's Wi-Fi section on a Pi while its setup hotspot is on, and the
# hotspot's switch (docs/scene-settings.md "The setup hotspot"). A file of its
# own: the page's worker takes the runtime it is first started with.

let dir = getTempDir() / "frameos-frame-settings-hotspot-test"
removeDir(dir)
createDir(dir)
putEnv("FRAMEOS_CONFIG", dir / "frame.json")
putEnv("FRAMEOS_CLOUD_LINK_CODE_PENDING_PATH", dir / "state" / "cloud_link_code_pending.json")
putEnv("FRAMEOS_CLOUD_ENROLL_PENDING_PATH", dir / "state" / "cloud_enroll_pending.json")
setCurrentDir(dir)
writeFile(dir / "frame.json", $(%*{"name": "Test", "mode": "rpios", "device": "waveshare.EPD_7in5_V2",
  "width": 800, "height": 480, "frameSettingsOnScreen": true, "framePort": 8787}))

proc actions(): JsonNode =
  linuxFrameSettingsRead()["actions"]

# The made-up radio, NetworkManager's: written by the page's worker, read here.
var radioHotspot, radioJoined {.global.}: bool

proc radioRun(cmd: string): (string, int) {.gcsafe, nimcall.} =
  if "command -v nmcli" in cmd: return ("nmcli\n", 0)
  if "RUNNING general status" in cmd: return ("running\n", 0)
  if "-f DEVICE,TYPE" in cmd: return ("wlan0:wifi:connected\n", 0)
  if "ACTIVE,SSID" in cmd:
    return ((if radioHotspot: "yes:FrameOS-Setup\n" elif radioJoined: "yes:home-wifi\n" else: ""), 0)
  if "--fields SSID" in cmd: return ("home-wifi\nFrameOS-Setup\n", 0)
  if "grep '^frameos-hotspot$'" in cmd:
    return ((if radioHotspot: "frameos-hotspot\n" else: ""), 0)
  if "show --active" in cmd:
    return ((if radioHotspot: "frameos-hotspot\n" elif radioJoined: "frameos-wifi\n" else: ""), 0)
  if "connection up 'frameos-hotspot'" in cmd: radioHotspot = true
  if "connection down 'frameos-hotspot'" in cmd: radioHotspot = false
  ("", 0)

proc radioConnect(args: seq[string]): tuple[rc: int, output: string] {.gcsafe, nimcall.} =
  radioJoined = not radioHotspot and "home-wifi" in args and "right-one" in args
  (rc: if radioJoined: 0 else: 4, output: "")

proc switchedTo(): seq[string] =
  ## The scenes the worker asked for since the last look.
  while true:
    let (ok, message) = eventChannel.tryRecv()
    if not ok: break
    if message[1] == "setCurrentScene": result.add message[2]["sceneId"].getStr()

var radioFrame: FrameOS

suite "the setup hotspot from the frame page":
  test "the setup hotspot: a network picked while it is on, a join that fails, one that works, and its switch":
    # A radio of three facts: the hotspot is up, the network it is on, and
    # which password is right (docs/scene-settings.md "The setup hotspot").
    radioHotspot = true
    radioJoined = false
    setPortalHooksForTest(runHook = radioRun, nmcliConnectHook = radioConnect,
      sleepHook = proc(ms: int) {.gcsafe, nimcall.} = discard,
      autoTimeoutEnabledHook = proc(): bool {.gcsafe, nimcall.} = false)
    proc wifi(): JsonNode = linuxFrameSettingsRead(){"wifi"}
    proc until(done: proc(): bool): bool =
      for _ in 0 ..< 400:
        if done(): return true
        sleep(5)
    radioFrame = FrameOS(frameConfig: readConfig(), network: Network())
    installFrameSettingsHooks(radioFrame)
    linuxFrameSettingsAction("open")
    check until(proc(): bool = wifi(){"state"}.getStr() == "hotspot" and wifi()["networks"].len > 0)
    # The hotspot's own name is never the network the page says is the frame's.
    check wifi()["ssid"].getStr() == ""
    check %"hotspotOff" in actions().elems
    discard switchedTo()
    linuxFrameSettingsApply(%*{"wifiSsid": "home-wifi", "wifiPassword": "wrong"})
    check wifi()["asked"].getStr() == "home-wifi"
    check until(proc(): bool = linuxFrameSettingsRead(){"note"}.getStr().len > 0 and
      wifi()["state"].getStr() == "hotspot")
    check wifi()["asked"].getStr() == "home-wifi"
    check wifi()["ssid"].getStr() == ""
    check radioHotspot
    check switchedTo().len == 0 # the page stays up
    # The password alone, for the network that is still picked.
    linuxFrameSettingsApply(%*{"wifiPassword": "right-one"})
    check until(proc(): bool = wifi()["state"].getStr() == "connected")
    check wifi()["ssid"].getStr() == "home-wifi"
    check until(proc(): bool = wifi(){"asked"}.isNil)
    check not radioHotspot
    check switchedTo().len == 0
    # On from the page: the screen that tells a phone how to join.
    check until(proc(): bool = %"hotspotOn" in actions().elems)
    linuxFrameSettingsAction("hotspotOn")
    check until(proc(): bool = wifi()["state"].getStr() == "hotspot" and %"hotspotOff" in actions().elems)
    check radioHotspot
    check switchedTo() == @["system/wifiHotspot"]
    # And off: back on its network.
    linuxFrameSettingsAction("hotspotOff")
    check until(proc(): bool = not radioHotspot and %"hotspotOn" in actions().elems)
    linuxFrameSettingsAction("close")
    resetPortalHooksForTest()

removeDir(dir)
