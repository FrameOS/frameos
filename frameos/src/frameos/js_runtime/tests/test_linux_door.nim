## `frameos.linux` (docs/linux-door.md, frameos/linux_door.nim): a JavaScript
## app's programs and packages on a Linux frame. Refused without "shell" and
## while the frame shuts the door; a program's argv reaches it as written,
## with no shell between; its time, output and input are held to bounds; a
## package's name is checked before any package manager hears it.

import std/[json, os, strutils, unittest]
import frameos/linux_door
import frameos/types
import frameos/js_runtime/app_runtime
import frameos/values

proc testConfig(): FrameConfig =
  FrameConfig(width: 6, height: 4, rotate: 0, scalingMode: "cover", debug: true, saveAssets: %*false,
    assetsPath: "/tmp")

proc testLogger(config: FrameConfig): Logger =
  var logger = Logger(frameConfig: config, enabled: false)
  logger.log = proc(payload: JsonNode) = discard
  logger.enable = proc() = discard
  logger.disable = proc() = discard
  logger

linuxDoorOpenInTests = true

var
  denyOn = false
  asRoot = false
  rootAccepted = false
  installed: seq[seq[string]]

linuxDoorDenyHook = proc (): bool {.nimcall, gcsafe.} =
  {.cast(gcsafe).}: denyOn
linuxDoorRootHook = proc (): bool {.nimcall, gcsafe.} =
  {.cast(gcsafe).}: asRoot
linuxDoorRootAcceptedHook = proc (): bool {.nimcall, gcsafe.} =
  {.cast(gcsafe).}: rootAccepted
linuxDoorInstallHook = proc (packages: seq[string], timeoutMs: int): JsonNode {.nimcall, gcsafe.} =
  {.cast(gcsafe).}:
    installed.add packages
    %*{"ok": true, "code": 0, "output": "installed " & packages.join(" ")}

suite "frameos.linux":
  let config = testConfig()
  let scene = FrameScene(id: "tests/linux-door".SceneId, frameConfig: config, state: %*{},
    logger: testLogger(config))
  let owner = AppRoot(nodeId: 3.NodeId, nodeName: "door", scene: scene, frameConfig: config)
  let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false,
    loopIndex: 0, loopKey: ".", nextSleep: -1)

  proc call(permissions: JsonNode, expression: string): JsonNode =
    ## {ok, value} or {ok: false, error} of one expression in an app whose
    ## config.json asks for `permissions`.
    let runtime = newJsAppRuntime(category = "data", outputType = "json",
      source = "export function get() { try { const value = " & expression & "; " &
        "return { ok: true, value: value === undefined ? null : value } } " &
        "catch (e) { return { ok: false, error: String(e.message) } } }")
    runtime.shellGrant = shellGrantFromConfig(%*{"permissions": permissions})
    runtime.get(owner, %*{}, context).asJson()

  setup:
    denyOn = false
    asRoot = false
    rootAccepted = false
    installed = @[]

  test "is there on a Linux frame, and refused to an app whose permissions do not ask for shell":
    check call(%*[], "typeof frameos.linux.run")["value"].getStr() == "function"
    for permissions in [%*[], %*["assets", "assets-write", "files", "frame", "code"], %*"shell", newJNull()]:
      let answer = call(permissions, "frameos.linux.run(['true'])")
      check not answer["ok"].getBool()
      check answer["error"].getStr() == "frameos.linux.run: this app's permissions do not include \"shell\""
    check not call(%*["files"], "frameos.linux.install(['cowsay'])")["ok"].getBool()
    check installed.len == 0
    check shellGrantFromConfig(%*{}) == false
    check shellGrantFromConfig(%*{"permissions": ["shell"]})

  test "argv reaches the program as written: no shell reads it":
    let answer = call(%*["shell"], "frameos.linux.run(['printf', '%s|', '$HOME', 'a;b', '*', '`id`', '$(id)'])")
    check answer["ok"].getBool()
    check answer["value"]["code"].getInt() == 0
    check answer["value"]["stdout"].getStr() == "$HOME|a;b|*|`id`|$(id)|"
    # A command line in argv[0] is a program's name nobody has.
    let line = call(%*["shell"], "frameos.linux.run(['echo hi; id'])")["value"]
    check line["code"].getInt() == -1
    check line["error"].getStr() == "no such program: echo hi; id"

  test "the exit code, stderr and stdin":
    let failed = call(%*["shell"], "frameos.linux.run(['ls', '/no/such/folder/here'])")["value"]
    check failed["code"].getInt() != 0
    check failed["stderr"].getStr().len > 0
    let piped = call(%*["shell"], "frameos.linux.run(['cat'], { input: 'into stdin' })")["value"]
    check piped["stdout"].getStr() == "into stdin"
    check call(%*["shell"], "frameos.linux.run(['/bin/sh', '-c', 'exit 3'])")["value"]["code"].getInt() == 3

  test "a program is stopped at its timeout and at its output's size":
    let slow = call(%*["shell"], "frameos.linux.run(['sleep', '5'], { timeout: 1 })")["value"]
    check slow["timedOut"].getBool()
    check slow["code"].getInt() == -1
    let chatty = call(%*["shell"], "frameos.linux.run(['head', '-c', '200000', '/dev/zero'], { maxOutput: 2048 })")["value"]
    check chatty["truncated"].getBool()
    check chatty["stdout"].getStr().len <= 2048 + 8192

  test "what is no program never starts":
    for expression in ["frameos.linux.run([])", "frameos.linux.run()", "frameos.linux.run(['no-such-program-here'])",
        "frameos.linux.run([''])", "frameos.linux.run('ls -l')", "frameos.linux.install('cowsay')"]:
      let answer = call(%*["shell"], expression)
      checkpoint(expression)
      check answer["ok"].getBool()
      check answer["value"]["code"].getInt() == -1
      check answer["value"]["error"].getStr().len > 0
    check runArgv(%*{"argv": ["true", 3]})["error"].getStr() == "argv holds only strings"
    check runArgv(%*{"argv": ["true", "a\0b"]})["code"].getInt() == -1

  test "which finds a program on PATH, or says none":
    let sh = call(%*["shell"], "frameos.linux.which('sh')")["value"].getStr()
    check sh.endsWith("/sh")
    check call(%*["shell"], "frameos.linux.which('no-such-program-here')")["value"].kind == JNull

  test "a package's name is checked before the package manager hears it":
    let answer = call(%*["shell"], "frameos.linux.install(['chromium', 'python3-venv', 'chromium'])")["value"]
    check answer["ok"].getBool()
    check installed == @[@["chromium", "python3-venv"]]
    for bad in ["['-y']", "['--allow-unauthenticated']", "['a; rm -rf /']", "['Chromium']", "['x']", "[]",
        "['../evil']", "['pkg', '-o=APT::Get::AllowUnauthenticated=1']"]:
      let refused = call(%*["shell"], "frameos.linux.install(" & bad & ")")["value"]
      checkpoint(bad)
      check not refused["ok"].getBool()
      check refused["error"].getStr().len > 0
    check installed.len == 1
    check validPackageName("libc6")
    check validPackageName("g++")
    check not validPackageName("-f")

  test "the door is shut while Local network access is off":
    denyOn = true
    let answer = call(%*["shell"], "frameos.linux.run(['true'])")
    check not answer["ok"].getBool()
    check answer["error"].getStr() == "frameos.linux.run: " & DenyRefusal
    check not call(%*["shell"], "frameos.linux.install(['cowsay'])")["ok"].getBool()
    check installed.len == 0

  test "the door is shut while FrameOS runs as root, until the owner accepts it at the panel":
    asRoot = true
    let answer = call(%*["shell"], "frameos.linux.which('sh')")
    check not answer["ok"].getBool()
    check answer["error"].getStr() == "frameos.linux.which: " & RootRefusal
    rootAccepted = true
    check call(%*["shell"], "frameos.linux.run(['true'])")["value"]["code"].getInt() == 0
