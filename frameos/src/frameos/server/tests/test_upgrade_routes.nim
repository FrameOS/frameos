## The frame's update routes, answered by the system agent
## (docs/system-agent.md "What moved: the update's check and start").
##
## Two processes, as on a frame: this binary is the engine with its web
## server, and it starts itself again as its own agent, where
## frameos/upgrade.nim runs against a release directory of the test's, a
## GitHub that is a table, and an upgrade that is a script.
import std/[json, locks, os, posix, strutils, unittest]

import ../../channels
import ../../device_setup
import ../../privileged
import ../../types
import ../../upgrade
import ../../upgrade_requests
import ../../system_agent/agent
import ../../system_agent/link
import ../../system_agent/protocol
import ../../system_agent/tests/agent_harness
import ../api

const
  Target = "debian-bookworm-arm64"
  Offered = "9027.1.1" ## newer than any build of this test

# ------------------------------------------------------------ the agent's side

proc fakeRelease(version: string): JsonNode =
  let download = GitHubReleaseDownloadPrefix & "v" & version & "/"
  %*{
    "tag_name": "v" & version,
    "draft": false,
    "prerelease": false,
    "html_url": "https://github.com/FrameOS/frameos/releases/tag/v" & version,
    "assets": [{
      "name": "frameos-" & version & "-" & Target & ".tar.gz",
      "browser_download_url": download & "frameos-" & version & "-" & Target & ".tar.gz",
    }],
  }

proc github(url: string, maxBytes: int): string =
  ## What GitHub says of releases, by the case's flags. Only the agent has
  ## this: an ask that ran in the engine would go to the network.
  let release = flag("release")
  log(%*{"event": "test:github", "agentPid": getCurrentProcessId()})
  if release == "hangs":
    sleep(120_000)
  if release.len > 0 and url == GitHubLatestReleaseApi:
    return $fakeRelease(release)
  raise newException(IOError, "no route to host")

if paramCount() >= 1 and paramStr(1) == SystemAgentCommand:
  setReleaseMetadataFetcherForTest(github)
  # The privileged door, open: an upgrade is then a detached child of the
  # runtime's own user, and nothing here asks sudo or systemd for anything.
  setPrivilegedRequestHookForTest(proc(request: PrivilegedRequest): PrivilegedResult {.gcsafe.} =
    privilegedOk())
  # The upgrade this agent starts is the test's own script
  # (`releases/one/frameos`), and what is tested is the real start of it: a
  # test binary runs no setup command unless it says so.
  runSetupCommandsForRealInTest(true)
  quit(runSystemAgentCommand(commandLineParams()[1 .. ^1]))

# ----------------------------------------------------------- the engine's side

import ./helpers/http_harness

let installDir = getTempDir() / ("frameos-upgrade-routes-test-" & $getCurrentProcessId())
let startedPath = installDir / "started"

proc install() =
  ## A release in place, as an installed frame has it. Its `frameos` is a
  ## script that writes down how it was started.
  removeDir(installDir)
  createDir(installDir / "releases" / "one")
  createDir(installDir / "state")
  writeFile(installDir / "releases" / "one" / "frame.json", $(%*{"mode": "rpios"}))
  let binary = installDir / "releases" / "one" / "frameos"
  writeFile(binary, "#!/bin/sh\necho \"$@\" >> " & quoteShell(startedPath) & "\n")
  setFilePermissions(binary, {fpUserExec, fpUserRead, fpUserWrite})
  createSymlink(installDir / "releases" / "one", installDir / "current")

proc started(): seq[string] =
  if fileExists(startedPath):
    result = readFile(startedPath).strip().splitLines()

# Before the first agent is started, and never changed: it inherits them.
putEnv("FRAMEOS_DIR", installDir)
putEnv("FRAMEOS_TARGET", Target)
useFlags()
setFlags()

var server = startRouterServer(19480)

proc signedIn(): string =
  ## An admin's cookie. Once for the whole file: sign-ins are rate limited.
  var config = defaultFrameConfig()
  config.frameAdminAuth = %*{"enabled": true, "user": "admin", "pass": "secret"}
  configureServerState(config)
  let login = httpRequest(server.port, "POST", "/api/admin/login",
    headers = [("Content-Type", "application/json")],
    body = $(%*{"username": "admin", "password": "secret"}))
  doAssert login.status == 200
  login.header("set-cookie").split(";", 1)[0]

let adminCookie = signedIn()

proc get(path: string): TestResponse =
  httpRequest(server.port, "GET", path, headers = [("Cookie", adminCookie)])

proc post(path: string, body: JsonNode): TestResponse =
  httpRequest(server.port, "POST", path,
    headers = [("Cookie", adminCookie), ("Content-Type", "application/json")], body = $body)

var
  slowLock: Lock
  slowAnswer: TestResponse
  slowDone = false
  slowThread: Thread[string]
initLock(slowLock)

proc slowGet(path: string) {.thread.} =
  {.cast(gcsafe).}:
    let response = get(path)
    withLock slowLock:
      slowAnswer = response
      slowDone = true

suite "the update's routes are answered by the system agent":
  setup:
    install()
    setFlags()
    newCase()
    setSystemAgentCommandForTest(getAppFilename(), @[SystemAgentCommand])
    setSystemAgentTimingForTest(SystemAgentTiming(pingIdleMs: 30_000, silenceLimitMs: 90_000,
      backoffFirstMs: 50, backoffMaxMs: 200, settledMs: 60_000))
    startSystemAgent()

  teardown:
    stopSystemAgent()
    removeDir(installDir)

  test "the routes want an admin":
    check httpRequest(server.port, "GET", "/api/upgrade/status").status == 401
    check httpRequest(server.port, "POST", "/api/upgrade", body = "{}").status == 401
    check started().len == 0

  test "how the update stands is the status file with this host's target":
    writeUpgradeStatus(%*{"status": "success", "message": "FrameOS upgraded."})
    let response = get("/api/upgrade/status")
    check response.status == 200
    check response.header("content-type") == "application/json"
    let status = parseJson(response.body)
    check status["status"].getStr() == "success"
    check status["message"].getStr() == "FrameOS upgraded."
    check status["target"].getStr() == Target
    check status["current_version"].getStr() == installedFrameOSVersion()
    check status["update_available"].getBool() == false
    check status.hasKey("host")
    # Nobody was asked which release is the latest.
    check not sawLog("test:github")

  test "which release comes next is asked of GitHub by the agent":
    setFlags({"release": Offered})
    let response = get("/api/upgrade/status?check=1")
    check response.status == 200
    let status = parseJson(response.body)
    check status["latest_version"].getStr() == Offered
    check status["update_available"].getBool()
    check status["latest_release"]["asset_url"].getStr().endsWith(
      "frameos-" & Offered & "-" & Target & ".tar.gz")
    check not status.hasKey("latest_error")
    # In the agent's process: this one made no request.
    let asker = logField("test:github", "agentPid").getInt()
    check asker == systemAgentStatus().pid and asker != getCurrentProcessId()

  test "a GitHub that cannot be reached is a status that says so":
    let response = get("/api/upgrade/status?check=1")
    check response.status == 200
    let status = parseJson(response.body)
    check status["latest_error"].getStr() == "no route to host"
    check status["update_available"].getBool() == false
    check status["status"].getStr() == "idle"

  test "a dry run writes down what an update would install and starts nothing":
    setFlags({"release": Offered})
    let response = post("/api/upgrade", %*{"dry_run": true})
    check response.status == 200
    let status = parseJson(response.body)
    # "failed" on a host without systemctl or tar, which the upgrade asks
    # for before anything else: either way it is the upgrade's own answer.
    check status["status"].getStr() in ["dry_run", "failed"]
    if status["status"].getStr() == "dry_run":
      check status["latest_version"].getStr() == Offered
      check Offered in status["message"].getStr()
    check readUpgradeStatus()["status"].getStr() == status["status"].getStr()
    check readUpgradeStatus()["message"].getStr() == status["message"].getStr()
    check started().len == 0

  test "an upgrade is started as a process of its own, and the answer does not wait for it":
    let response = post("/api/upgrade", %*{})
    check response.status == 202
    let status = parseJson(response.body)
    check status["status"].getStr() == "starting"
    check status["log_path"].getStr() == installDir / "logs" / "upgrade.log"
    check eventually(proc(): bool = started() == @["upgrade --yes"])
    # The admin's button starts one whatever the status says, as it did.
    check post("/api/upgrade", %*{}).status == 202
    check eventually(proc(): bool = started().len == 2)

  test "a body that is not JSON is refused before anything is asked":
    let response = httpRequest(server.port, "POST", "/api/upgrade",
      headers = [("Cookie", adminCookie)], body = "{nope")
    check response.status == 400
    check started().len == 0

  test "with no release in place there is nothing to start":
    removeFile(installDir / "releases" / "one" / "frameos")
    let response = post("/api/upgrade", %*{})
    check response.status == 400
    check "FrameOS binary not found" in parseJson(response.body)["detail"].getStr()

  test "a cloud's nudge starts one upgrade, however often it is delivered":
    let first = scheduleUpgrade(unlessInFlight = true)
    check first.kind == uaStatus
    check parseJson(first.text)["status"].getStr() == "starting"
    check eventually(proc(): bool = started().len == 1)
    # The status file says one is queued: the second is told so, by the
    # same step that would have started it.
    let second = scheduleUpgrade(unlessInFlight = true)
    check second.kind == uaInFlight
    check started().len == 1
    # One that ended is no longer in the way.
    writeUpgradeStatus(%*{"status": "success"})
    check scheduleUpgrade(unlessInFlight = true).kind == uaStatus
    check eventually(proc(): bool = started().len == 2)

  test "an agent that went while it asked GitHub is a 503, and the next ask is answered":
    setFlags({"release": "hangs"})
    slowDone = false
    createThread(slowThread, slowGet, "/api/upgrade/status?check=1")
    # The ask is under way in the agent.
    check eventually(proc(): bool = sawLog("test:github"))
    let pid = systemAgentStatus().pid
    setFlags({"release": Offered})
    check posix.kill(Pid(pid), SIGKILL) == 0
    joinThread(slowThread)
    check slowDone
    check slowAnswer.status == 503
    check "system agent" in parseJson(slowAnswer.body)["detail"].getStr()
    # The reason is in the log, not in the answer.
    check "stopped before it answered" in logField("upgrade:error", "error").getStr()
    let again = get("/api/upgrade/status?check=1")
    check again.status == 200
    check parseJson(again.body)["latest_version"].getStr() == Offered
    check systemAgentStatus().pid != pid

  test "with no agent the routes say so":
    stopSystemAgent()
    let response = get("/api/upgrade/status")
    check response.status == 503
    check post("/api/upgrade", %*{}).status == 503
    check started().len == 0
    check scheduleUpgrade(unlessInFlight = true).kind == uaUnasked

dropFlags()
stopServer(server)
