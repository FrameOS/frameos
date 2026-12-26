import std/[net, strutils, unittest]

import ./helpers/http_harness

# The body limit is mummy's (server.nim maxBodyLen, the FrameOS/mummy fork): a
# chunk length near the top of an int once wrapped past it and took the frame's
# web server down, with one request from anyone who could reach it.

const TestPort = 19097

proc exchange(data: string): string =
  let socket = newSocket()
  defer: socket.close()
  socket.connect("127.0.0.1", Port(TestPort), timeout = 2000)
  socket.send(data)
  # "" when the server closed the connection.
  try: socket.recvLine(timeout = 5000)
  except OSError: ""

suite "requests that state an impossible length":
  test "a chunk of nearly int.high bytes ends its connection, not the server":
    configureServerState(defaultFrameConfig())
    var server = startRouterServer(TestPort)
    defer: stopServer(server)
    check waitForPortOpen(TestPort)

    const chunked = "POST /api/x HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\n\r\n"
    for length in ["7fffffffffffffff", "7ffffffffffffffe", "7fffffff"]:
      check exchange(chunked & "1\r\nA\r\n" & length & "\r\nBB") == ""

    check exchange("GET /ping HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n").startsWith("HTTP/1.1 ")
