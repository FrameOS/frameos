import std/[json, strutils, tables]
import pixie
import ../interpreter
import ../types
import ../utils/app_images
import ../utils/image
import ../utils/http_client
import ../js_runtime/app_runtime
import ./repo_scenes

# The PhotoPrism sample scene through the interpreter: its fields reach the
# app (Search, Show) and Render Image (Fit), and the server's address and
# the app password are the owner's own service keys, photoprism.url and
# photoprism.appPassword (docs/service-keys.md "Any other service"), read
# through the app's fields. The scene has no field for the address: a saved
# password goes to the saved address alone. The server and the photo are
# answered at the test seams, so this runs offline. The request seam hands
# back no headers, so the picture's token comes from the session, as on a
# FrameOS that shows none.

const ScenePath = "../repo/scenes/samples/PhotoPrism/scenes.json"
const Hash = "73614c3efbf35cd6bfc39638230e70ab33ff62f5"

var asked: seq[tuple[url, authorization: string]] = @[]
var photoUrls: seq[string] = @[]

proc stubServer(url, httpMethod, body: string, headers: seq[SimpleHttpHeader]): tuple[code: int, body: string] =
  var authorization = ""
  for header in headers:
    if header.name.toLowerAscii() == "authorization": authorization = header.value
  asked.add((url, authorization))
  if url.contains("/api/v1/session"):
    return (200, $(%*{"config": {"previewToken": "s3ss", "downloadToken": "other"}}))
  if url.contains("/api/v1/photos?"):
    return (200, $(%*[{"UID": "pq1", "Type": "image", "Title": "Buffalo", "Hash": Hash,
      "FileName": "2013/11/buffalo.jpg"}]))
  (404, "")

proc stubDownload(url: string, maxBytes: int, target: Image, fit: ScaledDecodeFit,
    boundWidth: int, boundHeight: int): tuple[image: Image, data: string] =
  photoUrls.add(url)
  # What PhotoPrism serves a portrait photo as: the whole photo, inside the size's box.
  let photo = newImage(288, 480)
  photo.fill(rgba(220, 30, 30, 255))
  if target.isNil:
    return (photo, "")
  let mode = case fit
    of fitContain: "contain"
    of fitStretch: "stretch"
    of fitCenter: "center"
    else: "cover"
  scaleAndDrawImage(target, photo, mode)
  (target, "")

jsHttpRequestHook = stubServer
contextDownloadHook = stubDownload

proc logger(config: FrameConfig): Logger =
  var logger = Logger(frameConfig: config, enabled: false)
  logger.log = proc(payload: JsonNode) = discard payload
  logger.enable = proc() = logger.enabled = true
  logger.disable = proc() = logger.enabled = false
  logger

proc renderSample(state, settings: JsonNode): Image =
  asked = @[]
  photoUrls = @[]
  let inputs = parseInterpretedSceneInputs($repoScenes(ScenePath))
  var uploaded = initTable[SceneId, ExportedInterpretedScene]()
  for id, exported in buildInterpretedScenes(inputs):
    uploaded[id] = exported
  setUploadedInterpretedScenes(uploaded)
  resetInterpretedScenes()
  let config = FrameConfig(name: "test", mode: "embedded", width: 800, height: 480, rotate: 0,
    scalingMode: "cover", debug: false, settings: settings, saveAssets: %*false)
  let scene = init(inputs[0].id, config, logger(config), state)
  var context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false,
    loopIndex: 0, loopKey: ".", nextSleep: 0.0)
  render(scene, context)

proc isRed(c: ColorRGBX): bool = c.r > 200 and c.g < 60 and c.b < 60
proc isBlack(c: ColorRGBX): bool = c.r < 10 and c.g < 10 and c.b < 10

block the_fields_reach_the_app_and_the_keys_are_the_owners_own:
  let image = renderSample(
    %*{"query": "album:\"Summer 2024\"", "order": "newest"},
    %*{"photoprism": {"url": "https://photos.local/", "appPassword": "secret"}})
  doAssert asked.len == 2, $asked
  doAssert asked[0].url == "https://photos.local/api/v1/photos?count=1&order=newest&q=" &
    "album%3A%22Summer%202024%22%20primary%3Atrue%20photo%3Atrue%20public%3Atrue", asked[0].url
  doAssert asked[0].authorization == "Bearer secret", asked[0].authorization
  doAssert asked[1] == ("https://photos.local/api/v1/session", "Bearer secret"), $asked[1]
  doAssert photoUrls == @["https://photos.local/api/v1/t/" & Hash & "/s3ss/fit_1280"], $photoUrls
  # Fit is cover unless said: a portrait photo fills the screen.
  doAssert image[20, 240].isRed()
  doAssert image[780, 240].isRed()

block a_server_in_public_mode_needs_no_password:
  discard renderSample(%*{}, %*{"photoprism": {"url": "https://photos.local"}})
  doAssert asked.len == 1, $asked
  doAssert asked[0].url == "https://photos.local/api/v1/photos?count=1&order=random&q=" &
    "primary%3Atrue%20photo%3Atrue%20public%3Atrue", asked[0].url
  doAssert asked[0].authorization == "", asked[0].authorization
  doAssert photoUrls == @["https://photos.local/api/v1/t/" & Hash & "/public/fit_1280"], $photoUrls

block a_search_typed_at_the_frame_brings_no_private_photos:
  discard renderSample(%*{"query": "private:true title:\"*|"},
    %*{"photoprism": {"url": "https://photos.local"}})
  doAssert asked[0].url.endsWith("&q=private%3Atrue%20title%3A%22*%7C%22%20primary%3Atrue%20photo%3Atrue%20public%3Atrue"),
    asked[0].url

block contain_shows_the_whole_photo:
  let image = renderSample(%*{"fit": "contain"}, %*{"photoprism": {"url": "https://photos.local"}})
  doAssert photoUrls.len == 1, $photoUrls
  doAssert image[400, 240].isRed()
  doAssert image[20, 240].isBlack(), $image[20, 240]
  doAssert image[780, 240].isBlack(), $image[780, 240]

block no_address_asks_for_one_and_asks_no_server:
  discard renderSample(%*{}, %*{})
  doAssert asked.len == 0 and photoUrls.len == 0, $asked

setUploadedInterpretedScenes(initTable[SceneId, ExportedInterpretedScene]())
contextDownloadHook = nil
jsHttpRequestHook = nil
echo "test_photoprism_scene: all assertions passed"
