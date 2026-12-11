# Drawn from a generated split (a QR code for the hotspot, one for the setup
# page, and the words). On a frame with a touch screen or a mouse, and its own
# page on offer, a button under them opens that page instead: somebody who can
# type the network's password at the frame needs no phone.

{.warning[UnusedImport]: off.}
import pixie, json, times, strformat, strutils, sequtils, options, algorithm
import std/monotimes

import frameos/values
import frameos/utils/url
import frameos/types
import frameos/apps
import frameos/channels
import frameos/utils/image
import frameos/utils/time
import frameos/utils/status_screen
import frameos/boot_network
import frameos/frame_settings_hooks
from frameos/frame_settings_lock import framePageOffered
import frameos/input_sources
import frameos/status_buttons
import apps/render/split/app as render_splitApp
import apps/render/image/app as render_imageApp
import apps/data/qr/app as data_qrApp
import apps/render/text/app as render_textApp

const DEBUG = true
let PUBLIC_STATE_FIELDS*: seq[StateField] = @[]
let PERSISTED_STATE_KEYS*: seq[string] = @[]

type Scene* = ref object of FrameScene
  node1: render_splitApp.App
  node2: render_splitApp.App
  node3: render_textApp.App
  node4: render_imageApp.App
  node5: data_qrApp.App
  node6: render_imageApp.App
  node7: data_qrApp.App
  shownButtons: seq[StatusButton] ## Where the last render drew its button.

{.push hint[XDeclaredButNotUsed]: off.}
var cache0: Option[Image] = none(Image)
var cache0Fields: string # code
var cache1: Option[Image] = none(Image)
var cache1Fields: string # code

proc runNode*(self: Scene, nodeId: NodeId, context: ExecutionContext) =
  let scene = self
  let frameConfig = scene.frameConfig
  let state = scene.state
  var nextNode = nodeId
  var currentNode = nodeId
  var timer = getMonoTime()
  while nextNode != -1.NodeId:
    currentNode = nextNode
    timer = getMonoTime()
    case nextNode:
    of 1.NodeId: # render/split
      self.node1.run(context)
      nextNode = -1.NodeId
    of 4.NodeId: # render/image
      self.node4.appConfig.image = block:
        let code = fmt"WIFI:T:WPA;S:" & frameConfig.network.wifiHotspotSsid.multiReplace(@[(";", "\\;"), (",", "\\,"), (
            "\\", "\\\\"), ("\"", "\\\""), (":", "\\:")]) & ";P:" &
            frameConfig.network.wifiHotspotPassword.multiReplace(@[(";", "\\;"), (",", "\\,"), ("\\", "\\\\"), ("\"",
            "\\\""), (":", "\\:")]) & ";;"
        block:
          if cache0.isNone() or cache0Fields != code:
            cache0 = some(block:
              self.node5.appConfig.code = code
              self.node5.get(context))
            cache0Fields = code
          cache0.get()
      self.node4.run(context)
      nextNode = -1.NodeId
    of 3.NodeId: # render/text
      self.node3.appConfig.text = fmt("^({int(48 * panelScale(frameConfig))})Welcome to FrameOS!^({int(28 * panelScale(frameConfig))})\n\n1. Scan the first QR code or join the Wifi “{frameConfig.network.wifiHotspotSsid}” (pw “{frameConfig.network.wifiHotspotPassword}”).\n2. Then scan the second QR code or open ^(underline)http://10.42.0.1:{hotspotSetupPort(frameConfig)}/^(no-underline) to continue.")
      self.node3.run(context)
      nextNode = -1.NodeId
    of 2.NodeId: # render/split
      self.node2.run(context)
      nextNode = -1.NodeId
    of 6.NodeId: # render/image
      self.node6.appConfig.image = block:
        let code = fmt"http://10.42.0.1:{hotspotSetupPort(frameConfig)}/"
        block:
          if cache1.isNone() or cache1Fields != code:
            cache1 = some(block:
              self.node7.appConfig.code = code
              self.node7.get(context))
            cache1Fields = code
          cache1.get()
      self.node6.run(context)
      nextNode = -1.NodeId
    else:
      nextNode = -1.NodeId

    if DEBUG:
      let elapsedMs = durationToMilliseconds(getMonoTime() - timer)
      self.logger.log(%*{"event": "debug:scene", "node": currentNode, "ms": elapsedMs})

proc runEvent*(self: Scene, context: ExecutionContext) =
  case context.event:
  of "tap":
    discard pressStatusButton(self.shownButtons, context.payload{"x"}.getInt(-1), context.payload{"y"}.getInt(-1))
  of "render":
    try: self.runNode(1.NodeId, context)
    except Exception as e: self.logger.log(%*{"event": "render:error", "node": 1, "error": $e.msg,
        "stacktrace": e.getStackTrace()})
  of "setSceneState":
    if context.payload.hasKey("state") and context.payload["state"].kind == JObject:
      let payload = context.payload["state"]
      for field in PUBLIC_STATE_FIELDS:
        let key = field.name
        if payload.hasKey(key) and payload[key] != self.state{key}:
          self.state[key] = copy(payload[key])
    if context.payload.hasKey("render"):
      sendEvent("render", %*{}, eoScene)
  of "setCurrentScene":
    if context.payload.hasKey("state") and context.payload["state"].kind == JObject:
      let payload = context.payload["state"]
      for field in PUBLIC_STATE_FIELDS:
        let key = field.name
        if payload.hasKey(key) and payload[key] != self.state{key}:
          self.state[key] = copy(payload[key])
  else: discard

proc runEvent*(self: FrameScene, context: ExecutionContext) =
  runEvent(Scene(self), context)

proc render*(self: FrameScene, context: ExecutionContext): Image =
  let self = Scene(self)
  let image = context.image
  image.fill(self.backgroundColor)
  self.shownButtons = @[]
  if (setsUpOnScreen(self.frameConfig.device) or pointerAttached()) and not frameSettingsRead.isNil and
      framePageOffered(self.frameConfig):
    let
      height = statusButtonHeight(image.width, image.height)
      top = image.height - height - height div 2
    self.shownButtons = drawStatusButtons(image, {sbSetUpHere}, dark = true, 0, top, height, centered = true)
    # The codes and the words over it.
    context.image = image.view(0, 0, image.width, top - height div 4)
  runEvent(self, context)
  context.image = image
  return image

proc init*(sceneId: SceneId, frameConfig: FrameConfig, logger: Logger, persistedState: JsonNode): FrameScene =
  var state = %*{}
  if persistedState.kind == JObject:
    for key in persistedState.keys:
      state[key] = persistedState[key]
  # Its sizes are the panel's already (apps.panelScale): the render scale
  # would make them larger twice.
  let scene = Scene(id: sceneId, frameConfig: frameConfig, state: state, logger: logger, refreshInterval: 3600.0,
      backgroundColor: parseHtmlColor("#000000"), renderScaleSetting: 1.0)
  let self = scene
  result = scene
  var context = ExecutionContext(scene: scene, event: "init", payload: state, hasImage: false, loopIndex: 0, loopKey: ".")
  scene.execNode = (proc(nodeId: NodeId, context: ExecutionContext) = scene.runNode(nodeId, context))
  scene.getDataNode = (proc(nodeId: NodeId, context: ExecutionContext): Value = scene.getDataNode(nodeId, context))
  scene.node1 = render_splitApp.App(nodeName: "render/split", nodeId: 1.NodeId, scene: scene.FrameScene,
    frameConfig: scene.frameConfig, appConfig: render_splitApp.AppConfig(
    rows: 2,
    gap: "10",
    height_ratios: "45 55",
    inputImage: none(Image),
    columns: 1,
    hideEmpty: false,
    render_functions: @[
      @[
        2.NodeId,
    ],
    @[
      3.NodeId,
    ],
  ],
    render_function: 0.NodeId,
  ))
  scene.node4 = render_imageApp.App(nodeName: "render/image", nodeId: 4.NodeId, scene: scene.FrameScene,
    frameConfig: scene.frameConfig, appConfig: render_imageApp.AppConfig(
    placement: "bottom-right",
    inputImage: none(Image),
    offsetX: 0,
    offsetY: 0,
    blendMode: "normal",
  ))
  scene.node5 = data_qrApp.App(nodeName: "data/qr", nodeId: 5.NodeId, scene: scene.FrameScene,
    frameConfig: scene.frameConfig, appConfig: data_qrApp.AppConfig(
    codeType: "Custom",
    code: fmt"WIFI:T:WPA;S:" & frameConfig.network.wifiHotspotSsid.multiReplace(@[(";", "\\;"), (",", "\\,"), ("\\",
        "\\\\"), ("\"", "\\\""), (":", "\\:")]) & ";P:" & frameConfig.network.wifiHotspotPassword.multiReplace(@[(";",
        "\\;"), (",", "\\,"), ("\\", "\\\\"), ("\"", "\\\""), (":", "\\:")]) & ";;",
    size: 4.0 * panelScale(frameConfig),
    sizeUnit: "pixels per dot",
    alRad: 30.0,
    moRad: 0.0,
    moSep: 0.0,
    padding: 1,
    qrCodeColor: parseHtmlColor("#000000"),
    backgroundColor: parseHtmlColor("#ffffff"),
  ))
  scene.node3 = render_textApp.App(nodeName: "render/text", nodeId: 3.NodeId, scene: scene.FrameScene,
    frameConfig: scene.frameConfig, appConfig: render_textApp.AppConfig(
    vAlign: "top",
    text: fmt("^({int(48 * panelScale(frameConfig))})Welcome to FrameOS!^({int(28 * panelScale(frameConfig))})\n\n1. Scan the first QR code or join the Wifi “{frameConfig.network.wifiHotspotSsid}” (pw “{frameConfig.network.wifiHotspotPassword}”).\n2. Then scan the second QR code or open ^(underline)http://10.42.0.1:{hotspotSetupPort(frameConfig)}/^(no-underline) to continue."),
    richText: "basic-caret",
    inputImage: none(Image),
    position: "center",
    offsetX: 0.0,
    offsetY: 0.0,
    padding: 10.0,
    fontColor: parseHtmlColor("#ffffff"),
    fontSize: 32.0 * panelScale(frameConfig),
    borderColor: parseHtmlColor("#000000"),
    borderWidth: 2,
    overflow: "fit-bounds",
  ))
  scene.node2 = render_splitApp.App(nodeName: "render/split", nodeId: 2.NodeId, scene: scene.FrameScene,
    frameConfig: scene.frameConfig, appConfig: render_splitApp.AppConfig(
    columns: 2,
    gap: "20",
    inputImage: none(Image),
    rows: 1,
    hideEmpty: false,
    render_functions: @[
      @[
        4.NodeId,
        6.NodeId,
    ],
  ],
    render_function: 0.NodeId,
  ))
  scene.node6 = render_imageApp.App(nodeName: "render/image", nodeId: 6.NodeId, scene: scene.FrameScene,
    frameConfig: scene.frameConfig, appConfig: render_imageApp.AppConfig(
    placement: "bottom-left",
    inputImage: none(Image),
    offsetX: 0,
    offsetY: 0,
    blendMode: "normal",
  ))
  scene.node7 = data_qrApp.App(nodeName: "data/qr", nodeId: 7.NodeId, scene: scene.FrameScene,
    frameConfig: scene.frameConfig, appConfig: data_qrApp.AppConfig(
    size: 4.0 * panelScale(frameConfig),
    codeType: "Custom",
    code: fmt"http://10.42.0.1:{hotspotSetupPort(frameConfig)}/",
    sizeUnit: "pixels per dot",
    alRad: 30.0,
    moRad: 0.0,
    moSep: 0.0,
    padding: 1,
    qrCodeColor: parseHtmlColor("#000000"),
    backgroundColor: parseHtmlColor("#ffffff"),
  ))
  runEvent(self, context)

{.pop.}

var exportedScene* = ExportedScene(
  publicStateFields: PUBLIC_STATE_FIELDS,
  persistedStateKeys: PERSISTED_STATE_KEYS,
  init: init,
  runEvent: runEvent,
  render: render
)
