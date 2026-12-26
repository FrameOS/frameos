## A video and a sound from the network on a frame whose scenes may not reach
## its local network (docs/lan-access.md "A child process"): a real ffmpeg
## and ffprobe (skipped where there are none) against two servers on
## 127.0.0.1, "front" (the address the URL was checked against, which also
## answers a redirect to the other) and "inner" (a device on the LAN, which
## must never hear from a held child).
##
## The children are started as the runtime starts them, through `held`, and
## this binary is the guard they are started through (net_guard.nim).

import std/[atomics, net, os, osproc, streams, strutils, unittest]
import pixie
import frameos/net_guard
import frameos/sound
import frameos/types
import frameos/config
import ../player

runNetGuardIfAsked()

let dir = getTempDir() / "frameos-video-guard-test-" & $getCurrentProcessId()
createDir(dir)
let clip = dir / "clip.mp4"
let tune = dir / "tune.wav"
let haveFfmpeg = findExe("ffmpeg").len > 0 and findExe("ffprobe").len > 0

if haveFfmpeg:
  # Two seconds of blue, its index first so that it plays as it downloads,
  # and half a second of a tone.
  var made = execCmdEx("ffmpeg -hide_banner -loglevel error -y -f lavfi -i color=c=blue:size=320x180:rate=10:duration=2 " &
    "-pix_fmt yuv420p -c:v mpeg4 -movflags +faststart " & quoteShell(clip))
  doAssert made.exitCode == 0, made.output
  made = execCmdEx("ffmpeg -hide_banner -loglevel error -y -f lavfi -i sine=frequency=440:duration=0.5 " &
    "-c:a pcm_s16le " & quoteShell(tune))
  doAssert made.exitCode == 0, made.output

# ------------------------------------------------------------- the servers

const Front = 0
const Inner = 1
var ports: array[2, Atomic[int]]
var hits: array[2, Atomic[int]]
var servers: array[2, Thread[int]]

proc serve(which: int) {.thread.} =
  var server = newSocket()
  server.setSockOpt(OptReuseAddr, true)
  server.bindAddr(Port(0), "127.0.0.1")
  server.listen()
  ports[which].store(server.getLocalAddr()[1].int)
  while true:
    var client: Socket
    server.accept(client)
    var path = "/"
    try:
      let request = client.recvLine(timeout = 5000).splitWhitespace()
      if request.len >= 2: path = request[1]
      while true:
        let line = client.recvLine(timeout = 5000)
        if line == "\r\n" or line.len == 0: break
    except CatchableError:
      client.close()
      continue
    if path == "/quit":
      client.close()
      break
    hits[which].atomicInc()
    try:
      if which == Front and path.startsWith("/moved"):
        # To the device on the LAN, as a server anywhere can answer.
        client.send("HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:" & $ports[Inner].load() &
          path.replace("/moved", "/file") & "\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
      else:
        var body = ""
        {.cast(gcsafe).}:
          body = readFile(if path.endsWith(".wav"): tune else: clip)
        client.send("HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: " & $body.len &
          "\r\nConnection: close\r\n\r\n")
        client.send(body)
    except CatchableError:
      discard
    client.close()
  server.close()

proc stopServers() =
  for which in [Front, Inner]:
    try:
      let client = newSocket()
      client.connect("127.0.0.1", Port(ports[which].load()))
      client.send("GET /quit HTTP/1.1\r\n\r\n")
      client.close()
    except CatchableError:
      discard
    joinThread(servers[which])

for which in [Front, Inner]:
  createThread(servers[which], serve, which)
for which in [Front, Inner]:
  while ports[which].load() == 0:
    sleep(5)

proc frontUrl(path: string): string =
  "http://127.0.0.1:" & $ports[Front].load() & path

proc free(path: string): VideoSource =
  ## As spawn_guard makes it with the deny off: nothing held.
  VideoSource(input: frontUrl(path), scheme: "http")

proc heldTo(path: string): VideoSource =
  ## As spawn_guard makes it while the deny is on: the address the check was
  ## made against is the one it may reach (here the policy's exempt host,
  ## being on this machine).
  VideoSource(input: frontUrl(path), scheme: "http", denyActive: true,
    reach: @["127.0.0.1:" & $ports[Front].load()])

const Refused = "Local network access is off for this frame, so 127.0.0.1 cannot be reached. " &
  "Turn on local network access in the frame settings."

proc blue(image: Image): bool =
  let c = image[image.width div 2, image.height div 2].rgba
  c.b > 200 and c.r < 60

proc playUntil(player: VideoPlayer, seconds: float, stopWhen: proc(p: VideoPlayer): bool): int =
  let deadline = nowSeconds() + seconds
  while nowSeconds() < deadline:
    if player.take(64, 36, vfFill, nil):
      inc result
    if stopWhen(player):
      return
    let wait = player.nextFrameIn()
    sleep(int(clamp(if wait < 0: 0.02 else: wait, 0.001, 0.1) * 1000))

# Where the kernel or a container will not hold a child, the runtime starts
# none (the last test); the tests of a held one have nothing to look at.
let holds = block:
  # Started as the runtime starts one, with no shell between (the guard is
  # /proc/self/exe: this binary).
  let child = guardedCommand("/bin/sh", @["-c", "true"], @["127.0.0.1:9"])
  var p = startProcess(child.command, args = child.args, options = {})
  let said = p.errorStream.readAll()
  let code = p.waitForExit()
  p.close()
  if code != 0:
    echo "video guard: this system cannot hold a child, skipping the held tests: ", said.strip()
  code == 0

suite "a video held to the frame's local network access":
  test "with the deny off a redirect is followed as it always was":
    if not haveFfmpeg:
      skip()
    else:
      let before = hits[Inner].load()
      var error = ""
      let still = videoStill(free("/moved.mp4"), "moved.mp4", 0.5, 64, 36, vfCover, nil, error)
      check error == ""
      check not still.isNil and still.blue
      check hits[Inner].load() > before
      # And nothing of the guard was in its command line.
      let child = free("/moved.mp4").held(ffmpegCommand(), @["-version"])
      check child.command == ffmpegCommand()
      check child.args == @["-version"]

  test "held, it plays from the address it was checked against":
    if not (haveFfmpeg and holds):
      skip()
    else:
      var error = ""
      let still = videoStill(heldTo("/file.mp4"), "file.mp4", 0.5, 64, 36, vfCover, nil, error)
      check error == ""
      check not still.isNil and still.blue
      let probe = probeVideo(heldTo("/file.mp4"), "file.mp4")
      check probe.ok
      check probe.width == 320 and probe.height == 180
      let player = newVideoPlayer(heldTo("/file.mp4"), "file.mp4", loop = false, maxFps = 30, startAt = 0)
      let frames = player.playUntil(30, proc(p: VideoPlayer): bool = p.state in ["ended", "error"])
      check player.state == "ended"
      check frames > 0
      player.close()

  test "held, a redirect to the local network is not followed, and the frame says why":
    if not (haveFfmpeg and holds):
      skip()
    else:
      let before = hits[Inner].load()
      var error = ""
      let still = videoStill(heldTo("/moved.mp4"), "moved.mp4", 0.5, 64, 36, vfCover, nil, error)
      check still.isNil
      check error == Refused
      error = ""
      check videoStillFile(heldTo("/moved.mp4"), "moved.mp4", 0.5, error) == ""
      check error == Refused
      let probe = probeVideo(heldTo("/moved.mp4"), "moved.mp4")
      check not probe.ok
      check probe.error == Refused
      let player = newVideoPlayer(heldTo("/moved.mp4"), "moved.mp4", loop = false, maxFps = 30, startAt = 0)
      discard player.playUntil(30, proc(p: VideoPlayer): bool = p.state == "error")
      check player.state == "error"
      check player.status.error == Refused
      player.close()
      # The device on the LAN heard from none of them.
      check hits[Inner].load() == before

  test "held, a sound's redirect is refused the same way":
    if not (haveFfmpeg and holds):
      skip()
    else:
      # The mixer on no device, as test_sound.nim runs it.
      soundTestMode(" 0 [Headphones    ]: bcm2835_headpho - bcm2835 Headphones\n" &
        "                      bcm2835 Headphones\n")
      applySound(FrameConfig(deviceConfig: DeviceConfig(volume: 100)))
      let before = hits[Inner].load()
      var error = ""
      var source = heldTo("/moved.wav")
      var child = source.held(ffmpegCommand(), soundArgs(source, 0, false))
      var player = startSound(child.command, child.args, skMedia, 1.0, false, error)
      check not player.isNil
      for i in 0 ..< 1500:
        if player.state in {spFailed, spEnded}: break
        sleep(10)
      check player.state == spFailed
      check player.error == Refused
      player.stop()
      check hits[Inner].load() == before
      # From the address it was checked against it plays to its end.
      source = heldTo("/file.wav")
      child = source.held(ffmpegCommand(), soundArgs(source, 0, false))
      player = startSound(child.command, child.args, skMedia, 1.0, false, error)
      check not player.isNil
      for i in 0 ..< 1500:
        if player.state in {spFailed, spEnded}: break
        sleep(10)
      check player.state == spEnded
      player.stop()

  test "held, an ffmpeg that is not there says so as it does unheld":
    putEnv("FRAMEOS_FFMPEG", dir / "no-ffmpeg-here")
    var error = ""
    check videoStill(heldTo("/file.mp4"), "file.mp4", 0.5, 64, 36, vfCover, nil, error).isNil
    check "not installed" in error
    delEnv("FRAMEOS_FFMPEG")

  test "every child that is given a source is started through held()":
    # The lines of the two modules that start ffmpeg or ffprobe, less the
    # ones that hold: what is left reads no source (it asks ffmpeg what it
    # can do, or records the microphone). A new line here is a new child:
    # give it `source.held(...)` unless it truly opens nothing of a scene's.
    const sources = [staticRead("../player.nim"), staticRead("../../js_runtime/js_video.nim")]
    var unheld: seq[string]
    for source in sources:
      for line in source.splitLines():
        let code = line.strip()
        if code.startsWith("#") or code.startsWith("proc ff"):
          continue
        if ("ffmpegCommand()" in code or "ffprobeCommand()" in code) and ".held(" notin code:
          unheld.add(code)
    check unheld == @[
      "let command = ffmpegCommand()",
      "let run = runProcessPiped(ffmpegCommand(), @args, timeoutMs = 5000, maxOutputBytes = 256 * 1024,",
      "runProcessPiped(ffmpegCommand(), @args, timeoutMs = 5000, maxOutputBytes = 4096,",
      "var child = (command: ffmpegCommand(), args: args)",
      "while not probe.ok and isLiveScheme(arg.source.scheme) and findExe(ffprobeCommand()).len > 0:",
      "let listed = runProcessPiped(ffmpegCommand(), @[\"-hide_banner\", \"-encoders\"], timeoutMs = 10000).output",
      "command = ffmpegCommand())",
    ]

stopServers()
removeDir(dir)
