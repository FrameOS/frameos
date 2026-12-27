## A child process held to the frame's Local network access (docs/lan-access.md
## "A child process").
##
## spawn_guard.nim checks and pins the address a child's FIRST request goes
## to. What the child opens after that (an HTTP or RTSP redirect, a name it
## resolves itself) the runtime never sees, and ffmpeg has no option, in any
## version, that keeps it from following a redirect. So while the deny is on,
## such a child is started through this binary's own `net-guard` command:
##
##   frameos net-guard --reach 203.0.113.7:443 -- ffmpeg <its arguments>
##
## which puts every connect of the program under the rule the HTTP client
## has (`isPrivateNetworkAddress`, the one copy of it) and then becomes that
## program: the same pid, pipes and signals, so whoever started it stops and
## reads it as before. The holding itself is net_guard/fos_net_guard.c (a
## seccomp filter whose supervisor asks `guardAsk` here).
##
## With the deny off nothing of this runs: `guardedCommand` hands back the
## command it was given.

import std/os

const NetGuardCommand* = "net-guard"
  ## The runtime's command line for it (frameos.nim), and a test binary's.

const NetGuardRefusalStart* = "Local network access is off for this frame"
  ## How a line of the guard's on the child's stderr starts: the words every
  ## refusal of the deny starts with (http_client.nim `LanAccessOffStart`,
  ## which is not there on every build this module is).

const netGuardBuilt* = defined(linux) and not defined(android) and
  not defined(frameosEmbedded) and not defined(frameosWasm)
  ## An Android frame's sound and video are its app's, not a child's.

when netGuardBuilt:
  import std/[net, posix, strutils]
  import frameos/utils/http_client

  static: doAssert NetGuardRefusalStart == LanAccessOffStart

  const guardDir = currentSourcePath().parentDir / "net_guard"
  {.passC: "-I" & guardDir.}
  {.compile: "net_guard/fos_net_guard.c".}

  type NetGuardAsk = proc(address: cstring, port: cint): cint {.cdecl.}
  # `ask` is a `fos_net_guard_ask_t` (const char * address); Nim's cstring is
  # char *, and GCC 14 and newer refuse that mismatch, so the callback is
  # passed as an untyped pointer (as burrito.nim does its module loader).
  proc fos_net_guard_hold(ask: pointer): cint {.importc, header: "fos_net_guard.h".}
  proc fos_net_guard_built(): cint {.importc, header: "fos_net_guard.h".}

  const
    DnsPort = 53
    RefusalsSaid = 4 ## how many refused addresses are named on stderr

  proc plainAddress(address: string): string =
    ## One spelling of an address, for comparing: no brackets, no zone, an
    ## IPv4 address in IPv6 clothes (::ffff:1.2.3.4) as the IPv4 it is. ""
    ## for what is no address.
    var text = address.strip()
    if text.startsWith("[") and text.endsWith("]"):
      text = text[1 ..< text.high]
    let zone = text.find('%')
    if zone >= 0:
      text = text[0 ..< zone]
    try:
      let ip = parseIpAddress(text)
      if ip.family == IpAddressFamily.IPv6:
        let b = ip.address_v6
        var mapped = b[10] == 0xff and b[11] == 0xff
        for i in 0 .. 9:
          if b[i] != 0: mapped = false
        if mapped:
          return $b[12] & "." & $b[13] & "." & $b[14] & "." & $b[15]
      $ip
    except ValueError:
      ""

  proc parseReach(entry: string): tuple[address: string, port: int] =
    let colon = entry.rfind(':')
    if colon <= 0:
      return ("", 0)
    try:
      (plainAddress(entry[0 ..< colon]), parseInt(entry[colon + 1 .. ^1]))
    except ValueError:
      ("", 0)

  proc nameservers*(resolvConf: string): seq[string] =
    ## The resolvers this machine asks: the child resolves the names a
    ## redirect sends it to, and a home's resolver is its router. The libc's
    ## own default where the file names none.
    for line in resolvConf.splitLines():
      let words = line.splitWhitespace()
      if words.len >= 2 and words[0] == "nameserver":
        let address = plainAddress(words[1])
        if address.len > 0 and address notin result:
          result.add(address)
    if result.len == 0:
      result = @["127.0.0.1", "::1"]

  proc guardAllows*(reach: openArray[tuple[address: string, port: int]], resolvers: openArray[string],
      address: string, port: int): bool =
    ## The rule a held child's connect is put to. The address its first
    ## request was checked against (which may be a private one the policy
    ## exempts: the provider's own endpoint); DNS to this machine's
    ## resolvers; and otherwise what the HTTP client lets a scene reach
    ## while the deny is on.
    let plain = plainAddress(address)
    if plain.len == 0:
      return false
    for entry in reach:
      if entry.port == port and entry.address == plain:
        return true
    if port == DnsPort and plain in resolvers:
      return true
    not isPrivateNetworkAddress(plain)

  proc cannotHold(why: string): string =
    ## What a child that could not be held fails with: nothing was started.
    ## The start is lanAccessOffMessage's, which the logs panel knows.
    NetGuardRefusalStart & ", and this system cannot hold a video or a sound from the network to that (" &
      why & "). Turn on local network access in the frame settings."

  var
    guardReach: seq[tuple[address: string, port: int]]
    guardResolvers: seq[string]
    guardRefused: seq[string]

  proc guardAsk(address: cstring, port: cint): cint {.cdecl.} =
    ## Runs in the supervisor, a process of its own under the same filter:
    ## nothing here may open a socket.
    try:
      let text = $address
      if port >= 0 and guardAllows(guardReach, guardResolvers, text, port.int):
        return 1
      # Said where the child's own errors go, as one of ffmpeg's fatal lines,
      # so both of the runtime's readers of that pipe take it for the reason.
      if guardRefused.len < RefusalsSaid and text notin guardRefused:
        guardRefused.add(text)
        stderr.writeLine("[fatal] " & (if port >= 0: lanAccessOffMessage(text, text)
          else: cannotHold("it lets no process read another's memory")))
        stderr.flushFile()
    except CatchableError:
      discard
    0

  proc kernelHolds(): bool =
    ## Linux 5.5 has what the supervisor answers with ("go on").
    var name: Utsname
    if uname(name) != 0:
      return false
    let release = $cast[cstring](addr name.release[0])
    let parts = release.split({'.', '-', '+'})
    try:
      let major = parseInt(parts[0])
      let minor = if parts.len > 1: parseInt(parts[1]) else: 0
      major > 5 or (major == 5 and minor >= 5)
    except ValueError:
      false

proc guardedCommand*(command: string, args: seq[string], reach: seq[string]): tuple[command: string, args: seq[string]] =
  ## What to start so that `command` runs held to the frame's local network
  ## rule: itself with nothing to reach (`reach` empty: the deny is off, or
  ## the source is a file), else this binary's `net-guard` in front of it.
  ## `reach` is the address the first request was checked against (spawn_guard.nim).
  result = (command, args)
  when netGuardBuilt:
    if reach.len == 0:
      return
    # A program that is not there fails as it does unheld ("ffmpeg is not
    # installed on this frame"), not as a held one that could not start.
    let there = if command.contains('/'): fileExists(command) else: findExe(command).len > 0
    if not there:
      return
    # The running binary itself, whatever is at its path by now (an update
    # swaps the file).
    result.command = if fileExists("/proc/self/exe"): "/proc/self/exe" else: getAppFilename()
    result.args = @[NetGuardCommand]
    for entry in reach:
      result.args.add("--reach")
      result.args.add(entry)
    result.args.add("--")
    result.args.add(command)
    result.args.add(args)

proc runNetGuard*(args: seq[string]): int =
  ## `frameos net-guard [--reach <address>:<port>]... -- <command> [arguments]`:
  ## never returns when it works (it becomes the command). 126 when the
  ## command could not be held, 127 when it could not be started, as a shell
  ## says them; either way nothing ran unheld.
  when netGuardBuilt:
    var i = 0
    guardReach = @[]
    while i < args.len and args[i] != "--":
      if args[i] == "--reach" and i + 1 < args.len:
        let entry = parseReach(args[i + 1])
        if entry.address.len == 0:
          stderr.writeLine("[fatal] net-guard: not an address and a port: " & args[i + 1])
          return 126
        guardReach.add(entry)
        i += 2
      else:
        stderr.writeLine("[fatal] net-guard: unknown argument " & args[i])
        return 126
    if i + 1 >= args.len:
      stderr.writeLine("[fatal] net-guard: no command after --")
      return 126
    let command = args[i + 1]
    var resolvConf = ""
    try:
      resolvConf = readFile("/etc/resolv.conf")
    except CatchableError:
      discard
    guardResolvers = nameservers(resolvConf)
    guardRefused = @[]
    if fos_net_guard_built() == 0 or not kernelHolds():
      stderr.writeLine("[fatal] " & cannotHold("it takes Linux 5.5 or newer"))
      return 126
    let ask: NetGuardAsk = guardAsk
    let held = fos_net_guard_hold(cast[pointer](ask))
    if held != 0:
      stderr.writeLine("[fatal] " & cannotHold("seccomp: " & $strerror(-held)))
      return 126
    let argv = allocCStringArray(args[i + 1 .. ^1])
    discard execvp(command.cstring, argv)
    stderr.writeLine("[fatal] net-guard: " & command & " could not be started: " & $strerror(errno))
    127
  else:
    stderr.writeLine("[fatal] net-guard: not on this system")
    126

proc runNetGuardIfAsked*() =
  ## For a test binary, first thing: the tests start themselves as the
  ## guard, as the runtime does.
  if paramCount() >= 1 and paramStr(1) == NetGuardCommand:
    quit(runNetGuard(commandLineParams()[1 .. ^1]))
