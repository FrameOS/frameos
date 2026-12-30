## The update's work that the engine asks for, run by the system agent
## (docs/system-agent.md "What moved: the update's check and start").
##
## The upgrade itself is a process of its own (`frameos upgrade --yes`: a
## transient unit on a root frame, a detached child behind the privileged
## door). What the engine's threads did around it is here: read how it
## stands, ask GitHub which release comes next, and start it. The code is
## frameos/upgrade.nim's, called from another process. An answer is the JSON
## text the frame's admin route sends as its body: nothing picks it apart on
## the way.

import std/json
import frameos/upgrade
import ./protocol

proc upgradeStatusText*(checkLatest: bool): string =
  $frameOSUpgradeStatusPayload(checkLatest)

proc upgradeDryRunText*(): string =
  $performFrameOSUpgrade(FrameOSUpgradeOptions(dryRun: true))

proc scheduleUpgrade*(unlessInFlight: bool): seq[string] =
  ## The check and the start are one step of one lane, so two asks at once
  ## (a nudge delivered twice) cannot both find nothing under way.
  if unlessInFlight and frameOSUpgradeInFlight():
    return @[UpgradeInFlight, ""]
  try:
    @[UpgradeScheduled, $scheduleFrameOSUpgrade()]
  except ValueError as error:
    # No installed release to start: the caller's to say.
    @[UpgradeRefused, error.msg]
  except CatchableError as error:
    # The start itself failed (`systemd-run` said no): an answer too, so the
    # engine can tell it from an agent that could not be asked.
    @[UpgradeFailed, error.msg]
