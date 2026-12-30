## What the engine asks of its system agent and what the agent says unasked
## (docs/system-agent.md "How it works"). A verb is a number and its fields are
## plain values in a fixed order: this file is the whole contract, and both
## ends are compiled from it in one binary.
##
## A new piece of system work is a verb here, a case in the agent
## (agent.nim `answer`) and a call where the engine wants it done. A field is
## never a ref, never JSON the far side picks apart, and never a secret that
## frame.json already holds: the agent reads frame.json itself.

import frameos/version

const
  SystemAgentCommand* = "system-agent"
    ## The role of the binary: `frameos system-agent --fd=N`. Never plain
    ## `agent`: that was FrameOS Remote's name until 2026 (frame.json's
    ## `agent`, the `frameos_agent` service the setup still cleans away).
  SystemAgentProtocol* = 1
    ## Counted up when a frame's meaning changes. The hello carries it with
    ## the compiled version, so a mismatch names itself in the log.

type
  SystemVerb* = enum
    svPing = 1
      ## The fields come back as they went. The link's heartbeat, and the
      ## round trip the docs measure.
    svTimezone = 2
      ## The time zone of frame.json into the system's clock
      ## (/etc/localtime, timedatectl or the privileged door). No fields.
    svMounts = 3
      ## The Samba mountpoints of frame.json into /etc/fstab, and mounted.
      ## No fields: the credentials stay on disk.
    svDriverSetup = 4
      ## The display driver's setup for frame.json's device (overlays, boot
      ## config; it may schedule a reboot). Reply: [0] what the setup said
      ## when it failed.
    svSystemTimeZone = 5
      ## This zone into the system's clock, whatever frame.json says: what a
      ## cloud's `set_settings` or an enrollment handed the engine. [0] the
      ## zone, an IANA name. Reply: [0] why it was not set, "" when it was.

  SystemEvent* = enum
    seLog = 1
      ## A log line of the agent's work, for the engine's logger:
      ## [0] its time (epoch seconds), [1] the event's name, [2] the line as
      ## the JSON text it is on its way off the frame.

  SystemLane* = enum
    ## The agent's workers. A lane runs its requests one at a time, in the
    ## order they came; two lanes do not wait for one another.
    slInline   ## answered by the thread that reads the channel
    slSettings ## what a settings save applies to the operating system

proc systemAgentHello*(): string =
  ## What the agent says first and the engine expects to hear.
  "frameos-system-agent/" & $SystemAgentProtocol & " " & compiledFrameOSVersion()

proc laneOf*(verb: SystemVerb): SystemLane =
  case verb
  of svPing: slInline
  of svTimezone, svMounts, svDriverSetup, svSystemTimeZone: slSettings

proc verbOf*(number: uint16, verb: var SystemVerb): bool =
  ## The verb a frame names, false for a number this build has none for.
  if number < uint16(ord(low(SystemVerb))) or number > uint16(ord(high(SystemVerb))):
    return false
  verb = SystemVerb(number)
  true

proc eventOf*(number: uint16, event: var SystemEvent): bool =
  if number < uint16(ord(low(SystemEvent))) or number > uint16(ord(high(SystemEvent))):
    return false
  event = SystemEvent(number)
  true
