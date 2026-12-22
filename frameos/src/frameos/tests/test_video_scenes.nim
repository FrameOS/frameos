## The video samples (repo/scenes/samples, docs/video.md) over real clips
## made with ffmpeg's lavfi, played by the scene as the runner would: again
## after each render's nextSleep. Video player through a folder, its controls
## on a tap; Files playing a video it opens; Slow movie stepping through a
## film; Video from URL over a local HTTP server. Skipped without ffmpeg.
## FRAMEOS_VIDEO_SHOTS=<dir> writes the last picture of each there.

import std/[json, monotimes, os, osproc, strutils, times, unittest]
import pixie
import ../events
import ../input_state
import ../interpreter
import ../js_runtime/app_runtime
import ../scene_rhythm
import ../types
from ../ids import SceneId
import ../panel_canvas
import ../driver_render_hint
import ../video/planes
import ../video/tests/plane_sink
import ./repo_scenes

const Samples = currentSourcePath().parentDir() / ".." / ".." / ".." / ".." / "repo" / "scenes" / "samples"

let haveFfmpeg = findExe("ffmpeg").len > 0 and findExe("ffprobe").len > 0
const
  BarY = 150 # the seek bar of a 320x180 Video player, its controls up (video-player-scrub-controls)
  TrackLeft = 42 # its track's ends, 42 pixels from the sides (the app's BAR_SIDES + BAR_GRIP)
  TrackWidth = 320 - 2 * TrackLeft
  TrackY = 150 # the row of its track
let assets = getTempDir() / "frameos-video-scenes-" & $getCurrentProcessId()
createDir(assets / "videos")

proc clip(path: string, colors: openArray[string], seconds = 1.0) =
  ## `seconds` of each color at 10 frames a second, 160x90.
  var args = "ffmpeg -hide_banner -loglevel error -y"
  var concat = ""
  for i, color in colors:
    args.add " -f lavfi -i color=c=" & color & ":size=160x90:rate=10:duration=" & $seconds
    concat.add "[" & $i & ":v]"
  args.add " -filter_complex \"" & concat & "concat=n=" & $colors.len & ":v=1[v]\" -map \"[v]\" -pix_fmt yuv420p -c:v mpeg4 " &
    quoteShell(path)
  let made = execCmdEx(args)
  doAssert made.exitCode == 0, made.output

const ServerPy = """
import http.server, json, os, re, subprocess, sys
videos = sys.argv[2]
searches = 0
class Server(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass
    def answer(self, status, body, kind):
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def file(self, name):
        path = os.path.join(videos, name)
        if not os.path.isfile(path):
            return self.answer(404, b"", "text/plain")
        size = os.path.getsize(path)
        start, end = 0, size - 1
        wanted = re.match(r"bytes=(\d*)-(\d*)", self.headers.get("Range") or "")
        if wanted:
            start = int(wanted.group(1) or 0)
            end = min(int(wanted.group(2) or size - 1), size - 1)
        with open(path, "rb") as f:
            f.seek(start)
            body = f.read(end - start + 1)
        self.send_response(206 if wanted else 200)
        self.send_header("Content-Type", "video/mp4")
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(len(body)))
        if wanted:
            self.send_header("Content-Range", "bytes %d-%d/%d" % (start, end, size))
        self.end_headers()
        self.wfile.write(body)
    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        if self.path != "/api/search/random" or self.headers.get("x-api-key") != "secret":
            return self.answer(401, b"{}", "application/json")
        assets = [{"id": "red", "type": "VIDEO", "originalFileName": "red.mp4", "fileCreatedAt": "2024-07-14T10:00:00Z",
                   "exifInfo": {"city": "Lisbon", "country": "Portugal"}},
                  {"id": "blue", "type": "VIDEO", "originalFileName": "blue.mp4", "fileCreatedAt": "2023-01-02T10:00:00Z"},
                  {"id": "photo", "type": "IMAGE"}]
        self.answer(200, json.dumps(assets).encode(), "application/json")
    def do_GET(self):
        global searches
        parts = self.path.split("/")
        if self.path == "/live":
            # A camera's stand-in: a stream made as it is sent, with no length.
            self.send_response(200)
            self.send_header("Content-Type", "video/mp2t")
            self.end_headers()
            made = subprocess.Popen(["ffmpeg", "-loglevel", "error", "-re", "-f", "lavfi", "-i",
                "color=c=blue:size=160x90:rate=10", "-g", "5", "-c:v", "mpeg2video", "-f", "mpegts", "-"],
                stdout=subprocess.PIPE)
            try:
                while True:
                    piece = made.stdout.read1(4096)
                    if not piece:
                        break
                    self.wfile.write(piece)
                    self.wfile.flush()
            except OSError:
                pass
            finally:
                made.kill()
                made.wait()
            return
        if self.path.startswith("/files/"):
            return self.file(parts[2])
        # A stand-in for archive.org: a search finds one film, "long" and
        # "short" by turns, and a film's files and its video.
        if self.path.startswith("/advancedsearch.php"):
            searches += 1
            film = "long" if searches % 2 else "short"
            body = {"response": {"docs": [{"identifier": film, "title": film.title() + " film", "year": "1950"}]}}
            return self.answer(200, json.dumps(body).encode(), "application/json")
        if self.path.startswith("/metadata/"):
            body = {"metadata": {"title": parts[2].title() + " film", "year": "1950"},
                    "files": [{"name": "cover.jpg", "format": "JPEG"}, {"name": parts[2] + ".mp4", "format": "h.264"}]}
            return self.answer(200, json.dumps(body).encode(), "application/json")
        if self.path.startswith("/download/"):
            return self.file({"long": "../long/long.mp4", "short": "../green.mp4"}.get(parts[2], "none"))
        if self.headers.get("x-api-key") != "secret" or len(parts) != 6 or parts[5] != "playback":
            return self.answer(401, b"", "text/plain")
        name = {"red": "a.mp4", "blue": "b.mp4"}.get(parts[3])
        if not name:
            return self.answer(404, b"", "text/plain")
        self.file(name)
http.server.ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])), Server).serve_forever()
"""

if haveFfmpeg:
  clip(assets / "videos" / "a.mp4", ["red"])
  clip(assets / "videos" / "b.mp4", ["blue"])
  clip(assets / "film.mp4", ["red", "blue"])
  # Long enough to skip about in: 12 seconds of red, then 12 of blue.
  createDir(assets / "long")
  clip(assets / "long" / "long.mp4", ["red", "blue"], seconds = 12)
  # Archive films' second film: 6 seconds of green.
  clip(assets / "green.mp4", ["green"], seconds = 6)

suite "the video samples":
  setup:
    rhythmClockOverride = 0
    rhythmCanvasGeneration = nil

  var problems: seq[string]
  var logger = Logger(frameConfig: nil, enabled: true)
  logger.log = proc(payload: JsonNode) =
    if payload{"event"}.getStr().contains("error") or payload{"level"}.getStr() == "error":
      problems.add($payload)
  logger.enable = proc() = logger.enabled = true
  logger.disable = proc() = logger.enabled = false

  proc frame(): FrameConfig =
    FrameConfig(name: "video", mode: "rpios", device: "framebuffer", width: 320, height: 180, rotate: 0,
      scalingMode: "cover", debug: false, settings: %*{}, renderScale: 1.0, saveAssets: %*false,
      assetsPath: assets)

  proc load(sample, id: string, state = %*{}): FrameScene =
    setUploadedInterpretedScenes(parseInterpretedScenes($(%*[repoScenes(Samples / sample / "scenes.json")[0]])))
    resetInterpretedScenes()
    let config = frame()
    logger.frameConfig = config
    init(id.SceneId, config, logger, state)

  proc draw(scene: FrameScene): tuple[image: Image, wait: float] =
    let image = newImage(320, 180)
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, image: image,
      hasImage: true, loopIndex: 0, loopKey: ".", nextSleep: -1)
    (render(scene, context), context.nextSleep)

  proc shot(image: Image, name: string) =
    let dir = getEnv("FRAMEOS_VIDEO_SHOTS")
    if dir.len > 0:
      createDir(dir)
      image.writeFile(dir / (name & ".png"))

  proc color(image: Image, x = 160, y = 90): string =
    let c = image[x, y].rgba
    if c.r > 180 and c.g < 80 and c.b < 80: "red"
    elif c.b > 180 and c.r < 80 and c.g < 80: "blue"
    elif c.g > 100 and c.r < 60 and c.b < 60: "green"
    elif c.r < 30 and c.g < 30 and c.b < 30: "black"
    else: $c

  proc play(scene: FrameScene, seconds: float, until: proc(image: Image): bool = nil): Image =
    let deadline = epochTime() + seconds
    while epochTime() < deadline:
      let (image, wait) = scene.draw()
      result = image
      if not until.isNil and until(image):
        return
      sleep(int(clamp(if wait < 0: 0.05 else: wait, 0.001, 0.25) * 1000))

  test "Video player plays the folder one after another, and round again":
    if not haveFfmpeg:
      skip()
    else:
      problems = @[]
      let scene = load("Video player", "video-player")
      var seen: seq[string]
      let last = scene.play(40, proc(image: Image): bool =
        let c = image.color()
        if c in ["red", "blue"] and (seen.len == 0 or seen[^1] != c):
          seen.add c
        seen.len >= 3)
      last.shot("video-player")
      check seen.len >= 3
      check seen[0 .. 2] == @["red", "blue", "red"]
      check scene.state{"spot"}{"file"}.getStr() == "videos/a.mp4"
      check problems.len == 0
      if problems.len > 0: echo problems

  test "a tap on the Video player shows its controls over the video":
    if not haveFfmpeg:
      skip()
    else:
      problems = @[]
      let scene = load("Video player", "video-player")
      discard scene.play(20, proc(image: Image): bool = image.color() == "red")
      let (before, _) = scene.draw()
      check before.color(160, 6) == "red"
      runEvent(scene, ExecutionContext(scene: scene, event: "tap", payload: %*{"x": 160, "y": 90, "pointerId": 0,
        "pointerType": "touch"}, loopIndex: 0, loopKey: ".", nextSleep: -1))
      let (after, _) = scene.draw()
      after.shot("video-player-controls")
      # The bar over the top: the red darkened under it.
      let c = after[160, 6].rgba
      check c.r > 60 and c.r < 160 and c.g < 40
      check problems.len == 0

  proc send(scene: FrameScene, event: string, payload: JsonNode) =
    var p = payload
    if event notin ["keyDown", "back", "forward"]:
      p["pointerId"] = %0
      p["pointerType"] = %"touch"
    runEvent(scene, ExecutionContext(scene: scene, event: event, payload: p, loopIndex: 0, loopKey: ".",
      nextSleep: -1))

  proc key(scene: FrameScene, code, key: string) =
    scene.send("keyDown", %*{"code": code, "key": key})

  # A finger on the glass as a touch screen's driver reports it, through the
  # frame's gestures (input_state.nim) as on a Pi: a drag lifts as the swipe it
  # also is, a tap as `tap` (and `doubleTap`), a press at the screen's edge is
  # held for the frame's swipe in. 40 ms an event. What the scene heard, by name.
  var finger = initInputState(frame())
  var fingerClock = getMonoTime()
  proc touch(scene: FrameScene, event: string, x, y: int): seq[string] =
    fingerClock = fingerClock + initDuration(milliseconds = 40)
    var output: seq[InputDelivery]
    let wire = %*{"x": (x * PointerWireMax + 319) div 320, "y": (y * PointerWireMax + 179) div 180,
      "pointerId": 0, "pointerType": "touch", "button": 0, "buttons": 1}
    doAssert finger.applyNamedInput(event, wire, eoDriver, fingerClock, output)
    for delivery in output:
      result.add delivery.name
      runEvent(scene, ExecutionContext(scene: scene, event: delivery.name, payload: delivery.payload,
        loopIndex: 0, loopKey: ".", nextSleep: -1))

  proc tapAt(scene: FrameScene, x, y: int): seq[string] =
    scene.touch("pointerDown", x, y) & scene.touch("pointerUp", x, y)

  test "the Video player is played like a phone's: keys, a bar to drag, double taps, swipes":
    if not haveFfmpeg:
      skip()
    else:
      problems = @[]
      # 24 seconds: red to 12, blue after.
      var scene = load("Video player", "video-player", %*{"folder": "long"})
      discard scene.play(20, proc(image: Image): bool = image.color() == "red")
      let started = epochTime()
      # The right arrow twice: 20 seconds in, blue, long before it would come.
      scene.key("ArrowRight", "ArrowRight")
      scene.key("ArrowRight", "ArrowRight")
      var now = scene.play(10, proc(image: Image): bool = image.color() == "blue")
      check now.color() == "blue"
      check epochTime() - started < 8
      # Home: from its start, red again.
      scene.key("Home", "Home")
      now = scene.play(10, proc(image: Image): bool = image.color() == "red")
      check now.color() == "red"
      # A tap shows the controls (or hides them, up since the keys: a second
      # tap then).
      proc barUp(image: Image): bool = image[160, 6].rgba.r < 160 # the top bar darkens the red
      proc filledTo(image: Image, along: float): bool =
        # The seek bar's sky blue that far along, not its grey track.
        image[TrackLeft + int(along * TrackWidth), TrackY].rgba.g > 150
      check scene.tapAt(160, 60) == @["pointerDown", "pointerUp", "tap"]
      var (controls, _) = scene.draw()
      if not controls.barUp:
        discard scene.tapAt(160, 60)
        controls = scene.draw()[0]
      check controls.barUp
      controls.shot("video-player-scrub-controls")
      # The knob, at the bar's start, dragged to four fifths and let go: the
      # video goes there, blue. The press is the scene's at once (no edge of
      # the screen's), and the swipe right the finger makes as it lifts is the
      # bar's: it was this video from its start.
      check scene.touch("pointerDown", TrackLeft - 4, BarY) == @["pointerDown"]
      discard scene.touch("pointerMove", 120, BarY)
      let (dragging, _) = scene.draw()
      dragging.shot("video-player-scrubbing")
      check dragging.color() == "red" # not there until it lets go
      check dragging.barUp and dragging.filledTo(0.25) # the knob follows the finger
      let fourFifths = TrackLeft + int(0.8 * TrackWidth)
      discard scene.touch("pointerMove", fourFifths, BarY + 30) # off the bar: still its
      check scene.touch("pointerUp", fourFifths, BarY + 30) == @["pointerUp", "swipe"]
      now = scene.play(10, proc(image: Image): bool = image.color() == "blue")
      check now.color() == "blue"
      check now.barUp and now.filledTo(0.75) # the controls stay
      # Back to 55 %, the swipe left it also is: there (13 s, still blue, the
      # bar filled to it), not the next video (this one again, from its start).
      discard scene.touch("pointerDown", fourFifths + 3, BarY)
      discard scene.touch("pointerMove", 150, BarY)
      check scene.touch("pointerUp", TrackLeft + int(0.55 * TrackWidth), BarY) == @["pointerUp", "swipe"]
      now = scene.play(5, proc(image: Image): bool = image.filledTo(0.45) and not image.filledTo(0.65))
      check now.filledTo(0.45) and not now.filledTo(0.65)
      check now.color() == "blue"
      # A tap on the bar goes there and keeps the controls up: 85 %.
      check scene.tapAt(TrackLeft + int(0.85 * TrackWidth), BarY) == @["pointerDown", "pointerUp", "tap"]
      now = scene.play(5, proc(image: Image): bool = image.filledTo(0.8))
      check now.filledTo(0.8)
      check now.barUp
      # A double tap on the left: 10 seconds back, red (about 10 s in).
      check scene.tapAt(30, 90) & scene.tapAt(30, 90) ==
        @["pointerDown", "pointerUp", "tap", "pointerDown", "pointerUp", "tap", "doubleTap"]
      now = scene.play(10, proc(image: Image): bool = image.color() == "red")
      check now.color() == "red"
      check problems.len == 0
      if problems.len > 0: echo problems

      # Two videos: a swipe left goes to the next, the frame's back (a swipe
      # in from the edge) to the one before.
      problems = @[]
      scene = load("Video player", "video-player", %*{"folder": "videos", "repeat": "one"})
      discard scene.play(20, proc(image: Image): bool = image.color() == "red")
      discard scene.touch("pointerDown", 250, 90)
      discard scene.touch("pointerMove", 150, 90)
      check scene.touch("pointerUp", 60, 90) == @["pointerUp", "swipe"]
      now = scene.play(10, proc(image: Image): bool = image.color() == "blue")
      check now.color() == "blue"
      scene.send("back", %*{})
      now = scene.play(10, proc(image: Image): bool = image.color() == "red")
      check now.color() == "red"
      # Space pauses: the picture stays and the controls stay up.
      scene.key("Space", " ")
      let (paused, _) = scene.draw()
      paused.shot("video-player-paused")
      check paused[160, 6].rgba.r < 160 # under the top bar
      check problems.len == 0
      if problems.len > 0: echo problems

  test "Files plays a video it opens":
    if not haveFfmpeg:
      skip()
    else:
      problems = @[]
      let scene = load("Files", "asset-browser", %*{"spot": {"dir": "videos", "page": 1, "open": "videos/b.mp4"}})
      let image = scene.play(20, proc(image: Image): bool = image.color() == "blue")
      image.shot("files-video")
      check image.color() == "blue"
      check scene.state{"spot"}{"open"}.getStr() == "videos/b.mp4"
      check problems.len == 0
      if problems.len > 0: echo problems

  test "Files shows a frame of a video as its thumbnail":
    if not haveFfmpeg:
      skip()
    else:
      problems = @[]
      let scene = load("Files", "asset-browser", %*{"spot": {"dir": "videos", "page": 1}})
      var image: Image
      for i in 0 ..< 6:
        image = scene.draw().image
      image.shot("files-thumbnails")
      var red, blue = 0
      for y in countup(0, 179, 3):
        for x in countup(0, 319, 3):
          case image.color(x, y)
          of "red": inc red
          of "blue": inc blue
          else: discard
      check red > 30 and blue > 30
      check problems.len == 0

  test "Slow movie steps through the film, and starts it again at its end":
    if not haveFfmpeg:
      skip()
    else:
      problems = @[]
      let scene = load("Slow movie", "slow-movie", %*{"file": "film.mp4", "step": 1.2, "caption": false})
      var seen: seq[string]
      for i in 0 ..< 3:
        let (image, wait) = scene.draw()
        seen.add image.color()
        check wait < 0 # its own interval, never a video's pace
      check seen == @["red", "blue", "red"]
      check problems.len == 0
      if problems.len > 0: echo problems

  proc serve(port: int): Process =
    ## A web server over the clips, with Range requests as a real one has
    ## (an MP4 whose index is at its end is read with a seek), and a
    ## stand-in for Immich: two videos in a random search, each one's stream
    ## only with the key.
    writeFile(assets / "server.py", ServerPy)
    result = startProcess("python3", args = [assets / "server.py", $port, assets / "videos"],
      options = {poUsePath, poStdErrToStdOut})
    sleep(700)

  test "Video from URL plays a file over HTTP":
    if not haveFfmpeg or findExe("python3").len == 0:
      skip()
    else:
      problems = @[]
      let port = 18000 + getCurrentProcessId() mod 1000
      let server = serve(port)
      try:
        let scene = load("Video from URL", "video-url", %*{"url": "http://127.0.0.1:" & $port & "/files/b.mp4"})
        let image = scene.play(30, proc(image: Image): bool = image.color() == "blue")
        image.shot("video-url")
        check image.color() == "blue"
        check problems.len == 0
        if problems.len > 0: echo problems
      finally:
        server.terminate()
        discard server.waitForExit()
        server.close()

  test "Video from URL: a tap pauses a file under a large mark, and never a live stream":
    if not haveFfmpeg or findExe("python3").len == 0:
      skip()
    else:
      problems = @[]
      let port = 21000 + getCurrentProcessId() mod 1000
      let base = "http://127.0.0.1:" & $port
      let server = serve(port)
      proc mark(image: Image): bool =
        # The two white bars, and the dark disc between them.
        let gap = image[160, 90].rgba
        for x in [153, 167]:
          let c = image[x, 90].rgba
          if c.r < 200 or c.g < 200 or c.b < 200: return false
        gap.r < 80 and gap.g < 80
      proc tap(scene: FrameScene) =
        scene.send("tap", %*{"x": 160, "y": 90})
      try:
        let scene = load("Video from URL", "video-url", %*{"url": base & "/files/b.mp4"})
        let playing = scene.play(30, proc(image: Image): bool = image.color() == "blue")
        check not playing.mark()
        # The app reads "playing" the render after the first picture's.
        discard scene.draw()
        scene.tap()
        let paused = scene.draw().image
        paused.shot("video-url-paused")
        check paused.mark()
        scene.tap()
        check scene.play(10, proc(image: Image): bool = image.color() == "blue").color() == "blue"

        # Paused as a file, then pointed at a stream: the stream plays.
        scene.tap()
        check scene.draw().image.mark()
        scene.state["url"] = %(base & "/live")
        let live = scene.play(30, proc(image: Image): bool = image.color() == "blue" and not image.mark())
        check live.color() == "blue"
        discard scene.draw()
        scene.tap()
        let after = scene.play(1)
        after.shot("video-url-live")
        check after.color() == "blue"
        check not after.mark()
        check problems.len == 0
        if problems.len > 0: echo problems
      finally:
        server.terminate()
        discard server.waitForExit()
        server.close()

  test "Immich videos plays the server's videos with its key, one after another":
    if not haveFfmpeg or findExe("python3").len == 0:
      skip()
    else:
      problems = @[]
      let port = 19000 + getCurrentProcessId() mod 1000
      let server = serve(port)
      try:
        let scene = load("Immich videos", "immich-videos")
        scene.frameConfig.settings = %*{"immich": {"url": "http://127.0.0.1:" & $port, "apiKey": "secret"}}
        var seen: seq[string]
        let last = scene.play(30, proc(image: Image): bool =
          let c = image.color()
          if c in ["red", "blue"] and (seen.len == 0 or seen[^1] != c):
            seen.add c
          seen.len >= 2)
        last.shot("immich-videos")
        check seen.len >= 2
        check problems.len == 0
        if problems.len > 0: echo problems
      finally:
        server.terminate()
        discard server.waitForExit()
        server.close()

  test "Archive films plays like a film: a tap pauses, buttons for the film before and after, a bar to drag":
    if not haveFfmpeg or findExe("python3").len == 0:
      skip()
    else:
      problems = @[]
      let port = 20000 + getCurrentProcessId() mod 1000
      let server = serve(port)
      try:
        # archive.org is the stand-in server: "long" (12 s red, 12 s blue)
        # and "short" (6 s green) found by turns.
        let scenes = repoScenes(Samples / "Archive films" / "scenes.json")
        let sources = scenes[0]["apps"]["archiveFilms"]["sources"]
        const Real = "const ARCHIVE = 'https://archive.org'"
        doAssert Real in sources["app.tsx"].getStr()
        sources["app.tsx"] = %sources["app.tsx"].getStr().replace(Real, "const ARCHIVE = 'http://127.0.0.1:" & $port & "'")
        setUploadedInterpretedScenes(parseInterpretedScenes($(%*[scenes[0]])))
        resetInterpretedScenes()
        let config = frame()
        logger.frameConfig = config
        let scene = init("archive-films".SceneId, config, logger, %*{"titles": false})
        # The picture left of the buttons, the top bar, and the buttons'
        # row of a 320x180 frame: the film before, pause, the film after.
        proc film(image: Image): string = image.color(60, 90)
        proc barUp(image: Image): bool = image[60, 6].rgba.r < 160 and image[60, 6].rgba.g < 100
        const RowY = 82
        const PrevX = 113
        const NextX = 207
        var now = scene.play(20, proc(image: Image): bool = image.film == "red")
        check now.film == "red"
        check not now.barUp
        # A tap on the picture pauses it, never the next film, and shows the
        # controls, which stay while it is paused.
        check scene.tapAt(60, 90) == @["pointerDown", "pointerUp", "tap"]
        now = scene.play(5)
        now.shot("archive-films-paused")
        check now.film == "red"
        check now.barUp
        # Another tap plays it again, and the controls go by themselves.
        discard scene.tapAt(60, 90)
        now = scene.play(8, proc(image: Image): bool = not image.barUp)
        check not now.barUp
        check now.film == "red"
        # The controls (and a pause), then the film after: the short one.
        discard scene.tapAt(60, 90)
        now = scene.draw()[0]
        check now.barUp
        check scene.tapAt(NextX, RowY) == @["pointerDown", "pointerUp", "tap"]
        now = scene.play(10, proc(image: Image): bool = image.film == "green")
        now.shot("archive-films-next")
        check now.film == "green"
        # The film before: the long one again, where it was (red).
        discard scene.tapAt(PrevX, RowY)
        now = scene.play(10, proc(image: Image): bool = image.film == "red")
        check now.film == "red"
        # Its bar dragged to four fifths and let go: 19 s in, blue.
        let fourFifths = TrackLeft + int(0.8 * TrackWidth)
        check scene.touch("pointerDown", TrackLeft - 4, BarY) == @["pointerDown"]
        discard scene.touch("pointerMove", 120, BarY)
        let (dragging, _) = scene.draw()
        dragging.shot("archive-films-scrubbing")
        check dragging.film == "red" # not there until it lets go
        discard scene.touch("pointerMove", fourFifths, BarY)
        check scene.touch("pointerUp", fourFifths, BarY) == @["pointerUp", "swipe"]
        now = scene.play(10, proc(image: Image): bool = image.film == "blue")
        check now.film == "blue"
        # The keys: next is the film after (the short one, kept), and the
        # frame's back the one before.
        runEvent(scene, ExecutionContext(scene: scene, event: "button", payload: %*{"action": "press", "role": "next",
          "label": "C"}, loopIndex: 0, loopKey: ".", nextSleep: -1))
        now = scene.play(10, proc(image: Image): bool = image.film == "green")
        check now.film == "green"
        scene.send("back", %*{})
        now = scene.play(10, proc(image: Image): bool = image.film == "blue")
        check now.film == "blue"
        check problems.len == 0
        if problems.len > 0: echo problems
      finally:
        server.terminate()
        discard server.waitForExit()
        server.close()

  test "Video player plays in a window of a desktop, and paces the frame":
    if not haveFfmpeg:
      skip()
    else:
      problems = @[]
      # A desktop: the scene it wraps on the left, a window of the Video
      # player on the right, as the windowed layouts draw one (hostSceneFor).
      let desk = %*{"id": "tests/desk", "name": "Desk", "settings": {"execution": "interpreted",
        "refreshInterval": 300, "backgroundColor": "#ffffff", "isLayout": true}, "fields": [],
        "apps": {"desk": {"name": "desk", "category": "data", "version": "1.0.0", "fields": [],
          "output": [{"name": "image", "type": "image"}], "sources": {"config.json": "{}", "app.tsx":
            "export function get(app) { return (<div className=\"relative w-full h-full bg-white\">" &
            "<div className=\"absolute left-0 top-0 w-[100px] h-[180px] flex\"><yield /></div>" &
            "<div className=\"absolute left-[120px] top-[20px] w-[180px] h-[120px] flex\"><Scene id=\"video-player\" /></div>" &
            "</div>) }"}}},
        "nodes": [{"id": "1", "type": "event", "data": {"keyword": "render"}},
          {"id": "2", "type": "app", "data": {"keyword": "desk", "config": {}}},
          {"id": "3", "type": "app", "data": {"keyword": "render/image", "config": {"placement": "stretch"}}}],
        "edges": [{"id": "1", "source": "1", "sourceHandle": "next", "target": "3", "targetHandle": "prev"},
          {"id": "2", "source": "2", "sourceHandle": "fieldOutput", "target": "3", "targetHandle": "fieldInput/image"}]}
      let front = %*{"id": "tests/front", "name": "Front", "settings": {"execution": "interpreted",
        "refreshInterval": 600, "backgroundColor": "#00ff00"}, "fields": [], "apps": {},
        "nodes": [{"id": "1", "type": "event", "data": {"keyword": "render"}}], "edges": [],
        "layout": {"sceneId": "tests/desk", "state": {}}}
      setUploadedInterpretedScenes(parseInterpretedScenes($(%*[desk, front,
        repoScenes(Samples / "Video player" / "scenes.json")[0]])))
      resetInterpretedScenes()
      let config = frame()
      logger.frameConfig = config
      var hosted: seq[FrameScene]
      hostSceneFor = proc(sceneId: SceneId): FrameScene {.closure, gcsafe.} =
        {.cast(gcsafe).}:
          for scene in hosted:
            if scene.id == sceneId: return scene
          result = init(sceneId, config, logger, %*{})
          hosted.add result
      defer: hostSceneFor = nil
      let scene = hostSceneFor("tests/front".SceneId)
      var seen: seq[string]
      var waits: seq[float]
      let deadline = epochTime() + 40
      var last: Image
      while epochTime() < deadline and seen.len < 3:
        let (image, _) = scene.draw()
        last = image
        let c = image.color(210, 80) # the window's middle
        if c in ["red", "blue"] and (seen.len == 0 or seen[^1] != c):
          seen.add c
        # When the frame wakes next: the video's next frame, not the desk's 300 s.
        let wait = scene.refreshInterval
        if c in ["red", "blue"]:
          waits.add wait
        sleep(int(clamp(wait, 0.001, 0.25) * 1000))
      last.shot("video-player-window")
      check seen.len >= 3 and seen[0 .. 2] == @["red", "blue", "red"]
      check last.color(50, 90) != "red" and last.color(50, 90) != "blue" # the wrapped scene's half
      check waits.len > 0 and waits[0] < 1.0
      check problems.len == 0
      if problems.len > 0: echo problems

  proc drawPanel(scene: FrameScene): tuple[image: Image, wait: float] =
    ## As the runner draws a HyperPixel's frame: into the panel's own canvas,
    ## the scenes with a video on a plane due, the planes settled around the
    ## push (runner.nim, video/planes.nim).
    let canvas = panelCanvasFor(320, 180, 320, 180, 0, "")
    markVideoPlaneScenesDue()
    let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, image: canvas,
      hasImage: true, loopIndex: 0, loopKey: ".", nextSleep: -1)
    beginPanelCanvasFrame(canvas)
    let image = render(scene, context)
    endPanelCanvasFrame()
    settlePlanesBefore(true)
    settlePlanesAfter()
    (image, context.nextSleep)

  proc desk(windows: string): JsonNode =
    ## A desktop layout: the scene it wraps on the left, `windows` beside it.
    %*{"id": "tests/desk", "name": "Desk", "settings": {"execution": "interpreted",
      "refreshInterval": 300, "backgroundColor": "#ffffff", "isLayout": true}, "fields": [],
      "apps": {"desk": {"name": "desk", "category": "data", "version": "1.0.0", "fields": [],
        "output": [{"name": "image", "type": "image"}], "sources": {"config.json": "{}", "app.tsx":
          "export function get(app) { return (<div className=\"relative w-full h-full bg-white\">" &
          "<div className=\"absolute left-0 top-0 w-[100px] h-[180px] flex\"><yield /></div>" & windows &
          "</div>) }"}}},
      "nodes": [{"id": "1", "type": "event", "data": {"keyword": "render"}},
        {"id": "2", "type": "app", "data": {"keyword": "desk", "config": {}}},
        {"id": "3", "type": "app", "data": {"keyword": "render/image", "config": {"placement": "stretch"}}}],
      "edges": [{"id": "1", "source": "1", "sourceHandle": "next", "target": "3", "targetHandle": "prev"},
        {"id": "2", "source": "2", "sourceHandle": "fieldOutput", "target": "3", "targetHandle": "fieldInput/image"}]}

  proc plain(id, color: string, layout = ""): JsonNode =
    result = %*{"id": id, "name": id, "settings": {"execution": "interpreted", "refreshInterval": 600,
      "backgroundColor": color}, "fields": [], "apps": {},
      "nodes": [{"id": "1", "type": "event", "data": {"keyword": "render"}}], "edges": []}
    if layout.len > 0:
      result["layout"] = %*{"sceneId": layout, "state": {}}

  test "Video player in a desktop's window: on a plane while nothing covers it, the canvas while a window does":
    if not haveFfmpeg:
      skip()
    else:
      problems = @[]
      useSink()
      reportPanelCanvas(320, 180, PanelCanvasRgb565)
      defer:
        noSink()
        reportPanelCanvas(0, 0, 0)
        discard panelCanvasFor(320, 180, 320, 180, 0, "")
      # The Video player's window at (120, 20), 180x120; another window over
      # its right half while the desk says `cover` (painted after it: on top).
      setUploadedInterpretedScenes(parseInterpretedScenes($(%*[desk(
        "<div className=\"absolute left-[120px] top-[20px] w-[180px] h-[120px] flex\"><Scene id=\"video-player\" /></div>" &
        "{app.state.cover ? <div className=\"absolute left-[220px] top-[60px] w-[90px] h-[90px] flex\"><Scene id=\"tests/cover\" /></div> : null}"),
        plain("tests/front", "#00ff00", "tests/desk"), plain("tests/cover", "#ffff00"),
        repoScenes(Samples / "Video player" / "scenes.json")[0]])))
      resetInterpretedScenes()
      let config = frame()
      logger.frameConfig = config
      var hosted: seq[FrameScene]
      hostSceneFor = proc(sceneId: SceneId): FrameScene {.closure, gcsafe.} =
        {.cast(gcsafe).}:
          for scene in hosted:
            if scene.id == sceneId: return scene
          result = init(sceneId, config, logger, %*{})
          hosted.add result
      defer: hostSceneFor = nil
      let scene = hostSceneFor("tests/front".SceneId)
      proc passes(seconds: float, until: proc(): bool): Image =
        let deadline = epochTime() + seconds
        while epochTime() < deadline:
          let (image, wait) = scene.drawPanel()
          result = image
          if until(): return
          sleep(int(clamp(if wait < 0: 0.05 else: wait, 0.01, 0.25) * 1000))
      # Uncovered: on a plane, where the window puts the picture (16:9 in
      # 180x120: 180x101, 9 down).
      discard passes(40, proc(): bool = showsSoFar() >= 5)
      check showsSoFar() >= 5
      let first = shownAt(-1)
      checkpoint $first.rect
      check first.rect.x == 120 and first.rect.w == 180 and first.rect.h in 100 .. 102 and first.rect.y in 28 .. 30
      # A window over part of it: off before that frame goes up, and the
      # canvas plays it (its left half, the window's yellow on the right).
      scene.wornLayout.state["cover"] = %true
      rhythmMarkDue(scene.wornLayout)
      let hidden = hidesSoFar()
      var shot: Image
      var colors: seq[string]
      discard passes(2, proc(): bool = false)
      let held = showsSoFar()
      check hidesSoFar() > hidden
      shot = passes(30, proc(): bool =
        let c = panelCanvasFor(320, 180, 320, 180, 0, "").color(150, 80)
        if c in ["red", "blue"] and (colors.len == 0 or colors[^1] != c): colors.add c
        colors.len >= 2)
      shot.shot("video-window-covered")
      check colors.len >= 2 # it plays in the canvas
      check showsSoFar() == held # and not on the plane
      check shot.color(260, 100) notin ["red", "blue"] # the covering window is on top
      # The window goes: the plane again.
      scene.wornLayout.state["cover"] = %false
      rhythmMarkDue(scene.wornLayout)
      discard passes(30, proc(): bool = showsSoFar() >= held + 5)
      check showsSoFar() >= held + 5
      check problems.len == 0
      if problems.len > 0: echo problems

  test "Video player in a layout's yield: on a plane where the yield is":
    if not haveFfmpeg:
      skip()
    else:
      problems = @[]
      useSink()
      reportPanelCanvas(320, 180, PanelCanvasRgb565)
      defer:
        noSink()
        reportPanelCanvas(0, 0, 0)
        discard panelCanvasFor(320, 180, 320, 180, 0, "")
      var player = repoScenes(Samples / "Video player" / "scenes.json")[0]
      player["layout"] = %*{"sceneId": "tests/frame", "state": {}}
      let frameLayout = %*{"id": "tests/frame", "name": "Frame", "settings": {"execution": "interpreted",
        "refreshInterval": 300, "backgroundColor": "#ffffff", "isLayout": true}, "fields": [],
        "apps": {"frame": {"name": "frame", "category": "data", "version": "1.0.0", "fields": [],
          "output": [{"name": "image", "type": "image"}], "sources": {"config.json": "{}", "app.tsx":
            "export function get(app) { return (<div className=\"relative w-full h-full bg-white\">" &
            "<div className=\"absolute left-[40px] top-[20px] w-[240px] h-[135px] flex\"><yield /></div>" &
            "</div>) }"}}},
        "nodes": [{"id": "1", "type": "event", "data": {"keyword": "render"}},
          {"id": "2", "type": "app", "data": {"keyword": "frame", "config": {}}},
          {"id": "3", "type": "app", "data": {"keyword": "render/image", "config": {"placement": "stretch"}}}],
        "edges": [{"id": "1", "source": "1", "sourceHandle": "next", "target": "3", "targetHandle": "prev"},
          {"id": "2", "source": "2", "sourceHandle": "fieldOutput", "target": "3", "targetHandle": "fieldInput/image"}]}
      setUploadedInterpretedScenes(parseInterpretedScenes($(%*[frameLayout, player])))
      resetInterpretedScenes()
      let config = frame()
      logger.frameConfig = config
      let scene = init("video-player".SceneId, config, logger, %*{})
      let deadline = epochTime() + 40
      while epochTime() < deadline and showsSoFar() < 5:
        let (_, wait) = scene.drawPanel()
        sleep(int(clamp(if wait < 0: 0.05 else: wait, 0.01, 0.25) * 1000))
      check showsSoFar() >= 5
      let at = shownAt(-1)
      checkpoint $at.rect
      check at.rect.x == 40 and at.rect.y == 20 and at.rect.w == 240 and at.rect.h == 135
      check problems.len == 0
      if problems.len > 0: echo problems

  test "Camera wall and Immich videos say what they need":
    problems = @[]
    let wall = load("Camera wall", "camera-wall")
    let (image, wait) = wall.draw()
    image.shot("camera-wall-empty")
    check wait < 0
    let immich = load("Immich videos", "immich-videos")
    discard immich.draw()
    check problems.len == 0

removeDir(assets)
