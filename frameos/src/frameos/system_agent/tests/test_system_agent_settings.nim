## The first tenant of the system agent: what a settings save applies to the
## operating system (server/settings_apply.nim asks, system_agent/settings_jobs.nim
## does). Two processes, this binary its own agent: the steps run in another
## process in the order they were asked, their log lines come back, and a
## driver setup restarts the runtime when it is over, done or not, as the
## worker thread they ran on until 2026.12 did.
import std/[json, options, os, posix, strutils, unittest]
import ../agent
import ../link
import ../protocol
import ../settings_jobs
import ../../channels
import ../../types
import ../../server/settings_apply
import ./agent_harness

proc testStep(step: SettingsStep): string {.gcsafe, nimcall.} =
  log(%*{"event": "settings:" & $step, "agentPid": getCurrentProcessId()})
  if step == ssMounts and flag("mounts") == "hangs":
    sleep(120_000)
  if step == ssDriverSetup and flag("driver") == "fails":
    log(%*{"event": "settings:driver_setup:error", "error": "the overlay is missing"})
    return "the overlay is missing"
  log(%*{"event": "settings:" & $step & ":done"})

proc testZone(zone: string): string {.gcsafe, nimcall.} =
  ## The system's clock, for this binary's agent: nothing is set.
  log(%*{"event": "test:zone", "zone": zone, "agentPid": getCurrentProcessId()})
  if flag("zone") == "fails":
    return "timedatectl said no"

if paramCount() >= 1 and paramStr(1) == SystemAgentCommand:
  setSettingsStepRunnerForTest(testStep)
  setSystemTimeZoneRunnerForTest(testZone)
  quit(runSystemAgentCommand(commandLineParams()[1 .. ^1]))

proc settingsLines(): seq[string] =
  loggedEvents("settings:")

proc restarts(): int =
  while true:
    let (got, message) = eventChannel.tryRecv()
    if not got:
      break
    if message[1] == "restart":
      check message[0].isNone
      check message[3] == eoSystem
      result += 1

suite "settings steps in the system agent":
  setup:
    useFlags()
    setFlags()
    newCase()
    discard restarts()
    setSettingsJobRunnerForTest(nil)
    setSystemAgentCommandForTest(getAppFilename(), @[SystemAgentCommand])

  teardown:
    stopSystemAgent()
    dropFlags()

  test "a save's steps run in the agent, in order, and a driver setup restarts the runtime":
    startSystemAgent()
    queueSettingsJobs(@[sjTimezone, sjMounts, sjDriverSetup], """{"timeZone": "Europe/Tallinn"}""")
    var restarted = 0
    check eventually(proc(): bool =
      restarted += restarts()
      restarted == 1)
    check settingsLines() == @["settings:timezone", "settings:timezone:done", "settings:mounts",
      "settings:mounts:done", "settings:driver_setup", "settings:driver_setup:done"]
    # In the agent's process, not this one.
    for line in logged:
      if line.event == "settings:mounts":
        let pid = parseJson(line.line)["agentPid"].getInt()
        check pid == systemAgentStatus().pid
        check pid != getCurrentProcessId()
    # Neither of the other steps restarts anything.
    queueSettingsJobs(@[sjTimezone, sjMounts], "{}")
    check eventually(proc(): bool = settingsLines().len == 10)
    sleep(100)
    check restarts() == 0

  test "a driver setup that failed says so once and restarts all the same":
    setFlags({"driver": "fails"})
    startSystemAgent()
    queueSettingsJobs(@[sjDriverSetup], "{}")
    var restarted = 0
    check eventually(proc(): bool =
      restarted += restarts()
      restarted == 1)
    # The step's own line: the engine adds none for a step that ran.
    check settingsLines() == @["settings:driver_setup", "settings:driver_setup:error"]

  test "with no agent to ask, each step is an error line and the restart still comes":
    # No link (an engine that never started one): the save itself went
    # through, frame.json is written, and the log says what did not happen.
    queueSettingsJobs(@[sjTimezone, sjDriverSetup], "{}")
    check restarts() == 1
    check settingsLines() == @["settings:timezone:error", "settings:driver_setup:error"]
    for line in logged:
      if line.event.startsWith("settings:"):
        check parseJson(line.line)["error"].getStr() == "the system agent is not running"

  test "a step the agent died under is an error line, and the next save is applied":
    setFlags({"mounts": "hangs"})
    startSystemAgent()
    queueSettingsJobs(@[sjMounts], "{}")
    # The step is under way in the agent: its first line is here.
    check eventually(proc(): bool = settingsLines() == @["settings:mounts"])
    let pid = systemAgentStatus().pid
    # Killed before the flag is taken back: the step logs its line and then
    # reads the flag, so a flag gone in between is a step that does not hang.
    check posix.kill(Pid(pid), SIGKILL) == 0
    setFlags()
    check eventually(proc(): bool = settingsLines() == @["settings:mounts", "settings:mounts:error"])
    check "stopped before it answered" in logField("settings:mounts:error", "error").getStr()
    logged = @[]
    queueSettingsJobs(@[sjMounts], "{}")
    check eventually(proc(): bool = settingsLines() == @["settings:mounts", "settings:mounts:done"])
    check systemAgentStatus().pid != pid
    check restarts() == 0

  test "a zone the cloud handed over is set by the agent, and what failed comes back":
    # No agent: the caller hears why, and logs it.
    check applyTimeZoneToSystem("Europe/Tallinn") == "the system agent is not running"
    startSystemAgent()
    check applyTimeZoneToSystem("Europe/Tallinn") == ""
    check logField("test:zone", "zone").getStr() == "Europe/Tallinn"
    let pid = logField("test:zone", "agentPid").getInt()
    check pid == systemAgentStatus().pid and pid != getCurrentProcessId()
    setFlags({"zone": "fails"})
    check applyTimeZoneToSystem("America/Argentina/Buenos_Aires") == "timedatectl said no"
    check logField("test:zone", "zone").getStr() == "America/Argentina/Buenos_Aires"

  test "a test's runner takes the job in the agent's place":
    var taken {.global.}: seq[SettingsJob]
    setSettingsJobRunnerForTest(proc(job: SettingsJob) {.gcsafe.} =
      {.cast(gcsafe).}:
        taken.add(job))
    startSystemAgent()
    queueSettingsJobs(@[sjTimezone], "{\"a\": 1}")
    check taken.len == 1 and taken[0].kind == sjTimezone and taken[0].configJson == "{\"a\": 1}"
    sleep(100)
    check settingsLines().len == 0
    setSettingsJobRunnerForTest(nil)
