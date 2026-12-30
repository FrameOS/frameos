## The system agent: the Pi's system work in a process of its own
## (docs/system-agent.md; docs/greenfield.md, decision 7 and step 5.2).
##
## `frameos system-agent --fd=N` is started by the engine (link.nim), which hands it
## one end of a socket pair. The engine asks with a verb and plain values
## (protocol.nim); the agent does the work and answers with plain values. No
## ref, no config object and no JsonNode is shared: the two are separate
## address spaces, and what the agent needs of frame.json it reads itself.
##
## The thread that reads the channel answers a ping and hands every other
## request to its lane, a worker with a queue of values that runs one request
## at a time. A slow step in one lane (an apt install) holds up neither the
## channel nor another lane.
##
## It lives as long as its engine: when the channel closes, the engine is
## gone and the agent exits. Nothing it starts is left without an owner by
## that: a command under way belongs to the operating system from then on (a
## `mount -a` finishes), and what the next agent finds, it takes over.

import std/[locks, posix, strutils]
import frameos/channels
import frameos/types
import ./protocol
import ./settings_jobs
import ./upgrade_jobs
import ./wire

const
  LaneQueueLength = 64
    ## As many requests as a lane holds behind the one it runs: the settings
    ## worker's own bound when it was a thread of the engine.
  ReadChunkBytes = 16 * 1024

type
  SystemRequest = object
    ## A request on its way to a lane: values, so the channel between the
    ## reading thread and the lane's moves nothing two threads hold.
    id: uint32
    verb: SystemVerb
    fields: seq[string]

  SystemAnswer* = object
    ok*: bool
    fields*: seq[string]

var
  channelFd: cint = -1
  writeLock: Lock
  laneQueues: array[SystemLane, Channel[SystemRequest]]
  laneThreads: array[SystemLane, Thread[SystemLane]]
  laneStarted: array[SystemLane, bool] ## the reading thread's alone

initLock(writeLock)

proc writeAll(fd: cint, data: string): bool =
  var sent = 0
  while sent < data.len:
    let n = posix.write(fd, unsafeAddr data[sent], data.len - sent)
    if n > 0:
      sent += n
    elif n < 0 and errno == EINTR:
      continue
    else:
      return false
  true

proc sendFrame(frame: Frame): bool {.gcsafe, raises: [].} =
  ## One whole frame onto the channel, from any thread of the agent. False
  ## when the frame may not be sent or the engine is gone.
  let bytes = encode(frame)
  if bytes.len == 0:
    return false
  {.cast(gcsafe).}:
    withLock writeLock:
      result = writeAll(channelFd, bytes)

proc relayLogLine(payload: SerializedLog) {.gcsafe, nimcall, raises: [].} =
  ## channels.log in this process: the line goes to the engine's logger.
  discard sendFrame(Frame(kind: fkEvent, verb: uint16(ord(seLog)),
    fields: @[$payload.timestamp, payload.event, payload.line]))

proc failed(message: string): SystemAnswer =
  SystemAnswer(ok: false, fields: @[message])

proc answer(verb: SystemVerb, fields: seq[string]): SystemAnswer =
  ## What a verb does. A new piece of system work is a case here.
  case verb
  of svPing:
    SystemAnswer(ok: true, fields: fields)
  of svTimezone:
    discard runSettingsStep(ssTimezone)
    SystemAnswer(ok: true)
  of svMounts:
    discard runSettingsStep(ssMounts)
    SystemAnswer(ok: true)
  of svDriverSetup:
    SystemAnswer(ok: true, fields: @[runSettingsStep(ssDriverSetup)])
  of svSystemTimeZone:
    SystemAnswer(ok: true, fields: @[applySystemTimeZone(if fields.len > 0: fields[0] else: "")])
  of svUpgradeStatus:
    SystemAnswer(ok: true, fields: @[upgradeStatusText(checkLatest = false)])
  of svUpgradeCheck:
    SystemAnswer(ok: true, fields: @[upgradeStatusText(checkLatest = true)])
  of svUpgradeDryRun:
    SystemAnswer(ok: true, fields: @[upgradeDryRunText()])
  of svUpgradeSchedule:
    SystemAnswer(ok: true, fields: scheduleUpgrade(unlessInFlight = fields.len > 0 and fields[0] == "1"))

proc reply(request: SystemRequest, answer: SystemAnswer) {.gcsafe.} =
  var frame = Frame(kind: fkReply, ok: answer.ok, verb: uint16(ord(request.verb)),
                    id: request.id, fields: answer.fields)
  if not sendFrame(frame):
    # An answer too big for a frame is still an answer.
    frame.ok = false
    frame.fields = @["the answer did not fit a frame"]
    discard sendFrame(frame)

proc run(request: SystemRequest) {.gcsafe.} =
  var answered: SystemAnswer
  try:
    {.cast(gcsafe).}:
      answered = answer(request.verb, request.fields)
  except Exception as error:
    # A Defect included: one failed step is its own answer, and the lane
    # goes on to the next.
    answered = failed(error.msg)
  reply(request, answered)

proc laneLoop(lane: SystemLane) {.thread.} =
  while true:
    let request = laneQueues[lane].recv()
    run(request)

proc dispatch(frame: Frame) =
  ## A request off the channel, on the reading thread.
  var verb: SystemVerb
  if not verbOf(frame.verb, verb):
    discard sendFrame(Frame(kind: fkReply, ok: false, verb: frame.verb, id: frame.id,
      fields: @["this agent has no verb " & $frame.verb]))
    return
  let request = SystemRequest(id: frame.id, verb: verb, fields: frame.fields)
  let lane = laneOf(verb)
  if lane == slInline:
    run(request)
    return
  if not laneStarted[lane]:
    laneQueues[lane].open(LaneQueueLength)
    createThread(laneThreads[lane], laneLoop, lane)
    laneStarted[lane] = true
  if not laneQueues[lane].trySend(request):
    reply(request, failed("the system agent's queue is full"))

proc parseSystemAgentFd*(args: seq[string]): cint =
  ## `--fd=N` of the agent's command line, -1 when there is none.
  result = -1
  for arg in args:
    if arg.startsWith("--fd="):
      try:
        let value = parseInt(arg["--fd=".len .. ^1])
        if value >= 0 and value <= int(high(cint)):
          result = cint(value)
      except ValueError:
        return -1

when defined(linux):
  const PR_SET_NAME = 15.cint
  proc prctl(option: cint, name: cstring): cint {.importc, header: "<sys/prctl.h>", varargs.}

proc runSystemAgent*(fd: cint): int =
  ## The agent's whole life: hello, then requests until the engine is gone.
  ## Returns the process's exit code.
  channelFd = fd
  # Its own alone: a command the agent starts must not hold the channel, or
  # the engine would not see it close when the agent is gone.
  discard fcntl(fd, F_SETFD, fcntl(fd, F_GETFD) or FD_CLOEXEC)
  setProcessLogSink(relayLogLine)
  when defined(linux):
    # `ps` and `top` show the command's name: tell the two processes apart.
    discard prctl(PR_SET_NAME, "frameos-system".cstring)
  if not sendFrame(Frame(kind: fkHello, fields: @[systemAgentHello()])):
    return 1
  var decoder: Decoder
  var chunk = newString(ReadChunkBytes)
  while true:
    let n = posix.read(fd, addr chunk[0], chunk.len)
    if n < 0 and errno == EINTR:
      continue
    if n <= 0:
      # The engine closed its end, or is no more: so is its agent.
      return 0
    decoder.feed(chunk.toOpenArray(0, n - 1))
    while true:
      var frame: Frame
      case decoder.next(frame)
      of dsNeedMore:
        break
      of dsBroken:
        stderr.writeLine("frameos system-agent: the channel is not frames, leaving")
        return 1
      of dsFrame:
        if frame.kind == fkRequest:
          dispatch(frame)

proc runSystemAgentCommand*(args: seq[string]): int =
  ## `frameos system-agent ...` as typed or started.
  let fd = parseSystemAgentFd(args)
  if fd < 0:
    stderr.writeLine("frameos system-agent: started by the runtime, which hands it its channel (--fd=N); " &
      "there is nothing to run by hand")
    return 1
  runSystemAgent(fd)
