import asyncdispatch
from std/json import `$`
import std/os
import std/options
import std/segfaults
import std/strutils
import std/times
from ./frameos/boot_guard import clearBootCrashCount, updateBootGuardFailureDetails, BOOT_GUARD_FALLBACK_SCENE_ID
from ./frameos/frameos import startFrameOS, describeFatalStartupError, fatalStartupRetryAction,
  loadFatalErrorBehavior, renderFatalStartupError
from ./frameos/setup import setupFrameOS, setupFrameOSDrivers, scheduleSetupRebootIfRequired,
  startFrameOSSystemdServices, writeSetupReleasePayload
from ./frameos/upgrade import frameOSUpdateCheck, runFrameOSUpgrade, parseFrameOSUpgradeOptions
from ./frameos/privileged_worker import runPrivilegedWorker
from ./frameos/display_patch import runSetDisplay
from ./frameos/version import compiledFrameOSVersion
from ./frameos/net_guard import NetGuardCommand, runNetGuard
from ./frameos/system_agent/protocol import SystemAgentCommand
from ./frameos/system_agent/agent import runSystemAgentCommand

proc printHelp() =
  echo "FrameOS version: " & compiledFrameOSVersion()
  echo ""
  echo "Available commands:"
  echo "  start   Start FrameOS (default)"
  echo "  version Print the compiled version and exit (--version, -v)"
  echo "  check   Verify the binary can start"
  echo "  setup   Run device setup for this build"
  echo "         --with-setup=/boot/frameos-setup.json[.gz] to install from first-boot setup JSON"
  echo "         --reboot-if-required to let setup reboot after changes that require it"
  echo "  driver-setup"
  echo "          Run display driver setup for the current frame.json"
  echo "          --reboot-if-required to let setup reboot after changes that require it"
  echo "  set-display"
  echo "          Patch the display device (and optional size/rotation/vcom/upload URL) into frame.json"
  echo "          --device=<key> [--frame-json=PATH] [--width=N] [--height=N] [--rotate=0|90|180|270]"
  echo "          [--vcom=F] [--upload-url=URL]; run driver-setup afterwards"
  echo "  upgrade Upgrade this installed frame to the latest GitHub release"
  echo "          --check to print the release an upgrade installs next, as JSON, and exit"
  echo "          --dry-run to validate and print the upgrade plan without changing files"
  echo "          --no-reboot to stop after staging when the new release needs a reboot"
  echo "  privileged-worker"
  echo "          Root side of the privileged door on Buildroot frames: drain"
  echo "          /srv/frameos/privileged/queue and exit (started by frameos-privileged.path)"
  echo "  system-agent"
  echo "          The system agent: the frame's system work (what a settings save applies"
  echo "          to the operating system) in a process of its own. Started by the"
  echo "          runtime, which hands it its channel (--fd=N); nothing to run by hand"
  echo "  net-guard"
  echo "          Run a program held to the frame's local network access (the runtime"
  echo "          starts ffmpeg through it): [--reach ADDRESS:PORT]... -- COMMAND [ARGS]"
  echo "  help    Show this help"

when isMainModule:
  try:
    let args = commandLineParams()
    when defined(android):
      # The Linux image's own paths: an Android frame is updated by its app
      # (the APK carries this runtime), never by a release tarball, and
      # nothing here runs as root. `upgrade --check` is the app's question.
      if args.len > 0 and args[0] in ["setup", "driver-setup", "privileged-worker", "upgrade", SystemAgentCommand] and
          args != @["upgrade", "--check"]:
        stderr.writeLine("frameos " & args[0] &
          ": not available on Android, the app updates and configures this runtime")
        quit(1)
    if args.len > 0 and args[0] in ["version", "--version", "-v"]:
      # Printed and nothing else: `frameos --version` used to fall through to
      # the start branch below (every unrecognised `--flag` does) and boot a
      # second runtime alongside the running service.
      echo compiledFrameOSVersion()
    elif args.len > 0 and args[0] == NetGuardCommand:
      # The runtime starts every ffmpeg it has to hold through this, and it
      # becomes that program (docs/lan-access.md "A child process").
      quit(runNetGuard(args[1 .. ^1]))
    elif args.len > 0 and args[0] == "check":
      echo "FrameOS check: passed 🎉"
    elif args.len > 0 and args[0] in ["help", "--help", "-h"]:
      printHelp()
    elif args.len > 0 and args[0] == "setup":
      var setupFromFile = ""
      var activateServices = false
      var rebootIfRequired = false
      var i = 1
      while i < args.len:
        let arg = args[i]
        if arg.startsWith("--with-setup="):
          setupFromFile = arg["--with-setup=".len .. ^1]
          activateServices = true
        elif arg == "--with-setup":
          if i + 1 >= args.len:
            raise newException(ValueError, "FrameOS setup --with-setup requires a path")
          setupFromFile = args[i + 1]
          activateServices = true
          i += 1
        elif arg == "--reboot-if-required":
          rebootIfRequired = true
        else:
          raise newException(ValueError, "FrameOS setup only accepts --with-setup and --reboot-if-required")
        i += 1
      let setupResult = setupFrameOS(setupFromFile)
      if setupFromFile.len > 0:
        writeSetupReleasePayload(setupFromFile)
      if setupResult.rebootRequired:
        if rebootIfRequired:
          discard scheduleSetupRebootIfRequired(setupResult, "FrameOS setup")
          quit(0)
        quit(2)
      if activateServices:
        startFrameOSSystemdServices(setupFromFile)
      quit(0)
    elif args.len > 0 and args[0] == "driver-setup":
      var rebootIfRequired = false
      if args.len > 1:
        for arg in args[1 .. ^1]:
          if arg == "--reboot-if-required":
            rebootIfRequired = true
          else:
            raise newException(ValueError, "FrameOS driver-setup only accepts --reboot-if-required")
      let setupResult = setupFrameOSDrivers()
      if setupResult.rebootRequired:
        if rebootIfRequired:
          discard scheduleSetupRebootIfRequired(setupResult, "FrameOS driver setup")
          quit(0)
        quit(2)
      quit(0)
    elif args.len > 0 and args[0] == "set-display":
      quit(runSetDisplay(if args.len > 1: args[1 .. ^1] else: @[]))
    elif args == @["upgrade", "--check"]:
      echo $frameOSUpdateCheck()
    elif args.len > 0 and args[0] == "upgrade":
      let upgradeArgs = if args.len > 1: args[1 .. ^1] else: @[]
      quit(runFrameOSUpgrade(parseFrameOSUpgradeOptions(upgradeArgs)))
    elif args.len > 0 and args[0] == "privileged-worker":
      quit(runPrivilegedWorker())
    elif args.len > 0 and args[0] == SystemAgentCommand:
      # The engine's system agent (frameos/system_agent, docs/system-agent.md): it
      # lives as long as the engine that started it.
      quit(runSystemAgentCommand(args[1 .. ^1]))
    elif args.len == 0 or args[0] == "start" or args[0].startsWith("--"):
      var firstFatalFailureAt = 0.0
      while true:
        try:
          waitFor startFrameOS() # blocks forever
          break
        except CatchableError as e:
          let fatalError = describeFatalStartupError(e)
          stderr.writeLine(fatalError.message)
          if fatalError.showStackTrace:
            stderr.writeLine(e.getStackTrace())

          if firstFatalFailureAt <= 0:
            firstFatalFailureAt = epochTime()
          let action = fatalStartupRetryAction(loadFatalErrorBehavior(), firstFatalFailureAt, epochTime())

          if action.quitProcess:
            updateBootGuardFailureDetails(
              some(BOOT_GUARD_FALLBACK_SCENE_ID),
              some("Boot Guard"),
              some(fatalError.message),
            )
            quit(1)

          clearBootCrashCount()
          if action.showError:
            renderFatalStartupError(fatalError)
          stderr.writeLine("FrameOS fatal: retrying in " & $action.retrySeconds.int & " seconds")
          sleep(max(1, action.retrySeconds.int) * 1000)
    else:
      printHelp()
      raise newException(ValueError, "Unknown FrameOS command: " & args[0])
  except CatchableError as e:
    let fatalError = describeFatalStartupError(e)
    stderr.writeLine(fatalError.message)
    if fatalError.showStackTrace:
      stderr.writeLine(e.getStackTrace())
    quit(1)
