## The engine's side of a FrameOS update (docs/system-agent.md "What moved:
## the update's check and start"). The frame's admin page and a cloud's nudge
## ask here. The system agent runs frameos/upgrade.nim's code in its own
## process and answers with text: no thread of the engine asks GitHub, parses
## a release or starts the upgrade's process any more.
##
## An Android frame has no agent and no upgrade of its own (its app carries
## the runtime): its status is read here, as it was, and nothing is started.

import frameos/system_agent/protocol
when defined(android):
  import std/json
  import frameos/upgrade
else:
  import frameos/system_agent/link

type
  UpgradeAnswerKind* = enum
    uaStatus   ## `text` is the status, as the JSON text a route sends
    uaInFlight ## one is under way, and it was not started again
    uaRefused  ## nothing to start here; `text` says why
    uaFailed   ## the start was tried and failed; `text` is the error
    uaUnasked  ## the system agent could not be asked; `text` says why

  UpgradeAnswer* = object
    kind*: UpgradeAnswerKind
    text*: string

const
  StatusTimeoutMs = 30_000
  ReleaseTimeoutMs = 120_000
    ## The release, its stops and the stop's release are three requests of
    ## 30 s at most (upgrade.nim `fetchReleaseMetadata`).
  ScheduleTimeoutMs = 60_000

when not defined(android):
  proc asked(verb: SystemVerb, fields: openArray[string], timeoutMs: int): UpgradeAnswer =
    let reply = askSystemAgent(verb, fields, timeoutMs = timeoutMs)
    if not reply.ok:
      return UpgradeAnswer(kind: uaUnasked, text: reply.error)
    if verb != svUpgradeSchedule:
      if reply.fields.len < 1:
        return UpgradeAnswer(kind: uaUnasked, text: "the system agent's answer was empty")
      return UpgradeAnswer(kind: uaStatus, text: reply.fields[0])
    if reply.fields.len < 2:
      return UpgradeAnswer(kind: uaUnasked, text: "the system agent's answer was empty")
    case reply.fields[0]
    of UpgradeScheduled: UpgradeAnswer(kind: uaStatus, text: reply.fields[1])
    of UpgradeInFlight: UpgradeAnswer(kind: uaInFlight)
    of UpgradeRefused: UpgradeAnswer(kind: uaRefused, text: reply.fields[1])
    else: UpgradeAnswer(kind: uaFailed, text: reply.fields[1])

proc upgradeStatus*(checkLatest = false): UpgradeAnswer {.gcsafe.} =
  ## How the update stands, and with `checkLatest` which release one installs.
  when defined(android):
    {.cast(gcsafe).}:
      UpgradeAnswer(kind: uaStatus, text: $frameOSUpgradeStatusPayload(false))
  else:
    if checkLatest:
      asked(svUpgradeCheck, [], ReleaseTimeoutMs)
    else:
      asked(svUpgradeStatus, [], StatusTimeoutMs)

proc upgradeDryRun*(): UpgradeAnswer {.gcsafe.} =
  when defined(android):
    UpgradeAnswer(kind: uaRefused, text: "This frame updates with its app")
  else:
    asked(svUpgradeDryRun, [], ReleaseTimeoutMs)

proc scheduleUpgrade*(unlessInFlight = false): UpgradeAnswer {.gcsafe.} =
  ## Start the upgrade. `unlessInFlight`: not when the status file says one
  ## is queued or running.
  when defined(android):
    UpgradeAnswer(kind: uaRefused, text: "This frame updates with its app")
  else:
    asked(svUpgradeSchedule, [if unlessInFlight: "1" else: ""], ScheduleTimeoutMs)
