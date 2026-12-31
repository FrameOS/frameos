## What a settings save applies to the operating system, run by the system
## agent (docs/system-agent.md "What moved: the settings steps").
##
## `frameos setup` (a backend deploy, the on-device upgrade) applies the parts
## of frame.json the operating system has to know about: the time zone into
## /etc/localtime, Samba mountpoints into /etc/fstab, the display driver's
## overlays and boot config. A save on the frame (the admin page, a cloud
## `set_settings`) asks for the matching step here. `mount -a` and an apt
## install can take minutes, so neither a mummy worker (the save's HTTP
## response) nor the runner (the panel) waits for them: until 2026.12 they ran
## on a worker thread of the engine's process (server/settings_apply.nim), now
## they run in the agent's.
##
## Each step reads frame.json itself when it runs: the save wrote it before it
## asked, and what a step needs of it (a Samba password among it) never
## crosses the channel. Outcomes are log events (`settings:*`), which the
## engine's logger gets from the agent and the admin page streams live.

import std/[json, os, strutils]
import frameos/channels
import frameos/config
import frameos/device_setup
import frameos/privileged
import frameos/samba_mounts
import frameos/setup as frameSetup
import frameos/types

type
  SettingsStep* = enum
    ## The log's names for the steps: `settings:<step>`, `settings:<step>:done`.
    ssTimezone = "timezone"
    ssMounts = "mounts"
    ssDriverSetup = "driver_setup"

  SettingsStepRunner* = proc(step: SettingsStep): string {.gcsafe, nimcall.}
    ## A test's stand-in for a step. What it returns is the step's answer.

proc runDriverSetup(): tuple[ok: bool, output: string] =
  ## The portal's display-setup step (portal.nim runDriverSetupFromSavedConfig):
  ## the privileged door on a hardened Buildroot frame, `sudo` elsewhere.
  ## `--reboot-if-required` lets a new overlay reboot the frame; otherwise
  ## the engine restarts itself so the driver re-inits.
  if privilegedDoorAvailable():
    let res = requestPrivileged(pvApplyDriverSetup, %*{"rebootIfRequired": true}, timeoutMs = 15 * 60 * 1000)
    return (res.ok, if res.ok: res.output else: res.error)
  let binary = getAppFilename()
  let appDir = getAppDir()
  if binary.len == 0 or appDir.len == 0:
    return (false, "runtime path not available")
  let res = runSetupCommand(
    "cd " & shellQuote(appDir) & " && " & privilegedCommand(shellQuote(binary) & " driver-setup --reboot-if-required"),
    raiseOnError = false,
  )
  (res.exitCode == 0, res.output.strip())

proc applySettingsStep(step: SettingsStep): string =
  # The setup steps run shell commands through device_setup's injectable
  # runner (a global, for the tests); the settings lane is the only thread
  # of the agent that calls it.
  var frameConfig: FrameConfig
  try:
    frameConfig = readConfig()
  except CatchableError as e:
    log(%*{"event": "settings:" & $step & ":error", "error": "could not parse the saved config: " & e.msg})
    return
  case step
  of ssTimezone:
    let zone = frameConfig.timeZone.strip()
    log(%*{"event": "settings:timezone", "timeZone": zone, "message": "Applying the time zone to the system clock"})
    try:
      # setupTimezone refuses anything that is not an IANA zone name before
      # it touches /etc/localtime; through the door it is validated again.
      discard frameSetup.setupTimezone(zone)
      log(%*{"event": "settings:timezone:done", "timeZone": zone})
    except CatchableError as e:
      log(%*{"event": "settings:timezone:error", "timeZone": zone, "error": e.msg})
  of ssMounts:
    log(%*{"event": "settings:mounts", "message": "Applying Samba mountpoints (/etc/fstab, mount -a)"})
    try:
      discard setupSambaMounts(frameConfig.mountpoints)
      log(%*{"event": "settings:mounts:done"})
    except CatchableError as e:
      log(%*{"event": "settings:mounts:error", "error": e.msg})
  of ssDriverSetup:
    log(%*{"event": "settings:driver_setup", "device": frameConfig.device,
      "message": "Running display driver setup, then restarting FrameOS"})
    let (ok, output) = runDriverSetup()
    if ok:
      log(%*{"event": "settings:driver_setup:done", "device": frameConfig.device})
    else:
      log(%*{"event": "settings:driver_setup:error", "device": frameConfig.device, "error": output})
      result = output

type SystemTimeZoneRunner* = proc(zone: string): string {.gcsafe, nimcall.}
  ## A test's stand-in for `applySystemTimeZone`.

var stepRunner: SettingsStepRunner
var zoneRunner: SystemTimeZoneRunner

proc setSettingsStepRunnerForTest*(runner: SettingsStepRunner) =
  ## Before the agent's first request: the lane reads it unlocked.
  stepRunner = runner

proc runSettingsStep*(step: SettingsStep): string {.gcsafe.} =
  ## One step, on the settings lane. What it logged is its outcome; the text
  ## it returns is what a failed driver setup said.
  {.cast(gcsafe).}:
    if not stepRunner.isNil:
      return stepRunner(step)
    try:
      result = applySettingsStep(step)
    except CatchableError as e:
      log(%*{"event": "settings:" & $step & ":error", "error": e.msg})

proc setSystemTimeZoneRunnerForTest*(runner: SystemTimeZoneRunner) =
  ## Before the agent's first request, like the step runner.
  zoneRunner = runner

proc applySystemTimeZone*(zone: string): string {.gcsafe.} =
  ## A zone the engine was handed (a cloud's `set_settings`, an enrollment)
  ## into the system's clock, on the settings lane. "" or why not: the engine
  ## logs the outcome, as it did when its cloud link's thread made this call
  ## itself. `setupTimezone` refuses anything that is not an IANA zone name
  ## before it touches /etc/localtime, whatever the engine checked.
  {.cast(gcsafe).}:
    if not zoneRunner.isNil:
      return zoneRunner(zone)
    try:
      discard frameSetup.setupTimezone(zone)
    except CatchableError as e:
      result = e.msg
