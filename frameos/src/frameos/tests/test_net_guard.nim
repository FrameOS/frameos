## A child held to the frame's Local network access (net_guard.nim): the rule
## its connects are put to, and the hold itself on a real child. The child
## is this binary (`net-guard-client`), started through this binary as the
## guard (`net-guard`), the way the runtime starts ffmpeg through itself.
##
## Nothing here leaves the machine: the listeners are on 127.0.0.1, and the
## one "public" address is a UDP connect, which sends nothing.

import std/[nativesockets, net, os, osproc, posix, streams, strutils, unittest]

import frameos/net_guard

const ClientCommand = "net-guard-client"

when netGuardBuilt:
  proc clientMain(args: seq[string]): int =
    ## tcp | udp | sendto | unspec (a send whose address says no family) <address> <port>: 0 when the kernel took it, 13
    ## when it was refused with EACCES, 1 for anything else (said on stderr).
    let kind = args[0]
    let port = parseInt(args[2])
    var address: Sockaddr_in
    address.sin_family = TSa_Family(posix.AF_INET)
    address.sin_port = nativesockets.htons(uint16(port))
    doAssert inet_pton(posix.AF_INET, args[1].cstring, addr address.sin_addr) == 1
    let fd = posix.socket(posix.AF_INET, (if kind == "tcp": posix.SOCK_STREAM else: posix.SOCK_DGRAM), 0)
    doAssert fd.cint >= 0
    var failed: cint
    if kind == "unspec":
      address.sin_family = TSa_Family(posix.AF_UNSPEC)
    if kind in ["sendto", "unspec"]:
      var byte = 'x'
      failed = cint(posix.sendto(fd, addr byte, 1, 0, cast[ptr SockAddr](addr address), SockLen(sizeof(address))))
      if failed > 0: failed = 0
    else:
      failed = posix.connect(fd, cast[ptr SockAddr](addr address), SockLen(sizeof(address)))
    let why = errno
    discard posix.close(fd)
    if failed == 0: 0
    elif why == EACCES: 13
    else:
      stderr.writeLine("client: " & $strerror(why))
      1

  if paramCount() >= 1 and paramStr(1) == ClientCommand:
    quit(clientMain(commandLineParams()[1 .. ^1]))
runNetGuardIfAsked()

when netGuardBuilt:
  proc listener(): tuple[socket: Socket, port: int] =
    result.socket = newSocket()
    result.socket.setSockOpt(OptReuseAddr, true)
    result.socket.bindAddr(Port(0), "127.0.0.1")
    result.socket.listen()
    result.port = result.socket.getLocalAddr()[1].int

  proc held(reach: seq[string], client: seq[string]): tuple[code: int, said: string] =
    ## The client run under the guard: its exit code and what was said.
    let cmd = guardedCommand(getAppFilename(), @[ClientCommand] & client, reach)
    var p = startProcess(cmd.command, args = cmd.args, options = {})
    result.said = p.errorStream.readAll()
    result.code = p.waitForExit()
    p.close()

  # Where the kernel or a container will not hold a child (no seccomp
  # listener), the runtime refuses to start one; these tests have nothing to
  # look at there.
  let holds = block:
    let probe = held(@["127.0.0.1:9"], @["udp", "192.0.2.1", "9"])
    if probe.code == 126:
      echo "net guard: this system cannot hold a child, skipping the held tests: ", probe.said.strip()
    probe.code != 126

suite "net guard":
  test "with nothing to reach the command is started as it was":
    let cmd = guardedCommand("ffmpeg", @["-i", "x"], @[])
    check cmd.command == "ffmpeg"
    check cmd.args == @["-i", "x"]

  when netGuardBuilt:
    test "a held command is this binary's net-guard in front of it":
      let cmd = guardedCommand("/bin/sh", @["-c", "true"], @["203.0.113.7:443"])
      check cmd.command in ["/proc/self/exe", getAppFilename()]
      check cmd.args == @[NetGuardCommand, "--reach", "203.0.113.7:443", "--", "/bin/sh", "-c", "true"]

    test "a command that is not there fails as it does unheld":
      let cmd = guardedCommand("/no/such/ffmpeg", @["-i", "x"], @["203.0.113.7:443"])
      check cmd.command == "/no/such/ffmpeg"
      check cmd.args == @["-i", "x"]

    test "the rule: the checked address, the resolvers' DNS, and what a scene may reach":
      let reach = @[(address: "192.168.1.20", port: 8096)]
      let resolvers = @["192.168.1.1", "127.0.0.53"]
      # The address the first request was checked against, on its port alone.
      check guardAllows(reach, resolvers, "192.168.1.20", 8096)
      check not guardAllows(reach, resolvers, "192.168.1.20", 22)
      check guardAllows(reach, resolvers, "::ffff:192.168.1.20", 8096)
      # Anything public.
      check guardAllows(reach, resolvers, "93.184.216.34", 443)
      check guardAllows(reach, resolvers, "2606:2800:220:1:248:1893:25c8:1946", 443)
      # Nothing else private, however it is written.
      for address in ["127.0.0.1", "192.168.1.1", "10.0.0.5", "172.16.3.4", "169.254.169.254", "100.64.0.1",
          "0.0.0.0", "::1", "::", "fe80::1", "fd00::1", "::ffff:192.168.1.1", "::ffff:127.0.0.1",
          "64:ff9b::c0a8:101", "64:ff9b:1::c0a8:101", "2002:c0a8:101::1", "fec0::1", "224.0.0.251", "not an address", ""]:
        checkpoint address
        check not guardAllows(reach, resolvers, address, 80)
      # DNS to this machine's resolvers, and to no other private address.
      check guardAllows(reach, resolvers, "192.168.1.1", 53)
      check guardAllows(reach, resolvers, "127.0.0.53", 53)
      check not guardAllows(reach, resolvers, "192.168.1.2", 53)
      check not guardAllows(reach, resolvers, "192.168.1.1", 80)

    test "the resolvers are resolv.conf's, or the libc's default":
      check nameservers("# made by a DHCP client\nnameserver 192.168.1.1\nnameserver fe80::1%wlan0\n" &
        "search lan\nnameserver 192.168.1.1\n") == @["192.168.1.1", "fe80::1"]
      check nameservers("search lan\n") == @["127.0.0.1", "::1"]
      check nameservers("") == @["127.0.0.1", "::1"]

    test "a held child reaches the address it was given":
      if not holds:
        skip()
      else:
        let here = listener()
        let ran = held(@["127.0.0.1:" & $here.port], @["tcp", "127.0.0.1", $here.port])
        check ran.code == 0
        check ran.said == ""
        here.socket.close()

    test "a held child is refused any other private address, and says why":
      if not holds:
        skip()
      else:
        let here = listener()
        let other = listener()
        let ran = held(@["127.0.0.1:" & $here.port], @["tcp", "127.0.0.1", $other.port])
        check ran.code == 13
        check ran.said.strip() == "[fatal] Local network access is off for this frame, so 127.0.0.1 cannot " &
          "be reached. Turn on local network access in the frame settings."
        # Nothing arrived: the connect never left the child.
        var readable = @[other.socket.getFd()]
        check selectRead(readable, 200) == 0
        here.socket.close()
        other.socket.close()

    test "a datagram with an address is held like a connect":
      if not holds:
        skip()
      else:
        let receiver = newSocket(Domain.AF_INET, SockType.SOCK_DGRAM, Protocol.IPPROTO_UDP)
        receiver.bindAddr(Port(0), "127.0.0.1")
        let port = receiver.getLocalAddr()[1].int
        check held(@["127.0.0.1:9"], @["sendto", "127.0.0.1", $port]).code == 13
        check held(@["127.0.0.1:9"], @["udp", "127.0.0.1", $port]).code == 13
        # Linux sends a datagram addressed to family 0 as IPv4.
        check held(@["127.0.0.1:9"], @["unspec", "127.0.0.1", $port]).code == 13
        var readable = @[receiver.getFd()]
        check selectRead(readable, 200) == 0
        # The address it was given, the same way.
        check held(@["127.0.0.1:" & $port], @["sendto", "127.0.0.1", $port]).code == 0
        readable = @[receiver.getFd()]
        check selectRead(readable, 2000) == 1
        receiver.close()

    test "a held child is not kept from a public address":
      if not holds:
        skip()
      else:
        # A UDP connect sends nothing; with no route it fails, but never
        # with the guard's EACCES.
        check held(@["127.0.0.1:9"], @["udp", "192.0.2.1", "9"]).code != 13

    test "a held child may ask this machine's resolvers, on port 53 alone":
      if not holds:
        skip()
      else:
        # A UDP connect sends nothing. The first IPv4 resolver of the file
        # the guard reads; a private one (a router, a local stub) is closed
        # on every other port.
        var resolver = ""
        for address in nameservers(readFile("/etc/resolv.conf")):
          if '.' in address and resolver.len == 0: resolver = address
        if resolver.len == 0:
          skip()
        else:
          check held(@["127.0.0.1:9"], @["udp", resolver, "53"]).code == 0
          if not guardAllows([], [], resolver, 80):
            check held(@["127.0.0.1:9"], @["udp", resolver, "54"]).code == 13

    test "a held child that is not there says so and nothing runs":
      if not holds:
        skip()
      else:
        var p = startProcess(getAppFilename(), args = @[NetGuardCommand, "--reach", "127.0.0.1:9", "--",
          "/no/such/program"], options = {})
        let said = p.errorStream.readAll()
        check p.waitForExit() == 127
        check "could not be started" in said
        p.close()

    test "a guard given no address or no command starts nothing":
      var p = startProcess(getAppFilename(), args = @[NetGuardCommand, "--reach", "nowhere", "--", "/bin/true"],
        options = {})
      check p.waitForExit() == 126
      p.close()
      p = startProcess(getAppFilename(), args = @[NetGuardCommand, "--reach", "127.0.0.1:9"], options = {})
      check p.waitForExit() == 126
      p.close()
