import std/[atomics, json, options, os]
import ../channels
import ../driver_abi
import ../event_loop
import ../types

# The dispatcher is one thread's: the runner's on a Pi. Since its rules are C
# (dispatch/fos_dispatch.c) an event waiting in a lane is a ref the lane holds
# by a plain pointer and a count taken by hand, and ORC's counts are not
# atomic: an envelope, its payload and a device's values must never be held
# by two threads. Every other thread reaches the loop through the channels
# (channels.nim), which carry values: `sendEvent` copies its payload, a
# driver's input is a struct.
#
# Four threads send while the owner pumps the channels into the loop as
# runner.nim does. Built the way the Pi binary is (`-d:useMalloc`) a count
# that two threads touched is a double free or a use after free inside a
# second; here every event has to arrive once, whole, in the order its thread
# sent it.

const
  Threads = 4
  PerThread = 4000

type Args = tuple[id: int, done: ptr Atomic[int]]

proc producer(args: Args) {.thread.} =
  for i in 0 ..< PerThread:
    let payload = %*{"state": {"thread": args.id, "i": i, "text": "from thread " & $args.id}}
    while not trySendEvent("setSceneState", payload, eoHttpWrite):
      sleep(0)
    # The original is this thread's to change and let go: the loop has a copy.
    payload["state"]["text"] = %"changed after sending"
    if i mod 4 == 0:
      # Moves pile up and coalesce, by name and as a driver's values.
      sendEvent("pointerMove", %*{"x": i, "y": args.id, "pointerId": args.id}, eoHttpWrite)
      sendInputEvent(DriverInputEvent(kind: ord(dikPointerAbs).cint, pointerId: args.id.cint, x: i.cint, y: 7))
    # Allocation churn: a freed node's chunk has to be reused for a premature
    # free to show.
    let junk = parseJson("""{"a":[1,2,3],"b":{"c":"dddddddddddddddd"}}""")
    doAssert junk{"a"}.len == 3
  discard args.done[].fetchAdd(1)

block four_threads_send_while_the_owner_delivers:
  var next: array[Threads, int]
  var bad, moves: int
  let scene = InterpretedFrameScene(id: SceneId("threads"), state: %*{})
  var host = EventHost()
  host.requestRender = proc () = discard
  host.sceneFor = proc (target: Option[SceneId]): FrameScene = scene
  host.runScene = proc (scene: FrameScene, event: string, payload: JsonNode) =
    if event == "setSceneState":
      let state = payload{"state"}
      let thread = state{"thread"}.getInt(-1)
      if thread < 0 or thread >= Threads or state{"i"}.getInt(-1) != next[thread] or
          state{"text"}.getStr() != "from thread " & $thread:
        inc bad
      else:
        inc next[thread]
    elif event == "pointerMove":
      inc moves
  host.log = proc (entry: JsonNode) = discard
  let loop = newEventLoop(host, FrameConfig(width: 800, height: 480, scalingMode: "cover", saveAssets: %*false))

  var done: Atomic[int]
  var threads: array[Threads, Thread[Args]]
  for i in 0 ..< Threads:
    createThread(threads[i], producer, (i, addr done))
  while true:
    let finished = done.load == Threads
    # As runner.nim empties the channels: into the lanes, where the
    # contract's coalescing happens, and no further than they have room.
    var received = 0
    while loop.pending < loop.laneCapacity:
      let (got, msg) = eventChannel.tryRecv()
      if not got:
        break
      inc received
      loop.enqueue(msg[3], msg[1], msg[2], msg[0])
    while loop.pending < loop.laneCapacity:
      let (got, input) = inputChannel.tryRecv()
      if not got:
        break
      inc received
      loop.enqueueInput(eoDriver, input)
    discard loop.tick()
    discard loop.drain()
    if finished and received == 0 and loop.pending == 0:
      break
  joinThreads(threads)
  doAssert bad == 0, $bad & " events arrived out of order or changed"
  for thread in 0 ..< Threads:
    doAssert next[thread] == PerThread, "thread " & $thread & ": " & $next[thread] & " of " & $PerThread
  doAssert moves > 0
  doAssert loop.dropped == 0

echo "test_event_loop_threads: ok"
