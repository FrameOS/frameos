## `frameos.linux` (docs/linux-door.md): a JavaScript app's door to the Linux
## frame it runs on. Not part of the standard library: what only a Linux frame
## can do, for an app that asks, and nothing that works on every host.
##
## - `run(argv)`: a program, its arguments an array handed to exec, never a
##   command line a shell reads; a timeout; stdout, stderr and the exit code
##   back, each held to a size.
## - `install(packages)`: through the package manager the frame has (apt-get on
##   Raspberry Pi OS, as root or through `sudo -n`, the way the Chromium
##   screenshot app installs its browser). A frame without one says so.
## - `which(name)`: a program's path, or nothing.
##
## Who may: an app whose config.json `permissions` has "shell" (the caller
## checks the grant, js_runtime/app_runtime.nim `jsLinux`). The planes read
## that grant off the call (`frameos.linux`) and a cloud never sends such a
## scene (cloud/scene_guard.nim). And the door is shut, whatever the app says:
##
## - while the frame's private-network deny is on (a cloud-managed frame with
##   Local network access off, docs/lan-access.md): the guard holds a request
##   this runtime makes, and a program's own traffic is no request of ours;
## - while FrameOS runs as root and the owner has not accepted that at the
##   panel (the `shellApps` scope of the local-access ceremony, which the
##   Chromium screenshot app already asks for before it runs its browser as
##   root): a program run here runs as the runtime's user.
##
## Every call blocks the thread that renders, as videoFrame and the built-in
## apps that run programs do: long work (an install) belongs in init().

import std/[json, os, posix, strutils]
import frameos/local_access
import frameos/utils/http_client
import frameos/utils/process

const
  DefaultRunTimeoutMs* = 60_000
  MaxRunTimeoutMs* = 30 * 60_000
  DefaultRunOutputBytes* = 64 * 1024
  MaxRunOutputBytes* = 1024 * 1024
  MaxRunArgs* = 256
  MaxRunArgBytes* = 64 * 1024
  MaxRunInputBytes* = 1024 * 1024
  InstallTimeoutMs* = 30 * 60_000
  MaxInstallPackages* = 32
  InstallOutputBytes = 16 * 1024
  DenyRefusal* = "frameos.linux is shut on this frame: Local network access is off, and a program's own " &
    "traffic is no request the frame's guard can hold (docs/lan-access.md)"
  RootRefusal* = "frameos.linux is shut on this frame: FrameOS runs as root here, so a program would run as " &
    "root. Accept that at the panel (POST /api/network/local-access with scope \"shellApps\", confirmed " &
    "with the code shown on the panel), or run FrameOS as the unprivileged frameos user (every release " &
    "image since 9.4 does)."

var
  linuxDoorOffered* = true
    ## Whether an app is handed `frameos.linux` at all. A host test that
    ## stands in for a board without it (the ESP32 sample suite) sets false.
  linuxDoorDenyHook*: proc (): bool {.nimcall, gcsafe.} = nil
    ## Tests: whether the private-network deny is on (the policy otherwise).
  linuxDoorRootHook*: proc (): bool {.nimcall, gcsafe.} = nil
    ## Tests: whether FrameOS runs as root (geteuid otherwise).
  linuxDoorRootAcceptedHook*: proc (): bool {.nimcall, gcsafe.} = nil
    ## Tests: whether the owner accepted running as root (the ceremony otherwise).
  linuxDoorInstallHook*: proc (packages: seq[string], timeoutMs: int): JsonNode {.nimcall, gcsafe.} = nil
    ## Tests and nothing else: what an install answers. Under -d:testing it
    ## refuses unless a test sets it, so no suite that loads a sample asks
    ## apt for a browser (a CI runner with passwordless sudo would install it).

when defined(testing):
  var linuxDoorOpenInTests* = false
    ## A test that runs programs says so: every other test that loads a
    ## sample finds the door shut, so no suite runs a browser it finds on
    ## the machine (what the Chromium screenshot app's test hooks are for).
  linuxDoorInstallHook = proc (packages: seq[string], timeoutMs: int): JsonNode {.nimcall, gcsafe.} =
    %*{"ok": false, "code": -1, "output": "", "error": "packages are not installed in tests"}

proc runningAsRoot(): bool =
  if linuxDoorRootHook != nil: linuxDoorRootHook() else: posix.geteuid() == 0

proc linuxDoorRefusal*(): string {.gcsafe.} =
  ## "" when the door is open on this frame, otherwise why not.
  {.gcsafe.}:
    when defined(testing):
      if not linuxDoorOpenInTests:
        return "frameos.linux is shut in tests"
    let deny = if linuxDoorDenyHook != nil: linuxDoorDenyHook() else: localNetworkPolicySnapshot().active
    if deny:
      return DenyRefusal
    if runningAsRoot():
      let accepted = if linuxDoorRootAcceptedHook != nil: linuxDoorRootAcceptedHook() else: storedAllowShellApps()
      if not accepted:
        return RootRefusal

proc whichProgram*(name: string): string =
  ## The path `run` would start for `name`: as given when it names a path,
  ## else found on PATH; "" when there is none.
  if name.len == 0 or '\0' in name:
    return ""
  if '/' in name:
    return if fileExists(name): name else: ""
  # The link as found, never what it points at: a multi-call program
  # (coreutils, busybox) is told which one it is by the name it is run as.
  findExe(name, followSymlinks = false)

proc clampMs(seconds: JsonNode, default, most: int): int =
  ## Seconds an app asked for, as milliseconds between 1 s and `most`.
  if seconds.isNil or seconds.kind notin {JInt, JFloat}:
    return default
  let ms = (seconds.getFloat() * 1000).int
  clamp(ms, 1000, most)

proc runArgv*(options: JsonNode): JsonNode =
  ## `run(argv, {timeout, input, maxOutput})`: `{code, stdout, stderr,
  ## timedOut, truncated}`, or `{code: -1, error}` when it never started.
  ## `argv` is exec's: the program and its arguments as they are, so `$HOME`,
  ## `;` and `*` reach the program as those characters.
  let argvNode = options{"argv"}
  var argv: seq[string]
  var bytes = 0
  if not argvNode.isNil and argvNode.kind == JArray:
    for item in argvNode:
      if item.kind != JString:
        return %*{"code": -1, "error": "argv holds only strings"}
      let arg = item.getStr()
      if '\0' in arg:
        return %*{"code": -1, "error": "an argument holds a NUL character"}
      bytes += arg.len
      argv.add(arg)
  if argv.len == 0 or argv[0].len == 0:
    return %*{"code": -1, "error": "no program: argv is the program and its arguments, as an array"}
  if argv.len > MaxRunArgs or bytes > MaxRunArgBytes:
    return %*{"code": -1, "error": "argv is too long (" & $MaxRunArgs & " arguments, " & $(MaxRunArgBytes div 1024) & " KB)"}
  let program = whichProgram(argv[0])
  if program.len == 0:
    return %*{"code": -1, "error": "no such program: " & argv[0]}
  let input = options{"input"}.getStr("")
  if input.len > MaxRunInputBytes:
    return %*{"code": -1, "error": "input is too long (" & $(MaxRunInputBytes div 1024) & " KB)"}
  let maxOutput =
    if options{"maxOutput"}.isNil or options{"maxOutput"}.kind notin {JInt, JFloat}: DefaultRunOutputBytes
    else: clamp(options{"maxOutput"}.getFloat().int, 1024, MaxRunOutputBytes)
  let timeoutMs = clampMs(options{"timeout"}, DefaultRunTimeoutMs, MaxRunTimeoutMs)
  try:
    let res = runProcessPiped(program, argv[1 .. ^1], input = input, timeoutMs = timeoutMs,
      maxOutputBytes = maxOutput, maxErrorBytes = maxOutput)
    result = %*{"code": res.exitCode, "stdout": res.output, "stderr": res.errorOutput,
      "timedOut": res.timedOut, "truncated": res.outputExceeded}
  except CatchableError as error:
    result = %*{"code": -1, "error": "could not start " & argv[0] & ": " & error.msg}

proc validPackageName*(name: string): bool =
  ## A Debian package's name (Debian Policy 5.6.1): lowercase letters,
  ## digits, `+`, `-` and `.`, at least two, starting with a letter or digit.
  ## Never an option: a name cannot start with `-`.
  if name.len < 2 or name.len > 100 or name[0] notin {'a'..'z', '0'..'9'}:
    return false
  for c in name:
    if c notin {'a'..'z', '0'..'9', '+', '-', '.'}:
      return false
  true

proc aptRun(apt: string, args: seq[string], timeoutMs: int): PipedProcessResult =
  ## apt-get as root, or through `sudo -n` (never a password prompt) when the
  ## runtime is another user.
  if runningAsRoot():
    runProcessPiped(apt, args, timeoutMs = timeoutMs, maxOutputBytes = InstallOutputBytes,
      maxErrorBytes = InstallOutputBytes)
  else:
    runProcessPiped("sudo", @["-n", apt] & args, timeoutMs = timeoutMs, maxOutputBytes = InstallOutputBytes,
      maxErrorBytes = InstallOutputBytes)

proc installPackages*(options: JsonNode): JsonNode =
  ## `install(packages, {timeout})`: `{ok, code, output}` (the package
  ## manager's last words), or `{ok: false, error}`. Packages already there
  ## are not installed again; one that apt-get does not know sends it to
  ## `update` once, as the Chromium screenshot app does.
  var packages: seq[string]
  let list = options{"packages"}
  if not list.isNil and list.kind == JArray:
    for item in list:
      let name = item.getStr("")
      if not validPackageName(name):
        return %*{"ok": false, "code": -1, "error": "not a package's name: " & $item}
      if name notin packages:
        packages.add(name)
  if packages.len == 0:
    return %*{"ok": false, "code": -1, "error": "no packages: install takes an array of package names"}
  if packages.len > MaxInstallPackages:
    return %*{"ok": false, "code": -1, "error": "at most " & $MaxInstallPackages & " packages at a time"}
  let timeoutMs = clampMs(options{"timeout"}, InstallTimeoutMs, InstallTimeoutMs)
  if linuxDoorInstallHook != nil:
    return linuxDoorInstallHook(packages, timeoutMs)
  let apt = findExe("apt-get", followSymlinks = false)
  if apt.len == 0:
    return %*{"ok": false, "code": -1,
      "error": "this frame has no package manager FrameOS installs with (apt-get): a Buildroot image's software is its image's"}
  # What is installed already is left as it is (a second call is cheap).
  var missing: seq[string]
  let query = findExe("dpkg-query", followSymlinks = false)
  for name in packages:
    if query.len > 0:
      let status = runProcessPiped(query, @["-W", "-f=${Status}", name], timeoutMs = 10_000,
        maxOutputBytes = 1024, maxErrorBytes = 1024)
      if status.exitCode == 0 and status.output.contains("install ok installed"):
        continue
    missing.add(name)
  if missing.len == 0:
    return %*{"ok": true, "code": 0, "output": "already installed"}
  var res = aptRun(apt, @["install", "-y"] & missing, timeoutMs)
  if res.exitCode != 0 and not res.timedOut:
    discard aptRun(apt, @["update"], timeoutMs)
    res = aptRun(apt, @["install", "-y"] & missing, timeoutMs)
  let output = (res.output & res.errorOutput).strip()
  result = %*{"ok": res.exitCode == 0, "code": res.exitCode, "output": output}
  if res.timedOut:
    result["error"] = %*("apt-get did not finish in " & $(timeoutMs div 1000) & " s")
  elif res.exitCode != 0:
    result["error"] = %*("apt-get could not install " & missing.join(" ") & " (exit code " & $res.exitCode & ")")
