## What an on-device settings save has to do beyond reloading the runtime's
## own config.
##
## `frameos setup` (run by a backend deploy and by the on-device upgrade)
## applies the parts of frame.json the operating system has to know about:
## the time zone into /etc/localtime, Samba mountpoints into /etc/fstab, the
## display driver's overlays and boot config. The local admin page saves the
## same fields, and used to leave them in frame.json only — a mountpoint
## edited on the frame never mounted, a time zone never reached libc. The
## save now asks the system agent for the matching step (frameos/system_agent,
## docs/system-agent.md): `mount -a` and an apt install can take minutes, and
## neither a mummy worker (the save's HTTP response) nor the runner (the
## panel) should wait for them. Until 2026.12 the steps ran on a worker
## thread of this process. Outcomes are log events (`settings:*`), which the
## admin page streams live.
import std/[json, locks, os]
import frameos/system_agent/link
import frameos/system_agent/protocol
import frameos/channels
when defined(android):
  from frameos/setup import setupTimezone
import ./api

type
  SettingsJobKind* = enum
    sjTimezone = "timezone"
    sjMounts = "mounts"
    sjDriverSetup = "driver_setup"

  SettingsJob* = object
    kind*: SettingsJobKind
    ## The merged frame.json the save wrote, as text. The agent applies what
    ## frame.json says when the step runs, so this goes no further than a
    ## test's runner.
    configJson*: string

  SettingsJobRunner* = proc(job: SettingsJob) {.gcsafe.}

proc settingsJobsFor*(change: FrameConfigChange, mode: string): seq[SettingsJobKind] =
  ## Which system steps a change needs on a frame of this `mode`. A step the
  ## platform has no way to apply is not queued: Samba mounts need apt and
  ## a writable /etc/fstab (Raspberry Pi OS), Buildroot images ship none of
  ## it and `frameos setup` skips them there too.
  let hostOs = mode in ["rpios", "buildroot"]
  if change.timezone and hostOs:
    result.add(sjTimezone)
  if change.mounts and mode == "rpios":
    result.add(sjMounts)
  if change.device and hostOs:
    result.add(sjDriverSetup)

proc settingsJobNames*(kinds: seq[SettingsJobKind]): JsonNode =
  result = newJArray()
  for kind in kinds:
    result.add(%($kind))

const RestartAfterReplyMs* = 1500
  ## A restart a request asked for waits this long for the request's reply.
  ## The runner's restart is `quit`, and mummy writes a reply from its own
  ## thread after the handler returns: a save that restarted at once cut its
  ## own reply off (a backend's push to a Pi 5 got 108 of 165 KB and failed
  ## the deploy the frame had applied, 2026-11-25 bench). The ESP32 waits
  ## 750 ms for its one-line replies (fos_http.c `restart_task`); a Pi's save
  ## answers with the whole frame, so twice that.

var restartAfterReplyMs = RestartAfterReplyMs
var restartThread: Thread[tuple[delayMs: int, origin: EventOrigin]]
var restartLock: Lock
initLock(restartLock)
var restartQueued = false

proc setRestartAfterReplyMsForTest*(ms: int) =
  withLock restartLock:
    restartAfterReplyMs = ms
    # Each test asks for its own restart: no process quits under them.
    if restartQueued:
      joinThread(restartThread)
      restartQueued = false

proc restartLater(args: tuple[delayMs: int, origin: EventOrigin]) {.thread.} =
  sleep(args.delayMs)
  {.cast(gcsafe).}:
    sendEvent("restart", %*{}, args.origin)

proc restartAfterReply*(origin = eoSystem) {.gcsafe.} =
  ## Restart the runtime once the reply to the request being handled is out:
  ## call it after `request.respond`, never before. One restart is queued at
  ## most; the process ends with it.
  withLock restartLock:
    {.cast(gcsafe).}:
      if restartQueued:
        return
      restartQueued = true
      createThread(restartThread, restartLater, (restartAfterReplyMs, origin))

const SettingsStepTimeoutMs = 30 * 60 * 1000
  ## How long the engine waits to hear that a step is over: an apt install
  ## behind a slow mirror, a driver setup through the privileged door (15
  ## minutes a command). Past it the step is taken for lost, and a driver
  ## setup's restart is not held up any longer.

const SystemTimeZoneTimeoutMs = 2 * 60 * 1000

proc applyTimeZoneToSystem*(timeZone: string): string {.gcsafe.} =
  ## A zone into the system's clock now: "" when the system agent set it,
  ## else why not. For a zone the cloud handed over (`set_settings`, an
  ## enrollment), whose thread waits for the answer as it waited when it ran
  ## `timedatectl` itself. The caller has checked that it is an IANA name,
  ## and the agent's side checks again.
  when defined(android):
    # No agent, and nothing to set: the app owns the clock. As before.
    {.cast(gcsafe).}:
      try:
        discard setupTimezone(timeZone)
      except CatchableError as e:
        result = e.msg
  else:
    let reply = askSystemAgent(svSystemTimeZone, [timeZone], timeoutMs = SystemTimeZoneTimeoutMs)
    if not reply.ok:
      reply.error
    elif reply.fields.len > 0:
      reply.fields[0]
    else:
      ""

var jobRunner: SettingsJobRunner
var runnerLock: Lock
initLock(runnerLock)

proc setSettingsJobRunnerForTest*(runner: SettingsJobRunner) =
  ## A test's stand-in for the agent: called with each job where it is
  ## queued. nil asks the agent again.
  withLock runnerLock:
    jobRunner = runner

proc verbFor(kind: SettingsJobKind): SystemVerb =
  case kind
  of sjTimezone: svTimezone
  of sjMounts: svMounts
  of sjDriverSetup: svDriverSetup

proc settingsStepDone(verb: SystemVerb, reply: SystemReply) {.gcsafe, nimcall.} =
  ## On the link's thread, when the agent has run a step or could not be
  ## asked. What a step did it logged itself; what is logged here is a step
  ## that never ran.
  {.cast(gcsafe).}:
    if not reply.ok:
      let kind = case verb
        of svTimezone: $sjTimezone
        of svMounts: $sjMounts
        else: $sjDriverSetup
      log(%*{"event": "settings:" & kind & ":error", "error": reply.error})
    if verb == svDriverSetup:
      # The driver reads its config at init; the config is saved either way.
      # If setup scheduled a reboot this restart is moot, and harmless.
      sendEvent("restart", %*{}, eoSystem)

proc queueSettingsJobs*(kinds: seq[SettingsJobKind], configJson: string) {.gcsafe.} =
  ## Hands the steps to the system agent, in order. Never blocks: the agent
  ## runs them one at a time and a step it has no room for (64 behind the
  ## one that runs) comes back as a `settings:<step>:error` line.
  for kind in kinds:
    var runner: SettingsJobRunner
    withLock runnerLock:
      {.cast(gcsafe).}:
        runner = jobRunner
    if not runner.isNil:
      try:
        runner(SettingsJob(kind: kind, configJson: configJson))
      except CatchableError as e:
        {.cast(gcsafe).}:
          log(%*{"event": "settings:" & $kind & ":error", "error": e.msg})
      continue
    when defined(android):
      # An Android frame has no system agent (docs/system-agent.md): its
      # app owns the clock and the display, there is no fstab, and `frameos
      # driver-setup` refuses to run there. What is left of a step is the
      # restart a changed driver config needs.
      if kind == sjDriverSetup:
        sendEvent("restart", %*{}, eoSystem)
    else:
      sendSystemAgent(verbFor(kind), timeoutMs = SettingsStepTimeoutMs, onReply = settingsStepDone)
