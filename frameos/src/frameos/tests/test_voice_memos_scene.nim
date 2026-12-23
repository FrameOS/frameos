## The Voice memos sample (repo/scenes/samples/Voice memos) at the frame's
## render scales: its rows and buttons grow with the scale the owner sets, and
## stay on the panel. FRAMEOS_MEMOS_SHOTS=<dir> writes each picture there.

import std/[json, os, strutils, times, unittest]
import pixie
import ../interpreter
import ../scene_rhythm
import ../types
import ../js_runtime/app_runtime
import ../ui/events
import ../ui/layout
import ./repo_scenes

const Samples = currentSourcePath().parentDir() / ".." / ".." / ".." / ".." / "repo" / "scenes" / "samples"

const RecordMemo = "export function recordMemo(o: RecordOptions, started: boolean): Take {\n"

let assets = getTempDir() / "frameos-memos-scene-" & $epochTime().int
var clock = 1000.0

proc wav(seconds: int): string =
  proc le(n, bytes: int): string =
    for i in 0 ..< bytes: result.add char((n shr (8 * i)) and 0xff)
  let size = seconds * 16000
  "RIFF" & le(36 + size, 4) & "WAVEfmt " & le(16, 4) & le(1, 2) & le(1, 2) & le(8000, 4) & le(16000, 4) & le(2, 2) &
    le(16, 2) & "data" & le(size, 4) & newString(size)

proc run(width, height: int, scale: float, state: JsonNode, name: string): tuple[image: Image, regions: seq[UiRegion]] =
  var scene = repoScenes(Samples / "Voice memos" / "scenes.json")[0]
  let id = "memos/" & name
  scene["id"] = %id
  # A frame with a microphone and a speaker.
  for file, text in scene["apps"].pairs:
    let source = text["sources"]["sound.ts"].getStr()
    text["sources"]["sound.ts"] = %source.replace("if (previewed(app)) return { ok: false, why: 'preview' }",
      "if (app) return { ok: true, why: '' }").replace("if (previewed(app)) return { ok: false, why: 'preview', muted }",
      "if (app) return { ok: true, why: '', muted }").replace(RecordMemo,
      RecordMemo & "  return { state: 'recording', seconds: 42, level: 0.5, error: '', to: '', live: true }\n")
  setUploadedInterpretedScenes(parseInterpretedScenes($(%*[scene])))
  resetInterpretedScenes()
  let config = FrameConfig(name: "memos", mode: "rpios", device: "framebuffer", width: width, height: height,
    rotate: 0, scalingMode: "cover", settings: %*{}, saveAssets: %*false, assetsPath: assets, renderScale: scale)
  let logger = Logger(frameConfig: config, enabled: true)
  logger.log = proc(payload: JsonNode) =
    if "error" in payload{"event"}.getStr(): echo payload
  let frame = init(id.SceneId, config, logger, state)
  for i in 0 .. 1:
    clock += 1
    rhythmClockOverride = clock
    result.image = render(frame, ExecutionContext(scene: frame, event: "render", payload: %*{},
      image: newImage(width, height), hasImage: true, loopIndex: 0, loopKey: ".", nextSleep: -1))
  for node in 0 .. 64:
    let target = uiTarget(id, node, create = false)
    if not target.isNil: result.regions.add target.regions
  let shots = getEnv("FRAMEOS_MEMOS_SHOTS")
  if shots.len > 0:
    createDir(shots)
    result.image.writeFile(shots / name & ".png")

let Recording = %*{"taking": {"at": int(epochTime() * 1000) - 42000, "file": "memo 2026-12-19 19-00-00.wav", "max": 300}}

proc rowHeight(regions: seq[UiRegion], width: float32, scale: float): float =
  ## A memo's row on the panel, in its pixels: the first wide thing to press.
  for r in regions:
    if r.handlers[ueClick] > 0 and r.w * scale.float32 > width * 0.7:
      return r.h * scale

suite "the Voice memos scene":
  setup:
    rhythmCanvasGeneration = nil
    removeDir(assets)
    createDir(assets / "recordings")
    for (name, seconds) in [("memo 2026-12-19 18-04-12", 42), ("memo 2026-12-19 09-30-00", 7),
        ("memo 2026-12-18 21-15-03", 95), ("memo 2026-12-14 07-00-00", 12), ("memo 2026-12-13 08-00-00", 5)]:
      writeFile(assets / "recordings" / name & ".wav", wav(seconds))
  teardown:
    rhythmClockOverride = 0
    removeDir(assets)

  test "it grows with the frame's scale, on a panel 480 across too":
    let one = run(480, 800, 1, %*{}, "list-1").regions.rowHeight(480, 1)
    check one > 40
    for (scale, name) in [(1.25, "list-125"), (1.5, "list-15"), (2.0, "list-2")]:
      checkpoint name
      check abs(run(480, 800, scale, %*{}, name).regions.rowHeight(480, scale) / one - scale) < 0.06
    # As large as there is room for, past that.
    check run(480, 800, 3, %*{}, "list-3").regions.rowHeight(480, 3) / one > 2
    # A small panel's scene is small, as before.
    check run(240, 240, 1, %*{}, "list-small").regions.rowHeight(240, 1) < one * 0.7

  test "nothing to press leaves the panel at any scale":
    for (w, h) in [(480, 800), (800, 480), (480, 480)]:
      for scale in [1.0, 1.25, 1.5, 2.0, 3.0]:
        for show in ["list", "newest", "recording"]:
          let name = show & "-" & $w & "x" & $h & "-" & $scale
          checkpoint name
          for r in run(w, h, scale, if show == "recording": Recording else: %*{"show": show}, name).regions:
            if r.handlers[ueClick] > 0 and r.scroller == 0:
              checkpoint $(r.x, r.y, r.w, r.h)
              check r.x >= 0 and r.y >= 0
              check (r.x + r.w) * scale.float32 <= w.float32 + 1 and (r.y + r.h) * scale.float32 <= h.float32 + 1
