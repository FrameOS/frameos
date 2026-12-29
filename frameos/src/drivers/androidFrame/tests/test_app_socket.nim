## Who the driver talks to: the app's sockets are abstract names, which anybody
## on the device may bind, so an end that is another user's is let go
## (docs/android-frame.md "The transport").

import std/[os, posix]
import ../androidFrame

proc listenOn(name: string): cint =
  let fd = posix.socket(AF_UNIX, posix.SOCK_STREAM, 0)
  doAssert int(fd) >= 0
  var address: Sockaddr_un
  zeroMem(addr address, sizeof(address))
  address.sun_family = cast[typeof(address.sun_family)](AF_UNIX)
  copyMem(addr address.sun_path[1], unsafeAddr name[0], name.len)
  doAssert posix.bindSocket(fd, cast[ptr SockAddr](addr address), SockLen(2 + 1 + name.len)) == 0
  doAssert posix.listen(fd, 1) == 0
  cint(fd)

when defined(linux):
  block test_our_own_app_is_taken:
    let name = "frameos-test-own-" & $getCurrentProcessId()
    let server = listenOn(name)
    let conn = connectInput(name.cstring)
    doAssert conn >= 0
    discard posix.close(conn)
    discard posix.close(server)

  block test_nobody_there_is_no_connection:
    doAssert connectInput(("frameos-test-none-" & $getCurrentProcessId()).cstring) < 0

  block test_another_users_socket_is_let_go:
    # Only root can be somebody else: elsewhere this half is skipped.
    if posix.getuid() == 0:
      let name = "frameos-test-other-" & $getCurrentProcessId()
      var ends: array[2, cint]
      doAssert posix.pipe(ends) == 0
      let child = posix.fork()
      if child == 0:
        doAssert posix.setuid(Uid(65534)) == 0
        discard listenOn(name)
        var one = '1'
        discard posix.write(ends[1], addr one, 1)
        sleep(30_000)
        exitnow(0)
      var one: char
      doAssert posix.read(ends[0], addr one, 1) == 1
      doAssert connectInput(name.cstring) < 0
      discard posix.kill(child, SIGKILL)
      var status: cint
      discard posix.waitpid(child, status, 0)
