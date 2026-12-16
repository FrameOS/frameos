import std/[json, os, tables, unittest]

import frameos/interpreter
import frameos/render_scale
import frameos/types

proc scenesFrom(json: string): Table[SceneId, ExportedInterpretedScene] =
  buildInterpretedScenes(parseInterpretedSceneInputs(json))

proc initScene(id: string, config: FrameConfig): InterpretedFrameScene =
  let logger = Logger(frameConfig: config, enabled: false, log: proc(payload: JsonNode) = discard)
  InterpretedFrameScene(init(id.SceneId, config, logger, %*{}))

suite "render scale":
  test "automatic, and a panel's size from its name: docs/render-scale-fixtures.json":
    let fixtures = parseJson(readFile(currentSourcePath().parentDir / ".." / ".." / ".." / ".." / "docs" /
      "render-scale-fixtures.json"))
    for fixture in fixtures["automatic"]:
      let got = autoRenderScale(fixture["width"].getInt(), fixture["height"].getInt(), fixture["device"].getStr())
      check got == fixture["scale"].getFloat()
      if got != fixture["scale"].getFloat():
        echo fixture
    for fixture in fixtures["panelInches"]:
      check abs(panelInches(fixture["device"].getStr()) - fixture["inches"].getFloat()) < 1e-9

  test "a panel's size the host knows wins over its name":
    # An ESP32 is "embedded" (its display names the panel), a plane's render "wasm".
    check autoRenderScale(1872, 1404, "embedded", 10.3) == 2.0
    check autoRenderScale(1872, 1404, "wasm", 10.3) == 2.0
    check autoRenderScale(720, 1280, "embedded", 7.0) == 1.0 # 210 ppi, but held to a 576 px layout
    check autoRenderScale(800, 480, "embedded", 7.3) == 1.0
    # 150 ppi is 1.16, but a 13.3" panel is read from across a room: 2 (600x800).
    check autoRenderScale(1200, 1600, "embedded", 13.3) == 2.0

  test "an Android frame follows Android's own display size":
    # FRAMEOS_DISPLAY_SCALE, from the app: density over 160 dpi.
    defer: displayScale = 0.0
    for (width, height, density, scale) in [
        (2560, 1600, 2.0, 2.0),   # 320 dpi, a Galaxy Tab
        (2560, 1600, 2.125, 2.0), # 340 dpi
        (2560, 1600, 2.5, 3.0),   # its owner asked for larger
        (2560, 1600, 1.0, 1.0),   # and for small
        (1920, 1200, 1.5, 2.0),
        (1280, 800, 1.0, 1.0),    # the DPF103
        (1080, 2400, 2.625, 2.0), # a phone: a layout keeps 480 px
        (2560, 1600, 0.0, 2.0)]:  # not told
      displayScale = density
      check autoRenderScale(width, height, "android.frame") == scale
      check autoRenderScale(800, 480, "waveshare.EPD_7in5_V2") == 1.0 # nobody else's
    displayScale = 2.0
    check frameRenderScale(FrameConfig(width: 2560, height: 1600, device: "android.frame")) == 2.0
    check frameRenderScale(FrameConfig(width: 2560, height: 1600, device: "android.frame", renderScale: 1.0)) == 1.0

  test "a frame's own scale, else the automatic one":
    check frameRenderScale(FrameConfig(width: 1200, height: 1600)) == 1.0 # no device: no panel
    check frameRenderScale(FrameConfig(width: 1872, height: 1404, device: "embedded")) == 1.0 # size unknown
    check frameRenderScale(FrameConfig(width: 1872, height: 1404, device: "embedded", panelInches: 10.3)) == 2.0
    check frameRenderScale(FrameConfig(width: 1872, height: 1404, device: "waveshare.EPD_10in3")) == 2.0
    check frameRenderScale(FrameConfig(width: 1872, height: 1404, device: "embedded", panelInches: 10.3,
      renderScale: 1.0)) == 1.0
    check frameRenderScale(FrameConfig(width: 3840, height: 2160, device: "framebuffer")) == 2.0
    check frameRenderScale(FrameConfig(width: 3840, height: 2160, device: "framebuffer", renderScale: 1.0)) == 1.0
    check frameRenderScale(FrameConfig(width: 1200, height: 1600, renderScale: 2.0)) == 2.0
    check frameRenderScale(FrameConfig(width: 800, height: 480, renderScale: 1.5)) == 1.5
    check frameRenderScale(FrameConfig(width: 800, height: 480, renderScale: 9.0)) == 1.0 # out of range: automatic
    check frameRenderScale(nil) == 1.0

  test "values from forms":
    check parseRenderScale(%2) == 2.0
    check parseRenderScale(%1.5) == 1.5
    check parseRenderScale(%" 1.25 ") == 1.25
    check parseRenderScale(%0) == 0.0
    check parseRenderScale(%5) == 0.0
    check parseRenderScale(%"big") == 0.0
    check parseRenderScale(newJNull()) == 0.0
    check parseRenderScale(nil) == 0.0

  test "the scene's role field, else its setting, else the frame's":
    let config = FrameConfig(width: 3840, height: 2160, device: "framebuffer")
    let scene = FrameScene(frameConfig: config, state: %*{})
    check effectiveRenderScale(scene, config) == 2.0
    scene.renderScaleSetting = 1.0
    check effectiveRenderScale(scene, config) == 1.0
    scene.renderScaleKey = "scale"
    check effectiveRenderScale(scene, config) == 1.0 # the field holds nothing yet
    scene.state["scale"] = %"3"
    check effectiveRenderScale(scene, config) == 3.0
    scene.state["scale"] = %"none"
    check effectiveRenderScale(scene, config) == 1.0
    check effectiveRenderScale(nil, config) == 2.0

  test "the role field is found by role, not by name":
    let fields = @[
      StateField(name: "scale", fieldType: "float"),
      StateField(name: "zoom", fieldType: "select", role: RenderScaleRole),
    ]
    check renderScaleFieldKey(fields) == "zoom"
    check renderScaleFieldKey(@[StateField(name: "renderScale", fieldType: "float")]) == ""

  test "lengths as a scaled app sees them":
    check scaledLength(1200, 2.0) == 600
    check scaledLength(1404, 2.25) == 624
    check scaledLength(1, 4.0) == 1
    check scaledLength(800, 1.0) == 800

  test "a scene's settings.renderScale and role field come through the interpreter":
    let exports = scenesFrom("""[
      {"id": "tests/scale-setting", "name": "a", "settings": {"execution": "interpreted", "renderScale": 1.5},
       "nodes": [], "edges": [], "fields": []},
      {"id": "tests/scale-field", "name": "b", "settings": {"execution": "interpreted"},
       "nodes": [], "edges": [],
       "fields": [{"name": "zoom", "type": "float", "value": "3", "access": "public", "role": "renderScale"}]},
      {"id": "tests/scale-none", "name": "c", "settings": {"execution": "interpreted", "renderScale": 9},
       "nodes": [], "edges": [], "fields": []}
    ]""")
    check exports["tests/scale-setting".SceneId].renderScaleSetting == 1.5
    check exports["tests/scale-field".SceneId].renderScaleKey == "zoom"
    check exports["tests/scale-none".SceneId].renderScaleSetting == 9.0 # kept; ignored where read
    setUploadedInterpretedScenes(exports)
    let config = FrameConfig(width: 3840, height: 2160, device: "framebuffer")
    check effectiveRenderScale(initScene("tests/scale-setting", config), config) == 1.5
    check effectiveRenderScale(initScene("tests/scale-none", config), config) == 2.0
    let field = initScene("tests/scale-field", config)
    check effectiveRenderScale(field, config) == 3.0 # the field's default is in the state
    var context = ExecutionContext(scene: field, event: "setSceneState",
      payload: %*{"state": {"zoom": "1.25"}}, hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)
    runEvent(field, context)
    check effectiveRenderScale(field, config) == 1.25
