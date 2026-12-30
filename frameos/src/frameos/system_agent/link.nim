## The engine's side of its system agent (docs/system-agent.md "How it works"
## and "What fails, and how").
##
## One thread of the engine's process starts the agent (`frameos system-agent`, this
## same binary), holds the engine's end of the socket pair, and is the only
## one that reads or writes it. Every other thread asks through `askSystemAgent`
## (waits for the answer) or `sendSystemAgent` (does not), and gets plain values
## back. The link also keeps the agent alive: an agent that exits, that never
## says hello or that stops answering is reaped and started again, and what
## was asked of the one that went is answered with an error.
##
## What crosses threads here is values under `linkLock`: a verb, fields that
## are strings, a reply of strings. The `Process` the link holds for its
## child is the link thread's alone. `test_system_agent_link.nim` runs four threads
## of callers through an agent that is killed under them.
##
## Handlers (a reply's, an event's) run on the link thread: they may log,
## send the runner an event and `sendSystemAgent`, and never `askSystemAgent`, which
## would wait for the thread it is on.

import std/[json, locks, monotimes, os, osproc, posix, tables, times]
from std/strutils import parseFloat
import frameos/channels
import frameos/utils/process
import ./protocol
import ./wire

type
  SystemReply* = object
    ok*: bool
    error*: string ## why not, in words: the agent's own or the link's
    fields*: seq[string]

  SystemReplyHandler* = proc(verb: SystemVerb, reply: SystemReply) {.gcsafe, nimcall.}
  SystemEventHandler* = proc(fields: seq[string]) {.gcsafe, nimcall.}

  SystemAgentStatus* = object
    started*: bool   ## this engine runs a link
    up*: bool        ## an agent has said hello and not gone since
    pid*: int        ## that agent, or the one starting; 0 for none
    starts*: int     ## agents started since the engine was
    lastExit*: string ## how the last one that went, went

  SystemAgentTiming* = object
    pingIdleMs*: int      ## nothing heard for this long: ask
    silenceLimitMs*: int  ## nothing heard for this long: the agent is hung
    backoffFirstMs*: int  ## the wait before an agent that went is started again
    backoffMaxMs*: int    ## which doubles up to this
    settledMs*: int       ## an agent up this long starts from the first wait again

  Pending = object
    verb: SystemVerb
    fields: seq[string]
    deadline: MonoTime
    timeoutMs: int
    handler: SystemReplyHandler
    waited: bool ## an askSystemAgent blocks for it and takes the reply itself
    sent: bool
    done: bool
    reply: SystemReply

  Child = object
    ## The agent as the link thread holds it. Never leaves that thread.
    process: Process
    fd: cint
    decoder: Decoder
    outgoing: string
    greeted: bool
    startedAt: MonoTime
    lastHeard: MonoTime
    lastAsked: MonoTime

const
  DefaultTiming = SystemAgentTiming(pingIdleMs: 30_000, silenceLimitMs: 90_000,
    backoffFirstMs: 1000, backoffMaxMs: 30_000, settledMs: 60_000)
  OutgoingHighWater = 256 * 1024
    ## Requests wait in the engine past this much unsent: an agent that does
    ## not read is found by its silence, not by a buffer that grows.
  NotRunning = "the system agent is not running"

var
  linkLock: Lock
  linkCond: Cond
  pending: Table[uint32, Pending]
  unsent: seq[uint32]
  nextId: uint32
  status: SystemAgentStatus
  stopping: bool
  timing = DefaultTiming
  command: tuple[exe: string, args: seq[string]]
  eventHandlers: array[SystemEvent, SystemEventHandler]
  wakeRead: cint = -1
  wakeWrite: cint = -1
  linkThread: Thread[void]

initLock(linkLock)
initCond(linkCond)

proc selfExecutable(): string =
  ## This binary as the kernel holds it: the agent is the build its engine
  ## is, even after a deploy put another file at the path.
  if fileExists("/proc/self/exe"): "/proc/self/exe" else: getAppFilename()

proc setSystemAgentCommandForTest*(exe: string, args: seq[string]) =
  ## Before `startSystemAgent`: a test binary starts itself as its agent.
  withLock linkLock:
    command = (exe, args)

proc setSystemAgentTimingForTest*(value: SystemAgentTiming) =
  withLock linkLock:
    timing = value

proc setSystemEventHandler*(event: SystemEvent, handler: SystemEventHandler) =
  ## Before `startSystemAgent`: the link thread reads the table unlocked.
  eventHandlers[event] = handler

proc systemAgentStatus*(): SystemAgentStatus {.gcsafe.} =
  {.cast(gcsafe).}:
    withLock linkLock:
      result = status

proc wake() {.gcsafe.} =
  {.cast(gcsafe).}:
    if wakeWrite >= 0:
      var one = 'w'
      discard posix.write(wakeWrite, addr one, 1)

proc failure(message: string): SystemReply =
  SystemReply(ok: false, error: message)

proc finish(id: uint32, reply: SystemReply) =
  ## A request is over, on the link thread. A waiter is woken to take its
  ## reply; a handler is called here, the lock let go first.
  var handler: SystemReplyHandler
  var verb: SystemVerb
  withLock linkLock:
    if id notin pending:
      return
    if pending[id].waited:
      pending[id].done = true
      pending[id].reply = reply
      broadcast(linkCond)
      return
    handler = pending[id].handler
    verb = pending[id].verb
    pending.del(id)
  if not handler.isNil:
    try:
      handler(verb, reply)
    except Exception:
      discard

proc logLink(event: string, fields: JsonNode) =
  fields["event"] = %event
  log(fields)

proc startChild(child: var Child): string =
  ## Starts an agent. "" when it is running, else why not.
  var exe: string
  var args: seq[string]
  withLock linkLock:
    exe = command.exe
    args = command.args
  if exe.len == 0:
    exe = selfExecutable()
    args = @[SystemAgentCommand]
  var fds: array[2, cint]
  # Under the spawn lock (utils/process.nim: every spawn of the runtime takes
  # it): a child started between the pair and the flag would hold both ends
  # for its whole life, and neither side would see the other go.
  lockSpawns()
  let paired = socketpair(AF_UNIX, SOCK_STREAM, 0, fds)
  if paired == 0:
    for fd in fds:
      discard fcntl(fd, F_SETFD, fcntl(fd, F_GETFD) or FD_CLOEXEC)
  unlockSpawns()
  if paired != 0:
    return "socketpair: " & $strerror(errno)
  try:
    # The child's end stays open in it under its own number, and is closed
    # here once the child has it (startProcessSerialized, `passFd`).
    child.process = startProcessSerialized(exe, args = args & @["--fd=" & $fds[1]],
                                           options = {poParentStreams}, passFd = fds[1])
  except CatchableError as error:
    discard posix.close(fds[0])
    return error.msg
  child.fd = fds[0]
  discard fcntl(child.fd, F_SETFL, fcntl(child.fd, F_GETFL, 0) or O_NONBLOCK)
  child.decoder = Decoder()
  child.outgoing = ""
  child.greeted = false
  child.startedAt = getMonoTime()
  child.lastHeard = child.startedAt
  child.lastAsked = child.startedAt
  withLock linkLock:
    status.pid = child.process.processID()
    status.starts += 1
  ""

proc endChild(child: var Child, why: string, kill: bool): int =
  ## The agent is gone or has to go: reap it, answer what it was asked, and
  ## say how long it had been up (ms).
  result = int((getMonoTime() - child.startedAt).inMilliseconds)
  var exitCode = -1
  if child.process != nil:
    try:
      if kill and child.process.running():
        child.process.kill()
      # A process that closed its channel is on its way out; one that will
      # not go is killed. Neither is waited for longer than this.
      var waited = 0
      while child.process.peekExitCode() == -1 and waited < 2000:
        sleep(10)
        waited += 10
      if child.process.peekExitCode() == -1:
        child.process.kill()
        discard child.process.waitForExit(2000)
      exitCode = child.process.peekExitCode()
      child.process.close()
    except CatchableError:
      discard
  child.process = nil
  if child.fd >= 0:
    discard posix.close(child.fd)
  child.fd = -1
  let wasGreeted = child.greeted
  child.greeted = false
  child.outgoing = ""
  var asked: seq[uint32]
  var pid = 0
  withLock linkLock:
    pid = status.pid
    status.up = false
    status.pid = 0
    status.lastExit = why & " (exit " & $exitCode & ")"
    for id, entry in pending:
      if entry.sent and not entry.done:
        asked.add(id)
  for id in asked:
    finish(id, failure("the system agent stopped before it answered: " & why))
  logLink("systemAgent:exit", %*{"pid": pid, "reason": why, "exitCode": exitCode,
                           "upMs": result, "greeted": wasGreeted, "unanswered": asked.len})

proc flush(child: var Child): bool =
  ## Writes what fits. False when the channel is broken.
  while child.outgoing.len > 0:
    let n = posix.write(child.fd, addr child.outgoing[0], child.outgoing.len)
    if n > 0:
      child.outgoing = child.outgoing[n .. ^1]
    elif n < 0 and errno == EINTR:
      continue
    elif n < 0 and (errno == EAGAIN or errno == EWOULDBLOCK):
      return true
    else:
      return false
  true

proc queueUnsent(child: var Child) =
  ## Requests that wait for an agent, into its buffer in the order asked.
  if not child.greeted:
    return
  var tooBig: seq[uint32]
  withLock linkLock:
    var kept: seq[uint32]
    for id in unsent:
      if id notin pending or pending[id].done:
        continue
      if child.outgoing.len >= OutgoingHighWater:
        kept.add(id)
        continue
      let bytes = encode(Frame(kind: fkRequest, verb: uint16(ord(pending[id].verb)), id: id,
                               fields: pending[id].fields))
      if bytes.len == 0:
        tooBig.add(id)
        continue
      child.outgoing.add(bytes)
      pending[id].sent = true
      # The fields are the agent's now: a password does not stay here.
      pending[id].fields = @[]
    unsent = kept
  for id in tooBig:
    finish(id, failure("the request did not fit a frame"))

proc expire(now: MonoTime): MonoTime =
  ## Answers what waited past its deadline; returns the next deadline.
  result = now + initDuration(hours = 1)
  var late: seq[tuple[id: uint32, timeoutMs: int]]
  withLock linkLock:
    for id, entry in pending:
      if entry.done:
        continue
      if entry.deadline <= now:
        late.add((id, entry.timeoutMs))
      elif entry.deadline < result:
        result = entry.deadline
  for item in late:
    finish(item.id, failure("the system agent did not answer in " & $(item.timeoutMs div 1000) & " s"))

proc takeFrame(child: var Child, frame: Frame): string =
  ## One frame off the agent. "" or why the agent has to go.
  if not child.greeted:
    if frame.kind != fkHello or frame.field(0) != systemAgentHello():
      return "not this build's agent: " & frame.field(0)
    child.greeted = true
    var pid = 0
    withLock linkLock:
      status.up = true
      pid = status.pid
    logLink("systemAgent:start", %*{"pid": pid,
      "startMs": int((getMonoTime() - child.startedAt).inMilliseconds)})
    return ""
  case frame.kind
  of fkReply:
    var reply = SystemReply(ok: frame.ok, fields: frame.fields)
    if not frame.ok:
      reply.error = frame.field(0)
    finish(frame.id, reply)
  of fkEvent:
    var event: SystemEvent
    if not eventOf(frame.verb, event):
      return ""
    if event == seLog:
      var at = epochTime()
      try:
        at = parseFloat(frame.field(0))
      except ValueError:
        discard
      relayLog(at, frame.field(1), frame.field(2))
    elif not eventHandlers[event].isNil:
      try:
        eventHandlers[event](frame.fields)
      except Exception:
        discard
  of fkHello, fkRequest:
    discard
  ""

proc receive(child: var Child): string =
  ## Reads what is there. "" or why the agent has to go.
  var chunk {.noinit.}: array[16 * 1024, char]
  while true:
    let n = posix.read(child.fd, addr chunk[0], chunk.len)
    if n > 0:
      child.lastHeard = getMonoTime()
      child.decoder.feed(chunk.toOpenArray(0, n - 1))
      while true:
        var frame: Frame
        case child.decoder.next(frame)
        of dsNeedMore: break
        of dsBroken: return "its channel was not frames"
        of dsFrame:
          let problem = takeFrame(child, frame)
          if problem.len > 0:
            return problem
    elif n == 0:
      return "it closed its channel"
    elif errno == EINTR:
      continue
    elif errno == EAGAIN or errno == EWOULDBLOCK:
      return ""
    else:
      return "read: " & $strerror(errno)

proc msUntil(at, now: MonoTime): int =
  # Without its wake pipe the link looks at what was asked once a second.
  let longest = if wakeRead >= 0: 60_000 else: 1000
  let ms = (at - now).inMilliseconds
  if ms <= 0: 0 elif ms > longest: longest else: int(ms)

proc linkLoop() {.thread.} =
  {.cast(gcsafe).}:
    var child = Child(fd: -1)
    var clock: SystemAgentTiming
    withLock linkLock:
      clock = timing
    var backoffMs = clock.backoffFirstMs
    var startAt = getMonoTime()
    while true:
      var stop = false
      withLock linkLock:
        stop = stopping
      if stop:
        break
      var now = getMonoTime()
      if child.fd < 0 and now >= startAt:
        let problem = startChild(child)
        if problem.len > 0:
          logLink("systemAgent:start:error", %*{"error": problem, "retryMs": backoffMs})
          startAt = now + initDuration(milliseconds = backoffMs)
          backoffMs = min(backoffMs * 2, clock.backoffMaxMs)
      var gone = ""
      var hung = false
      if child.fd >= 0:
        queueUnsent(child)
        if not flush(child):
          gone = "its channel broke"
      now = getMonoTime()
      var due = expire(now)
      if child.fd >= 0 and gone.len == 0:
        let silentMs = int((now - child.lastHeard).inMilliseconds)
        if silentMs >= clock.silenceLimitMs:
          gone = "it said nothing for " & $(silentMs div 1000) & " s"
          hung = true
        else:
          due = min(due, child.lastHeard + initDuration(milliseconds = clock.silenceLimitMs))
          if child.greeted:
            # An agent nobody heard from for a while is asked whether it is there.
            let askAt = max(child.lastHeard, child.lastAsked) + initDuration(milliseconds = clock.pingIdleMs)
            if now >= askAt:
              child.lastAsked = now
              child.outgoing.add(encode(Frame(kind: fkRequest, verb: uint16(ord(svPing)), id: 0)))
              if not flush(child):
                gone = "its channel broke"
            else:
              due = min(due, askAt)
      elif child.fd < 0:
        due = min(due, startAt)
      if gone.len == 0:
        var fds: array[2, TPollfd]
        fds[0] = TPollfd(fd: wakeRead, events: POLLIN)
        fds[1] = TPollfd(fd: child.fd, events: POLLIN)
        if child.fd >= 0 and child.outgoing.len > 0:
          fds[1].events = POLLIN or POLLOUT
        discard poll(addr fds[0], Tnfds(if child.fd >= 0: 2 else: 1), cint(msUntil(due, now)))
        if (fds[0].revents and POLLIN) != 0:
          var drained {.noinit.}: array[64, char]
          while posix.read(wakeRead, addr drained[0], drained.len) > 0:
            discard
        if child.fd >= 0:
          gone = receive(child)
          if gone.len == 0 and child.process.peekExitCode() != -1:
            gone = "it exited"
      if gone.len > 0:
        let upMs = endChild(child, gone, kill = hung)
        if upMs >= clock.settledMs:
          backoffMs = clock.backoffFirstMs
        startAt = getMonoTime() + initDuration(milliseconds = backoffMs)
        backoffMs = min(backoffMs * 2, clock.backoffMaxMs)
    # Stopped: the agent sees its channel close and leaves by itself.
    if child.fd >= 0:
      discard posix.close(child.fd)
      child.fd = -1
      discard endChild(child, "the link stopped", kill = false)
    var left: seq[uint32]
    withLock linkLock:
      for id, entry in pending:
        if not entry.done:
          left.add(id)
      unsent = @[]
    for id in left:
      finish(id, failure(NotRunning))

proc startSystemAgent*() =
  ## Once, on the engine's own thread at boot. Returns at once: the agent is
  ## started by the link thread, and what is asked before it says hello waits
  ## for it.
  withLock linkLock:
    if status.started:
      return
    status = SystemAgentStatus(started: true)
    stopping = false
  var fds: array[2, cint]
  lockSpawns()
  if posix.pipe(fds) == 0:
    for fd in fds:
      discard fcntl(fd, F_SETFD, fcntl(fd, F_GETFD) or FD_CLOEXEC)
      discard fcntl(fd, F_SETFL, fcntl(fd, F_GETFL, 0) or O_NONBLOCK)
    wakeRead = fds[0]
    wakeWrite = fds[1]
  unlockSpawns()
  createThread(linkThread, linkLoop)

proc stopSystemAgent*() =
  ## Ends the link and its agent. The engine never calls it (its process
  ## ending closes the channel); a test does, between cases.
  withLock linkLock:
    if not status.started:
      return
    stopping = true
  wake()
  joinThread(linkThread)
  withLock linkLock:
    status.started = false
    status.up = false
  if wakeRead >= 0:
    discard posix.close(wakeRead)
    discard posix.close(wakeWrite)
    wakeRead = -1
    wakeWrite = -1

proc ask(verb: SystemVerb, fields: openArray[string], timeoutMs: int,
         handler: SystemReplyHandler, waited: bool): uint32 =
  ## Under linkLock. 0 when there is no link to ask.
  if not status.started or stopping:
    return 0
  nextId += 1
  if nextId == 0:
    nextId = 1
  result = nextId
  pending[result] = Pending(verb: verb, fields: @fields, timeoutMs: timeoutMs,
    deadline: getMonoTime() + initDuration(milliseconds = timeoutMs),
    handler: handler, waited: waited)
  unsent.add(result)

proc askSystemAgent*(verb: SystemVerb, fields: openArray[string] = [], timeoutMs = 30_000): SystemReply {.gcsafe.} =
  ## Asks the agent and waits for its answer, at most `timeoutMs`. From any
  ## thread but the link's own. Never raises: an agent that is down, gone or
  ## late is a reply that is not `ok`, with the reason in `error`.
  {.cast(gcsafe).}:
    acquire(linkLock)
    let id = ask(verb, fields, timeoutMs, nil, waited = true)
    if id == 0:
      release(linkLock)
      return failure(NotRunning)
    wake()
    while not pending[id].done:
      wait(linkCond, linkLock)
    result = pending[id].reply
    pending.del(id)
    release(linkLock)

proc sendSystemAgent*(verb: SystemVerb, fields: openArray[string] = [], timeoutMs = 30_000,
                onReply: SystemReplyHandler = nil) {.gcsafe.} =
  ## Asks the agent and returns at once. `onReply` hears the answer on the
  ## link thread, or that there was none (an agent that is down, gone or
  ## late): once, whatever happens.
  {.cast(gcsafe).}:
    var id = 0'u32
    withLock linkLock:
      id = ask(verb, fields, timeoutMs, onReply, waited = false)
    if id == 0:
      if not onReply.isNil:
        onReply(verb, failure(NotRunning))
      return
    wake()
