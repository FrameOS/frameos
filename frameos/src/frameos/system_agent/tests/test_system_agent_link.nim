## The engine and its system agent as two processes (system_agent/link.nim,
## system_agent/agent.nim): this test binary starts itself again as its agent, the
## way the runtime does, and holds the link to what docs/system-agent.md
## says of it: a call crosses and comes back, a slow step holds up nothing
## else, an agent that dies or stops answering is started again and what it
## was asked is answered, and nothing a caller sent is ever logged.
##
## Four threads ask at once while the agent is killed under them: built with
## `-d:useMalloc` (and under AddressSanitizer when the link changes), that is
## the test AGENTS.md asks of new state shared between threads.
import std/[algorithm, json, locks, monotimes, os, posix, strutils, times, unittest]
import ../agent
import ../link
import ../protocol
import ../settings_jobs
import ../../channels
import ./agent_harness

const Secret = "hunter2-do-not-log"

# ------------------------------------------------------------ the agent's side

proc testStep(step: SettingsStep): string {.gcsafe, nimcall.} =
  ## What this binary's agent does for a settings step: no system is touched.
  case step
  of ssTimezone:
    log(%*{"event": "settings:timezone", "agentPid": getCurrentProcessId()})
    # Held until the case lets go: how long a step takes is the case's to
    # say, not the scheduler's.
    var waited = 0
    while flag("hold") == "1" and waited < 120_000:
      sleep(10)
      waited += 10
    log(%*{"event": "settings:timezone:done"})
  of ssMounts:
    case flag("mounts")
    of "exit": quit(7)
    of "stop":
      # At this thread, so it is stopped before it returns: sent to the
      # process, another thread may take it and this one answers first.
      discard posix.`raise`(SIGSTOP)
    of "raise": raise newException(ValueError, "no such share")
    of "defect": doAssert false, "a step that asserts"
    else: discard
  of ssDriverSetup:
    return "the driver said no"

if paramCount() >= 1 and paramStr(1) == SystemAgentCommand:
  setSettingsStepRunnerForTest(testStep)
  quit(runSystemAgentCommand(commandLineParams()[1 .. ^1]))

# ----------------------------------------------------------- the engine's side

var
  heardLock: Lock
  heard: seq[tuple[verb: SystemVerb, reply: SystemReply]]
initLock(heardLock)

proc hear(verb: SystemVerb, reply: SystemReply) {.gcsafe, nimcall.} =
  {.cast(gcsafe).}:
    withLock heardLock:
      heard.add((verb, reply))

proc heardCount(): int =
  withLock heardLock:
    result = heard.len

proc takeHeard(): seq[tuple[verb: SystemVerb, reply: SystemReply]] =
  withLock heardLock:
    result = heard
    heard = @[]

proc startLink(timing = SystemAgentTiming(pingIdleMs: 30_000, silenceLimitMs: 90_000,
                                          backoffFirstMs: 50, backoffMaxMs: 200, settledMs: 60_000)) =
  setSystemAgentCommandForTest(getAppFilename(), @[SystemAgentCommand])
  setSystemAgentTimingForTest(timing)
  startSystemAgent()

const Rounds = 300
var
  callers: array[4, Thread[int]]
  okCount, failCount, wrong: array[4, int]

proc caller(index: int) {.thread.} =
  for round in 0 ..< Rounds:
    let payload = $index & ":" & $round & ":" & Secret
    let reply = askSystemAgent(svPing, [payload, "second"], timeoutMs = 20_000)
    {.cast(gcsafe).}:
      if reply.ok:
        if reply.fields.len != 2 or reply.fields[0] != payload:
          wrong[index] += 1
        okCount[index] += 1
      else:
        failCount[index] += 1
    if round mod 16 == 0:
      sendSystemAgent(svPing, [payload], onReply = hear)

suite "the system agent's link":
  setup:
    useFlags()
    setFlags()
    newCase()
    discard takeHeard()

  teardown:
    stopSystemAgent()
    dropFlags()

  test "without a link a call is an error at once":
    let reply = askSystemAgent(svPing, ["x"])
    check not reply.ok
    check reply.error == "the system agent is not running"
    sendSystemAgent(svPing, ["x"], onReply = hear)
    check heardCount() == 1
    check not takeHeard()[0].reply.ok

  test "a call goes to another process and comes back":
    startLink()
    # Asked before the agent has said hello: it waits for it.
    let first = askSystemAgent(svPing, ["early"])
    check first.ok and first.fields == @["early"]
    let status = systemAgentStatus()
    check status.started and status.up and status.starts == 1
    check status.pid != 0 and status.pid != getCurrentProcessId()
    when defined(linux):
      check readFile("/proc/" & $status.pid & "/comm").strip() == "frameos-system"
    let reply = askSystemAgent(svPing, ["one", "", "caf\xc3\xa9\0bytes"])
    check reply.ok
    check reply.fields == @["one", "", "caf\xc3\xa9\0bytes"]
    check sawLog("systemAgent:start")

  test "what the agent logs is logged here, with the agent's own time":
    startLink()
    let before = epochTime()
    check askSystemAgent(svTimezone).ok
    check sawLog("settings:timezone:done")
    for line in logged:
      if line.event == "settings:timezone":
        let payload = parseJson(line.line)
        check payload["agentPid"].getInt() == systemAgentStatus().pid
        check line.timestamp >= before - 1 and line.timestamp <= epochTime() + 1

  test "a step that fails is an answer, and the lane goes on":
    setFlags({"mounts": "raise"})
    startLink()
    let failed = askSystemAgent(svMounts)
    check not failed.ok
    check failed.error == "no such share"
    let refused = askSystemAgent(svDriverSetup)
    check refused.ok and refused.fields == @["the driver said no"]
    # A Defect is caught like any other failure: the agent is still there.
    setFlags({"mounts": "defect"})
    let asserted = askSystemAgent(svMounts)
    check not asserted.ok
    check "a step that asserts" in asserted.error
    setFlags()
    check askSystemAgent(svMounts).ok
    check askSystemAgent(svTimezone).ok
    check systemAgentStatus().starts == 1

  test "a slow step holds up nothing else, and a late answer is an error":
    setFlags({"hold": "1"})
    startLink()
    check askSystemAgent(svPing).ok
    sendSystemAgent(svTimezone, timeoutMs = 120_000, onReply = hear)
    # The step is under way and held: its first line is here.
    check eventually(proc(): bool = sawLog("settings:timezone"))
    # A ping is answered meanwhile, by the thread that reads the channel.
    check askSystemAgent(svPing, ["meanwhile"]).ok
    check heardCount() == 0
    check not sawLog("settings:timezone:done")
    # A second step waits behind the first: a call that waits 100 ms for it
    # hears that it was not answered.
    let late = askSystemAgent(svTimezone, timeoutMs = 100)
    check not late.ok
    check "did not answer" in late.error
    setFlags()
    check eventually(proc(): bool = heardCount() == 1)
    check takeHeard()[0].reply.ok
    # The step nobody waits for any more was still run, after the first.
    check eventually(proc(): bool = loggedEvents("settings:timezone:done").len == 2)

  test "an agent that is killed is started again, and what it was asked is answered":
    setFlags({"hold": "1"})
    startLink()
    check askSystemAgent(svPing).ok
    let pid = systemAgentStatus().pid
    sendSystemAgent(svTimezone, timeoutMs = 120_000, onReply = hear)
    check eventually(proc(): bool = sawLog("settings:timezone"))
    # Killed while its step is still held, and the hold let go after: let go
    # first, the step ends within 10 ms and a busy machine answers it before
    # the kill.
    check posix.kill(Pid(pid), SIGKILL) == 0
    setFlags()
    check eventually(proc(): bool = heardCount() == 1)
    let answer = takeHeard()[0]
    check answer.verb == svTimezone
    check not answer.reply.ok
    check "stopped before it answered" in answer.reply.error
    # The next one is asked as if nothing had happened.
    let reply = askSystemAgent(svPing, ["again"])
    check reply.ok and reply.fields == @["again"]
    let status = systemAgentStatus()
    check status.starts == 2 and status.pid != pid and not alive(pid)
    check sawLog("systemAgent:exit")
    check logField("systemAgent:exit", "unanswered").getInt() == 1

  test "an agent that exits by itself is started again":
    setFlags({"mounts": "exit"})
    startLink()
    check askSystemAgent(svPing).ok
    let pid = systemAgentStatus().pid
    let reply = askSystemAgent(svMounts)
    check not reply.ok
    check "stopped before it answered" in reply.error
    setFlags()
    check askSystemAgent(svMounts).ok
    check systemAgentStatus().pid != pid
    check "exit 7" in systemAgentStatus().lastExit

  test "an agent that stops answering is killed and started again":
    # Asked after 200 ms of silence, given up on after 3 s of it.
    setFlags({"mounts": "stop"})
    startLink(SystemAgentTiming(pingIdleMs: 200, silenceLimitMs: 3000,
                                backoffFirstMs: 50, backoffMaxMs: 200, settledMs: 60_000))
    check askSystemAgent(svPing).ok
    let pid = systemAgentStatus().pid
    sendSystemAgent(svMounts, timeoutMs = 120_000, onReply = hear)
    check eventually(proc(): bool = heardCount() == 1)
    check "said nothing" in takeHeard()[0].reply.error
    check not alive(pid)
    setFlags()
    check askSystemAgent(svPing).ok
    # An agent that answers is left alone, over many times the idle period.
    let kept = systemAgentStatus().pid
    check kept != pid
    sleep(1500)
    check systemAgentStatus().pid == kept and systemAgentStatus().up
    check systemAgentStatus().starts == 2

  test "the agent leaves when its engine closes the channel":
    startLink()
    check askSystemAgent(svPing).ok
    let pid = systemAgentStatus().pid
    stopSystemAgent()
    check not alive(pid)
    # By itself (exit 0), not by a kill.
    check "exit 0" in systemAgentStatus().lastExit
    check not askSystemAgent(svPing).ok

  test "a request that fits no frame is refused here":
    startLink()
    let reply = askSystemAgent(svPing, [newString(2 * 1024 * 1024)])
    check not reply.ok
    check "did not fit" in reply.error
    check askSystemAgent(svPing, [newString(512 * 1024)]).fields[0].len == 512 * 1024

  test "four threads ask while the agent is killed under them":
    startLink()
    check askSystemAgent(svPing).ok
    for i in 0 ..< 4:
      createThread(callers[i], caller, i)
    var kills = 0
    for round in 0 ..< 5:
      sleep(40)
      let pid = systemAgentStatus().pid
      if pid != 0 and posix.kill(Pid(pid), SIGKILL) == 0:
        kills += 1
    joinThreads(callers)
    var total = 0
    for i in 0 ..< 4:
      check wrong[i] == 0
      check okCount[i] + failCount[i] == Rounds
      total += okCount[i]
    check total > 0
    check kills > 0
    # Every posted ping was answered once, whatever became of its agent.
    check eventually(proc(): bool = heardCount() == 4 * ((Rounds + 15) div 16))
    check askSystemAgent(svPing, ["after"]).fields == @["after"]

  test "nothing a caller sent is in a log line":
    # Every line this process logged through all of the above, the link's own
    # (systemAgent:start, systemAgent:exit) among them.
    drainLogs()
    check everLogged.len > 0
    var linkLines = 0
    for line in everLogged:
      check Secret notin line.line
      if line.event.startsWith("systemAgent:"):
        linkLines += 1
    check linkLines > 10

  test "a round trip, measured":
    startLink()
    check askSystemAgent(svPing).ok
    var times: seq[float]
    for i in 0 ..< 2000:
      let asked = getMonoTime()
      discard askSystemAgent(svPing, ["x"])
      times.add(float((getMonoTime() - asked).inNanoseconds) / 1000.0)
    times.sort()
    echo "    ping round trip: median ", times[times.len div 2].formatFloat(ffDecimal, 1),
      " us, p99 ", times[(times.len * 99) div 100].formatFloat(ffDecimal, 1), " us (", times.len, " calls)"
    check times[times.len div 2] < 50_000.0
