## The Pixel art sample scene (repo/scenes/samples/Pixel art) on the panels it
## has to tell apart, run as a frame runs it. On a colour e-paper (the 13.3"
## reTerminal E1004) it asks for no canvas: the board has no room for one of
## 1.2 MB beside the panel's own, the answer was an error in the log at every
## render and a grid held to the canvas it did not get (the bench's stand-in,
## 2026-12-17). Its grid is paths, as large as there is room for, and what a
## finger or the keys paint in it shows. On an LCD the canvas stays.

import std/[json, os, strutils, unittest]
import pixie
import ../channels
import ../interpreter
import ../panel_shape
import ../scene_rhythm
import ../types
import ../utils/memory
import ./repo_scenes

const
  SamplePath = currentSourcePath().parentDir() / ".." / ".." / ".." / ".." / "repo" / "scenes" / "samples" /
    "Pixel art" / "scenes.json"
  Spectra6 = 7
  Rgb565 = 9

var problems: seq[string]

proc logger(config: FrameConfig): Logger =
  var l = Logger(frameConfig: config, enabled: true)
  l.log = proc(payload: JsonNode) =
    {.cast(gcsafe).}:
      if "error" in payload{"event"}.getStr():
        problems.add $payload
  l.enable = proc() = l.enabled = true
  l.disable = proc() = l.enabled = false
  l

var clock = 1000.0

type Shown = object
  scene: FrameScene
  width, height: int

proc show(width, height, format: int, scale: float): Shown =
  boardPanelFormat = format
  problems.setLen(0)
  setUploadedInterpretedScenes(parseInterpretedScenes($repoScenes(SamplePath)))
  resetInterpretedScenes()
  let config = FrameConfig(name: "pixels", mode: "embedded", device: "framebuffer", width: width, height: height,
    rotate: 0, scalingMode: "cover", debug: false, settings: %*{}, saveAssets: %*false, renderScale: scale,
    assetsPath: getTempDir() / "frameos-pixel-art-test")
  Shown(scene: init("pixel-art".SceneId, config, logger(config), %*{}), width: width, height: height)

proc draw(s: Shown): Image =
  clock += 1
  rhythmClockOverride = clock
  render(s.scene, ExecutionContext(scene: s.scene, event: "render", payload: %*{}, image: newImage(s.width, s.height),
    hasImage: true, loopIndex: 0, loopKey: ".", nextSleep: -1))

proc send(s: Shown, event: string, payload: JsonNode) =
  runEvent(s.scene, ExecutionContext(scene: s.scene, event: event, payload: payload, loopIndex: 0, loopKey: ".",
    nextSleep: -1))
  while eventChannel.tryRecv().dataAvailable: discard

proc tap(s: Shown, x, y: int) =
  for (event, buttons) in [("pointerDown", 1), ("pointerUp", 0)]:
    s.send(event, %*{"x": x, "y": y, "button": 0, "buttons": buttons, "pointerId": 1, "pointerType": "touch"})

proc press(s: Shown, role: string) =
  s.send("button", %*{"label": role, "role": role, "action": "press", "pin": 1})

proc changed(a, b: Image, x, y, size: int): int =
  ## Pixels of the square around (x, y) that differ.
  for j in max(0, y - size) ..< min(a.height, y + size):
    for i in max(0, x - size) ..< min(a.width, x + size):
      if a[i, j] != b[i, j]: inc result

proc gridWidth(image: Image, y: int): int =
  ## The light run across the middle: the empty grid, its lines between.
  for x in 0 ..< image.width:
    if image[x, y].r > 150: inc result

suite "Pixel art":
  setup:
    setSimulatedEmbedded(true)
  teardown:
    setSimulatedEmbedded(false)
    availableRenderBytesOverride = 0
    boardPanelFormat = 0

  test "a 13.3\" colour e-paper draws its grid without a canvas, as large as fits, and shows what is painted":
    # What such a board has for one block once its own canvas stands.
    availableRenderBytesOverride = 1_000_000
    let s = show(1200, 1600, Spectra6, 2)
    let empty = s.draw()
    check problems.len == 0
    check empty.gridWidth(440) > 800 # it was 768 with its lines, the size of the canvas

    # By a finger, in the middle of the grid.
    s.tap(610, 440)
    let tapped = s.draw()
    check changed(empty, tapped, 610, 440, 40) > 1500

    # By the frame's keys: the grid, its first row, that row's first cell.
    # Next rings the first of each, and each press changes what there is to
    # press, so each is drawn.
    var keyed: Image
    for _ in 0 ..< 3:
      s.press("next")
      discard s.draw()
      s.press("primary")
      keyed = s.draw()
    var first = 0
    while first < keyed.width and empty[first, 60].r <= 150: inc first
    check changed(tapped, keyed, first + 28, 60, 24) > 1000
    check problems.len == 0

  test "an LCD keeps the canvas, which a tap paints in place":
    availableRenderBytesOverride = 4_000_000
    let s = show(480, 480, Rgb565, 1)
    let empty = s.draw()
    s.tap(200, 150)
    check changed(empty, s.draw(), 200, 150, 14) > 100
    check problems.len == 0
