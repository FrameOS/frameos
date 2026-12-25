## Webcam (RTSP) is one app: a still of the camera's stream through
## `frameos.videoFrame` (docs/video.md), where it was a graph of the RTSP
## snapshot app, which cloud-managed frames refuse. A still is no shell command, so the sample asks no permission and a
## cloud-managed Pi shows it. What the app needed that a still did not have is
## its `timeout`: how long FFmpeg is waited for, which the sample's settings
## say.
##
## Through the interpreter, with an ffmpeg of the test's own
## (`FRAMEOS_FFMPEG`): a camera that answers is the real ffmpeg playing one
## color through the filter and pixel format it was asked for, so the picture
## is made as a frame's is; one that refuses, and one that says nothing.
## Skipped where there is no ffmpeg.

import std/[json, os, strutils, tables, times, unittest]
import pixie
import ../interpreter
import ../types
import ../cloud/scene_guard
import ./repo_scenes

const Sample = "../repo/scenes/samples/Webcam RSTP/scenes.json"
const Camera = "rtsp://viewer:hunter2@192.0.2.7/stream"

let
  realFfmpeg = findExe("ffmpeg")
  base = getTempDir() / "frameos-test-webcam-" & $getCurrentProcessId()
  askedFile = base / "asked"

var logged: seq[string]

proc logger(config: FrameConfig): Logger =
  var logger = Logger(frameConfig: config, enabled: true)
  logger.log = proc(payload: JsonNode) = logged.add $payload
  logger.enable = proc() = logger.enabled = true
  logger.disable = proc() = logger.enabled = false
  logger

proc camera(kind: string) =
  ## The ffmpeg the scene gets. Each writes what it was asked, an argument a
  ## line.
  createDir(base)
  removeFile(askedFile)
  let note = "printf '%s\\n' \"$@\" > " & quoteShell(askedFile) & "\n"
  let script =
    case kind
    of "answers":
      # Blue, 64x48, through the filter and into the pixel format asked for.
      "#!/bin/sh\n" & note & "vf=\"\"; fmt=\"rgba\"; prev=\"\"\nfor a in \"$@\"; do\n" &
        "  case \"$prev\" in\n    -vf) vf=\"$a\";;\n    -pix_fmt) fmt=\"$a\";;\n  esac\n  prev=\"$a\"\ndone\n" &
        "exec " & quoteShell(realFfmpeg) & " -hide_banner -loglevel error -nostdin -f lavfi " &
        "-i color=c=0x1414e6:size=64x48:rate=1 -frames:v 1 -vf \"$vf\" -f rawvideo -pix_fmt \"$fmt\" pipe:1\n"
    of "refuses":
      "#!/bin/sh\n" & note & "echo '" & Camera & ": Connection refused' >&2\nexit 1\n"
    else: # says nothing
      "#!/bin/sh\n" & note & "exec sleep 30\n"
  let path = base / "ffmpeg-" & kind
  writeFile(path, script)
  setFilePermissions(path, {fpUserRead, fpUserWrite, fpUserExec})
  putEnv("FRAMEOS_FFMPEG", path)

proc asked(): seq[string] =
  if fileExists(askedFile): readFile(askedFile).splitLines() else: @[]

proc has(args: seq[string], flag, value: string): bool =
  for i in 0 ..< args.high:
    if args[i] == flag and args[i + 1] == value:
      return true

proc start(state: JsonNode, width = 200, height = 100): FrameScene =
  logged = @[]
  let inputs = parseInterpretedSceneInputs($repoScenes(Sample), SceneFiles(kind: sfResident))
  var uploaded = initTable[SceneId, ExportedInterpretedScene]()
  for id, exported in buildInterpretedScenes(inputs):
    uploaded[id] = exported
  setUploadedInterpretedScenes(uploaded)
  resetInterpretedScenes()
  let config = FrameConfig(name: "webcam", mode: "embedded", width: width, height: height, rotate: 0,
    scalingMode: "cover", debug: false, settings: %*{}, saveAssets: %*false, assetsPath: base / "assets")
  init(inputs[0].id, config, logger(config), state)

proc draw(scene: FrameScene): Image =
  var context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false,
    loopIndex: 0, loopKey: ".", nextSleep: 0.0)
  render(scene, context).copy()

proc errors(): seq[string] =
  for line in logged:
    if "error" in line.toLowerAscii():
      result.add line

proc blue(c: ColorRGBX): bool =
  c.r < 60 and c.g < 60 and c.b > 190

suite "Webcam (RTSP) is one app":
  teardown:
    delEnv("FRAMEOS_FFMPEG")
    removeDir(base)

  test "the sample is one app that asks nothing a cloud frame refuses":
    let scenes = repoScenes(Sample)
    check scenes.len == 1
    check scenes[0]{"app"}.getStr() == "webcam"
    check not scenes[0].hasKey("nodes") and not scenes[0].hasKey("edges")
    check scenes[0]{"apps"}{"webcam"}{"permissions"} == %*[]
    # A still is no shell command (docs/video.md): the frame's guard on what
    # a cloud sends lets the scene through, as it does not the graph's app.
    check refusedCloudAppKeyword(scenes) == ""

  test "a camera that answers: its frame over the whole canvas, asked of ffmpeg as a still":
    if realFfmpeg.len == 0:
      skip()
    else:
      camera("answers")
      let scene = start(%*{"url": Camera, "seconds": 42})
      let image = scene.draw()
      check errors().len == 0
      check image.width == 200 and image.height == 100
      for (x, y) in [(2, 2), (100, 50), (197, 97)]:
        check blue(image[x, y])
      let args = asked()
      check args.has("-i", Camera)
      check args.has("-frames:v", "1")
      check args.has("-rtsp_transport", "tcp")
      check args.has("-protocol_whitelist", "rtsp,rtp,udp,tcp")
      # The canvas's size, filled: the 4:3 picture cropped to 2:1.
      check "crop=200:100" in args[args.find("-vf") + 1]
      # 15 seconds unless the settings say otherwise, in ffmpeg's microseconds.
      check args.has("-timeout", "15000000")
      # The scene's interval is its field's (role: refreshInterval).
      check scene.refreshInterval == 42

  test "the settings' timeout is how long ffmpeg is waited for, two minutes at most":
    if realFfmpeg.len == 0:
      skip()
    else:
      camera("answers")
      discard start(%*{"url": Camera, "timeoutSeconds": 40}).draw()
      check asked().has("-timeout", "40000000")
      discard start(%*{"url": Camera, "timeoutSeconds": "3600"}).draw()
      check asked().has("-timeout", "120000000")
      discard start(%*{"url": Camera, "timeoutSeconds": 0}).draw()
      check asked().has("-timeout", "15000000")

  test "a camera that says nothing is given up on when the settings say":
    camera("silent")
    let scene = start(%*{"url": Camera, "timeoutSeconds": 1})
    let began = epochTime()
    discard scene.draw()
    check epochTime() - began < 10 # not the 15 s a still waits by itself
    check asked().has("-timeout", "1000000")
    check "No picture from the camera: the video did not answer in time" in errors().join("\n")

  test "a camera that refuses: ffmpeg's reason on the frame and in the log, its password in neither":
    camera("refuses")
    let scene = start(%*{"url": Camera})
    let image = scene.draw()
    check image.width == 200 and image.height == 100
    check "No picture from the camera: rtsp://192.0.2.7: Connection refused" in errors().join("\n")
    check "hunter2" notin logged.join("\n")

  test "the whole picture, when the settings say so":
    if realFfmpeg.len == 0:
      skip()
    else:
      camera("answers")
      let image = start(%*{"url": Camera, "fit": "contain"}).draw()
      check errors().len == 0
      # 4:3 in the middle of 2:1, black at its sides.
      check blue(image[100, 50])
      check not blue(image[2, 50]) and not blue(image[197, 50])

  test "no address: where to give it, no error, and ffmpeg is not run":
    camera("answers")
    let image = start(%*{}, 400, 240).draw()
    check errors().len == 0
    check asked().len == 0
    var lit = 0
    for y in 0 ..< image.height:
      for x in 0 ..< image.width:
        if image[x, y].r > 200: inc lit
    check lit > 100 # words on black

  test "what is no camera's address is refused before ffmpeg sees it":
    camera("answers")
    discard start(%*{"url": "file:///etc/passwd"}).draw()
    check "is not allowed here" in errors().join("\n")
    check asked().len == 0
    # What is no URL names a file of the scene's own folder, all an app with
    # no permission reads: the frame's videos are not there.
    createDir(base / "assets" / "videos")
    writeFile(base / "assets" / "videos" / "clip.mp4", "a film of the frame's")
    discard start(%*{"url": "videos/clip.mp4"}).draw()
    check "no such file: videos/clip.mp4" in errors().join("\n")
    check asked().len == 0
