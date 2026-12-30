# The system agent: a Linux frame's system work in a process of its own

`docs/greenfield.md` decision 7 and step 5.2: on Linux, network, upgrade and
mount management leave the engine's process, so the engine is the same
program as on the ESP32: one thread for scene work, and I/O workers that
exchange plain values.

The system agent is where that work goes. This document is how it works,
what was decided and why, what it costs, how it fails, and what is left to
move into it. The code is `frameos/src/frameos/system_agent/`.

It is not FrameOS Remote. Remote was called "the agent" until 2026 (frame.json
still says `agent`, and the setup still removes `frameos-agent.service`), so
this one is always "the system agent", `frameos system-agent`, `system_agent/`.

## What runs where

| Process | Started by | User | Does |
| --- | --- | --- | --- |
| the engine (`frameos`) | `frameos.service` | the service's | scenes, drawing, the HTTP server, the cloud link |
| the system agent (`frameos system-agent --fd=N`) | the engine, as its child | the engine's | what the frame applies to its operating system |
| the upgrade (`frameos upgrade --yes`) | the system agent, when asked: a transient unit on a root frame, a detached child on a door frame | the service's | download, check, install (`docs/upgrade-stops.md`) |
| the privileged worker (`frameos privileged-worker`) | `frameos-privileged.path` | root | the door's verbs (`docs/buildroot-privileges.md` §4) |

One binary, four roles. `ps` and `top` show the agent as `frameos-system`.

## How it works

**Start.** `startFrameOS` calls `startSystemAgent()` once (`link.nim`). It
starts one thread, the link, and returns. The link makes a socket pair
(`AF_UNIX`, `SOCK_STREAM`, both ends close-on-exec, made under the spawn lock
of `utils/process.nim`), and starts `/proc/self/exe system-agent --fd=N` with
the far end kept open under its own number. `/proc/self/exe` and not the path:
the agent is then the build its engine is, even after a deploy put another
file at `/srv/frameos/current/frameos`. An older build at the path would not
know the role and would start a second runtime, as `frameos --version` once
did.

**Hello.** The agent's first frame is `frameos-system-agent/<protocol>
<compiled version>`. The link compares it with its own and ends an agent that
says anything else. That is the whole versioning: the two are one file, so
there is no negotiation and no old peer to speak to.

**Frames.** `wire.nim`. A frame is a length, a kind (hello, request, reply,
event), an outcome, a verb number, a request id, and fields that are byte
strings. 1 MiB and 256 fields at most. No JSON is built or parsed for the
channel. A field may be text that is JSON where that text is what travels
anyway (a log line, the body of an HTTP answer).

**Verbs.** `protocol.nim`. The engine asks with a verb and fields, the agent
answers with fields:

| Verb | Fields | Answer | Lane |
| --- | --- | --- | --- |
| `svPing` | any | the same fields | the reader |
| `svTimezone` | none | none | settings |
| `svMounts` | none | none | settings |
| `svDriverSetup` | none | `[0]` what a failed setup said, or "" | settings |
| `svSystemTimeZone` | `[0]` an IANA zone | `[0]` why it was not set, or "" | settings |
| `svUpgradeStatus` | none | `[0]` the update's status, as JSON text | upgrade |
| `svUpgradeCheck` | none | `[0]` the same, with the release an update installs | release |
| `svUpgradeDryRun` | none | `[0]` the status a dry run wrote, as JSON text | release |
| `svUpgradeSchedule` | `[0]` "1": not while one is under way | `[0]` `scheduled`, `in_flight`, `refused` or `failed`; `[1]` the status as JSON text, or why not | upgrade |

**Asking.** From any thread of the engine:

- `askSystemAgent(verb, fields, timeoutMs)` waits for the answer.
- `sendSystemAgent(verb, fields, timeoutMs, onReply)` returns at once. The
  handler runs on the link thread, once, whatever happens.

Neither raises. An agent that is down, gone or late is a reply that is not
`ok`, with the reason in `error`. A handler may log, send the runner an event
and `sendSystemAgent`. It may not `askSystemAgent`: that would wait for the
thread it runs on.

**Lanes.** In the agent, the thread that reads the channel answers a ping
itself and hands every other request to its lane: one worker thread with a
queue of 64 requests that runs them one at a time. A slow step (an apt
install, a `mount -a` against a NAS that is off) holds up the steps behind it
in its lane, as it did when it was a thread of the engine, and nothing else.

**Logs.** The agent has no logger thread. `log()` in the agent's process
(`channels.nim` `setProcessLogSink`) sends the line to the engine as an
event, with the agent's own timestamp, and the engine's logger writes it
where every other line goes: the log file, the admin page's stream, the
backend, the cloud. A step's `settings:*` lines are the same lines as before.

**What crosses.** Verbs, byte strings, a boolean. Never a ref, a config
object or a `JsonNode`: there is no way to send one. What the agent needs of
frame.json it reads itself (`readConfig()`), after the engine saved it, so no
setting is copied onto the channel.

## Decisions

### The engine starts the agent; no unit of its own (yet)

There were two ways: a second systemd unit, or a child of the engine.

A child was chosen because nothing else on the frame then has to change. The
engine stays the service's main process, so `Type=notify`, the watchdog, the
exit status file, `MemoryMax` and the Buildroot ownership step are what they
were. No install step exists for it: a release that is put in place and
restarted has its agent. That matters because three installers write units
(the backend's deploy, `frameos setup`, a Buildroot image's overlay) and a
frame in the field is updated by whichever it has. `KillMode` is the unit's
default, so a `systemctl restart frameos` takes the agent with it.

The cost of a child: **the agent does not outlive its engine.** An engine
that crashes, is restarted by a deploy or by the watchdog takes the agent
with it. For the tenant moved so far that is what happened before, when the
work ran on a thread of the engine: a `mount -a` under way finishes by
itself, an apt install is cut off, and the next save runs the step again. For
the network tenants it sets a rule, below ("What is left"): the agent that
starts finds the system as it is and takes it over, because the one that set
it up may be gone.

A unit of its own (`frameos-system.service`, `PartOf=` nothing, a socket
under `/run/frameos/`) would let the agent outlive an engine restart, which
is what a hotspot or a link watchdog would want. It needs a Pi to get right
(a second unit in three installers, the socket's permissions under
`ProtectSystem=strict`, a release whose engine and agent are briefly two
builds), so it is left for when a tenant needs it. Such a unit is never
named `frameos-agent.service`: `legacyRemoteCleanupScript` (`setup.nim`)
deletes that name on every setup.

### A socket pair, and frames of byte strings

A socket pair has no name in the file system: no path to place, no
permission to get wrong, and nobody else on the frame can connect to it. The
unprivileged unit allows it (`RestrictAddressFamilies` has `AF_UNIX`). It
closes when either process ends, which is how each side learns the other is
gone. A stream of length-prefixed frames is all the two need: there is one
peer, of the same build.

### Nothing on the channel is logged

The link logs that an agent started, that one went and why, and nothing
else. It never logs a field: when the network tenants move, a Wi-Fi password
typed on the frame crosses here on its way to `nmcli`. A request's fields are
dropped from the engine's memory when they are written to the socket. The
test `nothing a caller sent is in a log line` holds every line the link
writes to that, with the agent killed under the callers.

Secrets that frame.json holds (the hotspot passphrase, the access key, the
backend's key) do not cross at all: the agent reads frame.json.

### The same user, the same door

The agent runs as the engine's user: root on Raspberry Pi OS and on the
images that run the runtime as root (`raspberry-pi-32`, a backend's
personalized image), `frameos` on a generic Buildroot image. There it has no
more rights than the engine has, and asks root the way the engine did: the
privileged door, its closed list of verbs, its validated arguments
(`docs/buildroot-privileges.md` §4). `runDriverSetup` is the engine's code
moved, and still calls `requestPrivileged(pvApplyDriverSetup, ...)`.

So the agent is not a way round the door, and no door verb was added or
changed. It is also not a privilege boundary: a scene that took over the
engine's process can ask the agent for any verb the engine can. What it
gains is what the step is after: the work is out of the engine's address
space and off its threads.

### No fallback inside the engine

When the agent cannot be asked, the step is not run on a thread of the
engine in its place: a second path that only runs when the first is broken
is the one nobody tests. The step's `settings:<step>:error` line says the
system agent was not running, and the next save asks again.

### An Android frame has none

Its app owns the network, the updates and the display
(`docs/android-frame.md`), `frameos driver-setup` refuses to run there, and
there is no fstab. `startSystemAgent` is not called, the role is refused, and
a settings save applies no system step there. A changed driver config still
restarts the runtime.

## What fails, and how

| What happens | What the engine does | What is lost |
| --- | --- | --- |
| The agent exits or is killed | the link sees the channel close, reaps it, logs `systemAgent:exit`, starts another after 1 s (then 2, 4, ... 30 s; back to 1 s once an agent stayed up a minute) | requests the agent had been sent are answered `the system agent stopped before it answered`; requests not yet sent wait for the next agent, until their own deadline |
| The agent hangs (no frame for 90 s; it is pinged after 30 s of silence) | `SIGKILL`, then as above | as above |
| A step hangs in its lane | nothing: the reader still answers pings | the steps behind it wait; each is answered `did not answer in N s` at its deadline (30 minutes for a settings step) |
| The agent cannot be started (no memory, no file) | `systemAgent:start:error`, tries again with the same backoff | requests wait until their deadline |
| The agent is another build (cannot happen through `/proc/self/exe`) | ends it, tries again | the same |
| The engine exits, crashes or is killed | nothing, it is gone | the agent's read returns, it exits; systemd also ends the unit's processes. A command the agent had started goes on by itself (`mount -a`) or is ended with the unit |
| The channel is full (the agent does not read) | requests stay in the engine past 256 KiB unsent, and the agent is found by its silence | nothing until then |
| A lane's queue is full (64 behind the one that runs) | the request is answered `the system agent's queue is full` | that request |
| A request over 1 MiB | answered `the request did not fit a frame`, never sent | that request |
| A step raises, or asserts | the lane catches it (a Defect too), answers with the message, goes on | that step |

A request is never sent twice. An agent that died may have done half of a
step, and only the caller knows whether asking again is right.

## What moved: the settings steps

What a settings save has to apply to the operating system
(`server/settings_apply.nim`): the time zone into `/etc/localtime`, Samba
mountpoints into `/etc/fstab` and `mount -a`, the display driver's setup. A
save from the frame's admin page and a `set_settings` from the cloud queue
them. Until 2026.12 they ran on a worker thread of the engine, started at the
first save.

Now `queueSettingsJobs` sends one verb a step and returns. The agent runs
them in order on the settings lane (`system_agent/settings_jobs.nim`) and
logs what it did. The engine's reply handler does two things: it logs a step
that never ran, and after a driver setup, done or failed, it sends the
`restart` event, as the worker did.

A zone the cloud hands over is the same work from another caller. A
`set_settings` with a time zone and an enrollment's personalization set the
system's clock from the cloud link's thread, which called `setupTimezone`
(`timedatectl`, or the door) itself. That thread now asks the agent
(`applyTimeZoneToSystem`, `svSystemTimeZone`) and waits, and logs
`cloud:timezone:system` or `cloud:timezone:system:error` as it did. The one
call of `setupTimezone` left in the engine is the setup form's
(`portal.nim`), which moves with the network.

Differences from before, all in what fails:

- A step whose agent died under it is an error line, and is not run again by
  itself. Before, the engine died with it.
- A step that has not been answered 30 minutes after the save is reported as
  lost, and a driver setup's restart happens then. Before, there was no limit.
- On an Android frame the steps are skipped. Before, the time zone step
  logged `settings:timezone:done` without having done anything, and driver
  setup logged an error and restarted.

## What moved: the update's check and start

The upgrade was a process of its own already (`frameos upgrade --yes`). What
threads of the engine did around it: a web worker read how it stands and,
asked to, fetched and parsed GitHub's releases to say which one an update
installs (`GET /api/upgrade/status`), ran the dry run and started the upgrade
(`POST /api/upgrade`); the cloud link's thread checked for one in flight and
started it (`notify_update_available`).

Now those ask the agent (`frameos/upgrade_requests.nim`), which runs
`frameos/upgrade.nim`'s code (`system_agent/upgrade_jobs.nim`) and answers
with the JSON text the route sends as its body. Two lanes: one for the status
file and the start, one for what asks GitHub, so a slow network holds up
neither a status read nor a start. The route's answers are what they were
(200, 202, 400 for nothing to start, 500 for a start that failed).

Differences from before:

- The cloud's check for an upgrade in flight and the start that follows are
  one step, in the lane the admin page's start runs in: nothing starts
  between the two.
- An agent that could not be asked is a 503 from the routes, with the reason
  in the log (`upgrade:error`), and `cloud:upgrade` `error` for a nudge.
- A start that was not answered in 60 s is reported as not answered, and may
  still happen: the status file says.
- An Android frame reads its status in the engine, as it did, and starts
  nothing, as before.

What did not change: where the upgrade runs. The agent starts it the way the
engine did, so on a door frame it is still a child in the service's cgroup
(see "Or the OS's").

## What is left, in order

Each is its own change. Sizes are the lines that move or change, read off
main at `f3035eb00`.

1. **The time zone data updater** (`timezone_updater.nim`, 269 lines). A
   thread that is handed the `FrameOS` object and reads its config every
   minute. The download and the unpack are the agent's; the engine has to be
   told to load the new data. It must keep working on an Android frame,
   which has no agent, so it is a move for Linux and a fix for both.
2. **The link watchdog** (`portal.nim` `linkWatchdogLoop`, `observeLink`,
   `nmReconnect`, the supplicant's repair; about 300 lines of 2,843). A
   thread for the life of the runtime that reads one enum through a raw
   pointer to the `FrameOS` object. It needs a network state the agent owns
   and the engine is told (an event), and it is the first tenant that would
   rather outlive an engine restart.
3. **The boot's network check, the hotspot and the join** (the rest of
   `portal.nim`'s network half, about 1,500 lines, `boot_network.nim`,
   `frame_settings_linux.nim`'s Wi-Fi jobs, 871 lines). Four threads today
   (the boot check behind the scene, the hotspot's timeout, the portal
   form's connect, the frame page's worker) that write
   `frameOS.network.status`, `hotspotStatus` and `hotspotStartedAt` and
   call into the HTTP server and the runner. The form and its HTML stay the
   engine's (step 5.4 is the HTTP server's). The rules the move has to keep:
   `docs/scene-settings.md` "The setup hotspot" and "A boot that does not
   wait for the network", and `docs/lan-access.md`.

   This is where "it dies with its engine" has to be answered. An agent that
   starts reads what the system has (a hotspot connection up, the supplicant
   in AP mode) and takes it over with a fresh timeout, so an engine restart
   never leaves a hotspot up with nobody to take it down. Main does not do
   that today: see "Found on the way".
4. **The frame page's other system calls** (hostname, clock sync, CPU
   governor, reboot: door verbs called from `portal.nim` and
   `cpu_mode_linux.nim`). Small, one verb each.

Not on the list: the privileged worker (root's, and already a process), the
runner's poll of the upgrade log (it reads a file), Bluetooth pairing (a
device, not the system: its own question).

## "Or the OS's"

Decision 7 allows a tenant to be the operating system's instead. Read off the
code:

- **The upgrade already is**, on a root frame: `systemd-run
  --unit=frameos-upgrade --collect`. It outlives the engine, logs to its own
  file and needs no supervisor of ours. A door frame cannot start a unit, so
  its upgrade is a child in the engine's cgroup, and an engine restart during
  the download ends it (the install itself is the root worker's unit, and is
  safe). A door verb that starts the transient unit would make the two alike.
- **Mounts already are**: `samba_mounts.nim` writes fstab entries with
  `nofail` and `x-systemd.automount`, so systemd mounts a share when it is
  first read and tries again by itself. What FrameOS does is the
  configuration: install `cifs-utils`, write the credentials file, write the
  fstab block, reload, and one `mount -a -t cifs` so a wrong share shows at
  the save. That is the step the agent runs. Nothing of ours watches a mount.
- **The time zone is**, where there is systemd: `setupTimezone` calls
  `timedatectl set-timezone`, itself or through the door.
- **The link watchdog is not**: NetworkManager reconnects a link that drops,
  but not one that is up and passes no traffic, which is what the watchdog
  was written for.
- **The hotspot's timeout could be** a `systemd-run --on-active=` timer that
  takes the connection down, which would outlive both processes. Only on a
  root frame, or through a door verb.

## Measured

x86-64, `make build` (`-d:useMalloc`, stack traces on), 12 cores shared with
other builds, 2026-12-30. A proxy for a Pi: the shape holds, the numbers do
not.

| | Before | After |
| --- | --- | --- |
| Runtime binary | 55,247,496 B | 55,350,856 B (+103,360) |
| text / data / bss | 48,554,771 / 241,648 / 490,368 | 48,639,844 / 242,104 / 491,392 |
| Engine threads, idle, 15 s after start | 26 | 27 |
| Engine threads after a settings save | 27 | 27 |
| Agent threads | | 13, and 14 after its first step |
| Engine anonymous memory, three runs | 12.1, 17.7, 17.7 MB | 12.2, 18.0, 12.3 MB |
| Agent anonymous memory | | 1.63 MB |
| Agent page tables | | 0.21 MB |
| Agent RSS as `top` shows it | | 29.3 MB |
| Agent PSS | | 13.5 MB |
| Engine PSS + agent PSS | 44.1 to 49.0 MB | 45.1 to 51.0 MB |
| Agent start to hello | | 3 to 5 ms |
| A ping's round trip, 2000 calls a run, 12 runs | | median 17 to 56 µs, p99 33 µs to 1.4 ms |
| The same with both processes on one core, 6 runs | | median 18 to 39 µs, p99 31 µs to 4.8 ms |

With the update's check and start moved as well (the admin route asked over
HTTP, GitHub answering for real):

| | Before | After |
| --- | --- | --- |
| Runtime binary | 55,247,496 B | 55,356,944 B (+109,448; +6,088 for this tenant) |
| Engine anonymous memory, idle | 12,168 kB | 12,328 kB |
| The same after three update checks | 15,208 kB (+3,040) | 12,348 kB (+20) |
| Agent anonymous memory, idle | | 1,636 kB |
| The same after three update checks | | 4,360 kB (+2,724) |
| `GET /api/upgrade/status`, 40 calls, median | 5.5 ms | 5.6 ms |
| `GET /api/upgrade/status?check=1` | 0.36 to 1.1 s | 0.38 to 0.44 s |

Read with care:

- Twelve of each process's threads are Nim's `threadpool` workers, made at
  module init, one a core. A Pi 4 has four of them and a Pi Zero W one, so
  the engine there is 18 and 15 threads by this count, and the agent 5 and 2.
- The agent's 29 MB of RSS is the binary's own pages, which the engine maps
  too. What the agent adds to the frame's memory is its anonymous memory and
  its page tables: about 1.9 MB. The engine's own figure moves by 5.5 MB
  between runs of one build (a render's buffers), so the sums of PSS show the
  agent only roughly.
- The engine's thread count does not fall with this tenant: the link thread
  takes the place of the settings worker, which was only started at the first
  save. The link is the last thread a tenant adds. The network tenants take
  four away.
- An update check costs a process about 3 MB that it keeps (the TLS client,
  GitHub's answer parsed). It was the engine's and is now the agent's. The
  frame as a whole holds as much as before: what is gained is that the
  engine's heap is not grown and cut up by it. An agent that left when it had
  nothing to do would give it back, and cannot once the link watchdog lives
  there.

## What a frame has to show

Nothing here ran on a Pi. By image:

- **Raspberry Pi OS** (root, apt, a writable `/etc`): after a boot,
  `systemAgent:start` in the log and `frameos-system` in `ps`, as root. A
  time zone saved on the admin page reaches `timedatectl`; a Samba mountpoint
  saved there mounts; a changed device runs driver setup and the runtime
  restarts. `systemctl restart frameos` leaves no `frameos-system` behind.
  `kill -9` of the agent brings another within two seconds, and the next save
  is applied. RSS and PSS of both on a Pi Zero W (428 MB, one core) and the
  time from the service's start to `systemAgent:start`. The admin page's
  update card shows the release that is next, and its button and a cloud's
  "Update" both end in a `frameos-upgrade` unit that outlives the restart.
- **Buildroot with the door** (`frameos` user, `NoNewPrivileges`,
  `ProtectSystem=strict`): the agent starts as `frameos` (the exec of
  `/proc/self/exe` and the socket pair under the unit's restrictions are the
  two things only this image tests). A time zone save goes through
  `set-timezone`, a device change through `apply-driver-setup`, both asked
  by the agent. The exit status file is still written when the engine stops.
  An update started from the admin page or the cloud runs as a detached
  child the agent started, asks `install-release`, and the service comes back
  on the new release: the whole path, once.
- **Buildroot as root** (`raspberry-pi-32`, a personalized image): as
  Raspberry Pi OS, without apt and mounts.
- **An Android frame**: no second process, a settings save still answers,
  a changed device config restarts the runtime.

## Found on the way

- **A hotspot the engine did not start is not taken down by it.** When the
  engine restarts while the setup hotspot is up (the connection is
  NetworkManager's, and stays), the boot's `startAp` sees it active, logs
  `portal:startAp:alreadyRunning` and returns before `finishStartedHotspot`.
  That call is what marks the hotspot enabled, starts its listener and starts
  its timeout. So the boot logs `portal:startAp:startupFailed`, shows the
  frame's own scene, and the hotspot stays up with no setup page behind it
  and nothing to take it down. Read off `portal.nim`, not reproduced on a Pi.
  It is the case the hotspot's move has to get right.
- **The time zone updater's thread holds the `FrameOS` object** and reads
  its live config every minute, against "Refs do not cross threads" in
  AGENTS.md. The updater's move ends it.
- **Nim's own allocator does not survive a thread that ended.** Built
  without `-d:useMalloc`, the link's test crashed in `listRemove` when its
  second link thread freed the log channel's buffer, which the first had
  grown. The runtime is built with malloc and ends none of its long-lived
  threads, so no frame has this. A test that stops a thread and starts
  another is built with `-d:useMalloc` (a `.nims` beside it).

- **A test of main sets the machine's time zone.** `handleSetSettings`
  called `setupTimezone` with no hook a test could set, so
  `cloud/tests/test_cloud_contract.nim`, which replays a `set_settings` with a
  zone, ran `sudo -n timedatectl set-timezone` for real wherever sudo asks
  for no password. It did, on the box this was written on. With the call
  moved to the agent, that test's engine has no agent and reaches no command.
  The setup steps' other callers still go through `runSetupCommand`, whose
  runner a test has to set.

## Adding a verb

1. A value in `SystemVerb` (`protocol.nim`), with its fields and its answer
   written beside it, and its lane in `laneOf`. A new kind of work that must
   not wait behind the settings steps is a new lane.
2. A case in `answer` (`agent.nim`) that calls the work. The work reads
   frame.json itself. It logs with `log()` as it would in the engine.
3. The call in the engine: `sendSystemAgent` from a handler that must not
   wait, `askSystemAgent` from a thread that may (never the runner's, never
   the link's).
4. A test in `system_agent/tests/` that runs it in two processes: the test
   binary is its own agent (`setSystemAgentCommandForTest`).

Fields are byte strings. A secret that frame.json holds is not a field. What
the agent sets up must be something the next agent can find and take over:
the one that set it up may be gone.
