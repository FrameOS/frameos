## The status screen (system/apps/statusScreen) where the system runtime
## cannot be made: this test is built with a heap for it that holds no
## context (the .nims beside it). The app never starts, the render fails and
## goes on failing, and nothing is left half made: what the firmware then
## shows is its lines of text (fos_status_screen.c, by fos_client.c
## show_plain_status and show_portal_screen). The screens themselves are
## test_status_screen.nim's.

import std/[json, os, strutils, unittest]
import pixie
import frameos/types
import frameos/panel_shape
import frameos/js_runtime/runtime
import embedded/embedded_scene

doAssert SystemJsHeapBytes == 16384, "built without its .nims"

var lines: seq[JsonNode]
var logger = Logger(enabled: true)
logger.log = proc(payload: JsonNode) = lines.add(payload)
logger.enable = proc() = logger.enabled = true
logger.disable = proc() = logger.enabled = false

let frameConfig = FrameConfig(name: "kitchen", mode: "embedded", width: 480, height: 480, device: "embedded",
  rotate: 0, scalingMode: "cover", settings: %*{}, saveAssets: %*false,
  assetsPath: getTempDir() / "frameos-status-test")
logger.frameConfig = frameConfig
hostStatusScreen(frameConfig, logger)
boardPanelFormat = 1

proc why(): string =
  ## What the render raised: "" when it drew.
  try:
    discard renderStatusInto(newImage(480, 480))
  except ValueError as e:
    result = e.msg

suite "the status screen with no system runtime":
  test "the render fails, and goes on failing without trying":
    setStatusInfo(StatusInfo(name: "frame", panel: "LCD", setupOnScreen: true))
    let first = why()
    check first.len > 0
    echo "    raised: ", first
    check systemContextsForTest() == 0
    check statusAppGivenUp()
    check not statusScreenTapped(100, 400)
    lines.setLen(0)
    check why() == "the status screen's app does not draw it"
    check lines.len == 0

  test "the hotspot's screen too, and its passphrase is in no line":
    setPortalScreen("FrameOS-1A2B", "abcdefghjk", "192.168.4.1")
    lines.setLen(0)
    check why().len > 0
    clearPortalScreen()
    check not statusAppGivenUp()
    for line in lines: check "abcdefghjk" notin $line
    check systemContextsForTest() == 0

  test "a scene shown, and the next status screen tries again":
    statusScreenGone()
    check not statusAppGivenUp()
    check why().len > 0 and why() == "the status screen's app does not draw it"
    statusScreenGone()
