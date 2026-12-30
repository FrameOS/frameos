import std/[base64, json, os, strutils, tables, times, unittest]

import ../device_setup
import ../ota_pubkey
import ../privileged
import ../upgrade

# The .minisig the release workflow published beside
# frameos-2026.9.19-debian-bookworm-arm64.tar.gz: signed by the production key
# (ota_pubkey.nim), so the trusted-comment checks run against real crypto
# without the tests ever holding a secret key.
const
  RealReleaseAssetName = "frameos-2026.9.19-debian-bookworm-arm64.tar.gz"
  RealReleaseMinisig = """untrusted comment: signature from FrameOS firmware key
RUQnxMf13zADcFFcQyFKSGSP8dlnMFEnZtwiPYna8r7uZj3THgXiAyf55UahO6vTTswZUqCwN9/E/UsA5X9OcUiuBsjcK/nDeww=
trusted comment: frameos frameos-2026.9.19-debian-bookworm-arm64.tar.gz
uzpKdt8H7PSIz+P45GNmLUyI6GI3VVaytR4nGc7yjYeQMSns8swLi35Bf6rObL2ckov4/B+11BuzuTcHU+TsDg==
"""

suite "FrameOS upgrade helpers":
  test "distro release normalization maps buildroot to debian bookworm":
    check normalizeDistroRelease({
      "ID": "buildroot",
      "VERSION_ID": "2025.02.13",
    }.toTable) == (distro: "debian", release: "bookworm")

    check normalizeDistroRelease({
      "ID": "raspbian",
      "VERSION_CODENAME": "bookworm",
    }.toTable) == (distro: "debian", release: "bookworm")

    check normalizeDistroRelease({
      "ID": "debian",
      "VERSION_CODENAME": "trixie",
    }.toTable) == (distro: "debian", release: "trixie")

    check normalizeDistroRelease({
      "ID": "ubuntu",
      "VERSION_CODENAME": "noble",
    }.toTable) == (distro: "ubuntu", release: "24.04")

  test "the host identity names a Buildroot image as FrameOS, not Debian":
    let buildroot = hostOsPayload({
      "ID": "buildroot",
      "NAME": "Buildroot",
      "PRETTY_NAME": "Buildroot 2025.02.13",
      "VERSION_ID": "2025.02.13",
    }.toTable, "arm64")
    check buildroot{"id"}.getStr() == "buildroot"
    check buildroot{"name"}.getStr() == "FrameOS system image (Buildroot)"
    check buildroot{"version"}.getStr() == "2025.02.13"
    check buildroot{"arch"}.getStr() == "arm64"

    let raspios = hostOsPayload({
      "ID": "debian",
      "PRETTY_NAME": "Debian GNU/Linux 12 (bookworm)",
      "VERSION_ID": "12",
    }.toTable, "armhf")
    check raspios{"name"}.getStr() == "Debian GNU/Linux 12 (bookworm)"
    check raspios{"arch"}.getStr() == "armhf"

    let unknown = hostOsPayload(initTable[string, string](), "")
    check unknown{"id"}.getStr() == ""
    check unknown{"name"}.getStr() == ""

  test "uname arch mapping keeps armv6 separate from armhf":
    check archForUname("aarch64") == "arm64"
    check archForUname("armv7l") == "armhf"
    # Pi Zero W / Pi 1: armhf release artifacts are ARMv7 and SIGILL on the
    # ARM1176, so armv6l must map to its own target.
    check archForUname("armv6l") == "armv6"
    check archForUname("x86_64") == "amd64"
    expect ValueError:
      discard archForUname("riscv64")

  test "release payload selects stable target asset":
    let release = releaseInfoFromPayload(
      %*{
        "tag_name": "v2026.6.27",
        "draft": false,
        "prerelease": false,
        "html_url": "https://github.com/FrameOS/frameos/releases/tag/v2026.6.27",
        "assets": [
          {
            "name": "frameos-2026.6.27-debian-bookworm-arm64.tar.gz",
            "browser_download_url": "https://github.com/FrameOS/frameos/releases/download/v2026.6.27/frameos-2026.6.27-debian-bookworm-arm64.tar.gz",
          },
          {
            "name": "frameos-2026.6.27-debian-bookworm-amd64.tar.gz",
            "browser_download_url": "https://github.com/FrameOS/frameos/releases/download/v2026.6.27/frameos-2026.6.27-debian-bookworm-amd64.tar.gz",
          },
        ],
      },
      "debian-bookworm-amd64",
    )

    check release.version == "2026.6.27"
    check release.tagName == "v2026.6.27"
    check release.assetName == "frameos-2026.6.27-debian-bookworm-amd64.tar.gz"
    check release.assetUrl.endsWith("/frameos-2026.6.27-debian-bookworm-amd64.tar.gz")

  test "release payload rejects prereleases and non github assets":
    expect ValueError:
      discard releaseInfoFromPayload(
        %*{
          "tag_name": "v2026.6.27",
          "prerelease": true,
          "assets": [],
        },
        "debian-bookworm-amd64",
      )

    expect ValueError:
      discard releaseInfoFromPayload(
        %*{
          "tag_name": "v2026.6.27",
          "assets": [
            {
              "name": "frameos-2026.6.27-debian-bookworm-amd64.tar.gz",
              "browser_download_url": "https://example.com/frameos.tar.gz",
            }
          ],
        },
        "debian-bookworm-amd64",
      )

  test "version comparison handles calver and build metadata":
    check compareFrameOSVersions("2026.6.27+abc", "2026.6.28") < 0
    check compareFrameOSVersions("2026.7.0", "2026.6.99") > 0
    check compareFrameOSVersions("v2026.6.27", "2026.6.27+def") == 0

  test "the privileged installer accepts only a strictly newer release":
    check releaseInstallVersionProblem("2026.8.43", "2026.8.44") == ""
    check "not newer" in releaseInstallVersionProblem("2026.8.44", "2026.8.44")
    check "not newer" in releaseInstallVersionProblem("2026.9.0", "2026.8.44")
    check releaseInstallVersionProblem("unknown", "2026.8.44") == ""
    check releaseInstallVersionProblem("2026.8.43", "2026..44").len > 0

  test "the root worker requires a buildroot host and matching config mode":
    let dir = getTempDir() / "frameos-upgrade-os-release-test"
    createDir(dir)
    defer: removeDir(dir)
    let osRelease = dir / "os-release"
    writeFile(osRelease, "NAME=Buildroot\nID=buildroot\n")
    check isBuildrootHost(osRelease)
    check privilegedBuildrootContextProblem("buildroot", osRelease) == ""
    check "config mode" in privilegedBuildrootContextProblem("rpios", osRelease)
    writeFile(osRelease, "NAME=Debian\nID=debian\n")
    check not isBuildrootHost(osRelease)
    check "only available" in privilegedBuildrootContextProblem("buildroot", osRelease)

  test "the extracted archive root is bound to version and target":
    let dir = getTempDir() / "frameos-upgrade-archive-root-test"
    createDir(dir)
    defer: removeDir(dir)
    let release = FrameOSReleaseInfo(version: "2026.8.44", target: "debian-bookworm-arm64")
    let expected = dir / expectedReleaseArchiveRootName(release)
    createDir(expected)
    check extractedReleaseRoot(dir, release) == expected
    writeFile(dir / "unexpected", "x")
    expect ValueError:
      discard extractedReleaseRoot(dir, release)
    removeFile(dir / "unexpected")
    removeDir(expected)
    createDir(dir / "frameos-2026.8.43-debian-bookworm-arm64")
    expect ValueError:
      discard extractedReleaseRoot(dir, release)

  test "latest release status update clears missing or stale errors":
    let release = FrameOSReleaseInfo(
      version: "2026.6.27",
      tagName: "v2026.6.27",
      target: "debian-bookworm-arm64",
      assetName: "frameos-2026.6.27-debian-bookworm-arm64.tar.gz",
      assetUrl: "https://github.com/FrameOS/frameos/releases/download/v2026.6.27/frameos-2026.6.27-debian-bookworm-arm64.tar.gz",
      htmlUrl: "https://github.com/FrameOS/frameos/releases/tag/v2026.6.27",
    )

    var cleanStatus = %*{"status": "idle"}
    applyLatestReleaseToStatus(cleanStatus, release, "2026.6.25")
    check not cleanStatus.hasKey("latest_error")
    check cleanStatus{"latest_version"}.getStr() == "2026.6.27"
    check cleanStatus{"update_available"}.getBool() == true

    var staleErrorStatus = %*{"status": "dry_run", "latest_error": "key not in object"}
    applyLatestReleaseToStatus(staleErrorStatus, release, "2026.6.27")
    check not staleErrorStatus.hasKey("latest_error")
    check staleErrorStatus{"update_available"}.getBool() == false

  test "in-flight detection trusts only fresh starting/running statuses":
    let tempDir = getTempDir() / "frameos-upgrade-inflight-test"
    if dirExists(tempDir):
      removeDir(tempDir)

    let hadFrameosDir = existsEnv("FRAMEOS_DIR")
    let oldFrameosDir = if hadFrameosDir: getEnv("FRAMEOS_DIR") else: ""
    try:
      putEnv("FRAMEOS_DIR", tempDir)

      # No status file at all
      check not frameOSUpgradeInFlight()

      # Fresh "running" blocks a second trigger
      writeUpgradeStatus(%*{"status": "running"})
      check frameOSUpgradeInFlight()

      # Terminal statuses do not
      writeUpgradeStatus(%*{"status": "failed"})
      check not frameOSUpgradeInFlight()
      writeUpgradeStatus(%*{"status": "success"})
      check not frameOSUpgradeInFlight()

      # A "running" entry stamped in the distant past is a crashed upgrade,
      # not one in flight — it must not wedge future triggers.
      writeFile(frameosUpgradeStatusPath(), $(%*{
        "status": "running", "updated_at": "2020-01-01T00:00:00Z"}))
      check not frameOSUpgradeInFlight()

      # As is one whose timestamp cannot be believed at all.
      writeFile(frameosUpgradeStatusPath(), $(%*{
        "status": "starting", "updated_at": "not-a-timestamp"}))
      check not frameOSUpgradeInFlight()
    finally:
      if hadFrameosDir:
        putEnv("FRAMEOS_DIR", oldFrameosDir)
      else:
        delEnv("FRAMEOS_DIR")
      if dirExists(tempDir):
        removeDir(tempDir)

  test "upgrade copies shared admin session salt for legacy release compatibility":
    let tempDir = getTempDir() / "frameos-upgrade-salt-test"
    if dirExists(tempDir):
      removeDir(tempDir)

    let hadFrameosDir = existsEnv("FRAMEOS_DIR")
    let oldFrameosDir = if hadFrameosDir: getEnv("FRAMEOS_DIR") else: ""
    try:
      putEnv("FRAMEOS_DIR", tempDir)
      createDir(tempDir / "current")
      createDir(tempDir / "state")
      createDir(tempDir / "releases" / "release_new")
      writeFile(tempDir / "state" / "admin_session_salt", "shared-salt\n")
      writeFile(tempDir / "current" / "frame.json.admin_session_salt", "legacy-salt\n")

      copyAdminSessionSaltForUpgrade(tempDir / "releases" / "release_new")

      check readFile(tempDir / "releases" / "release_new" / "frame.json.admin_session_salt") == "shared-salt\n"

      removeFile(tempDir / "state" / "admin_session_salt")
      createDir(tempDir / "releases" / "release_legacy")
      copyAdminSessionSaltForUpgrade(tempDir / "releases" / "release_legacy")

      check readFile(tempDir / "releases" / "release_legacy" / "frame.json.admin_session_salt") == "legacy-salt\n"
    finally:
      if hadFrameosDir:
        putEnv("FRAMEOS_DIR", oldFrameosDir)
      else:
        delEnv("FRAMEOS_DIR")
      if dirExists(tempDir):
        removeDir(tempDir)

  test "release signatures must come from the key this build trusts":
    # A well-formed blob signed by another key id is refused before any
    # cryptography runs — the key id check is the cheap half of the trust
    # decision, and a rotated key must not be silently accepted.
    let foreignBlob = "ED" & "\xaa\xbb\xcc\xdd\xee\xff\x00\x11" & repeat("\x42", 64)
    expect ValueError:
      discard parseMinisigSignature("untrusted comment: x\n" & encode(foreignBlob) & "\n")

    # Truncated, mistyped and empty signature files all raise rather than
    # returning something the verifier might treat as valid.
    expect ValueError:
      discard parseMinisigSignature("untrusted comment: x\n" & encode("ED" & repeat("\x00", 8)) & "\n")
    expect ValueError:
      discard parseMinisigSignature("untrusted comment: only a comment\n")
    expect ValueError:
      discard parseMinisigSignature("untrusted comment: x\nnot base64!!\n")

  test "signature URL sits beside the asset":
    check releaseSignatureUrl("https://example.com/frameos-1.2.3-debian-bookworm-arm64.tar.gz") ==
      "https://example.com/frameos-1.2.3-debian-bookworm-arm64.tar.gz.minisig"

  test "a tampered archive fails verification":
    let dir = getTempDir() / "frameos-upgrade-sig-test"
    createDir(dir)
    defer: removeDir(dir)
    let archive = dir / "frameos.tar.gz"
    writeFile(archive, "not really a release")
    # The real signature of a real release, so the comment half passes and
    # what is refused is the bytes: verification must fail on the file
    # signature, not wave it through.
    expect ValueError:
      verifyReleaseArchiveSignature(archive, RealReleaseMinisig, RealReleaseAssetName)

  test "a signature is only good for the version and target it names":
    # docs/security-todo.md, "OTA signature binds archive bytes only": the
    # version and target come from GitHub metadata, so without this anyone
    # with release-upload rights could attach an old (or other-arch) signed
    # archive under a new tag. RealReleaseMinisig is what the release
    # workflow published for v2026.9.19 and verifies against the key in
    # ota_pubkey.nim — the global signature is checked for real here.
    let signature = parseMinisig(RealReleaseMinisig)
    check signature.trustedComment == "frameos " & RealReleaseAssetName
    verifyReleaseSignatureBinding(signature, RealReleaseAssetName)

    # The same signed archive offered as a newer version, another target…
    for otherName in [
      "frameos-2026.9.20-debian-bookworm-arm64.tar.gz",
      "frameos-2026.9.19-debian-bookworm-armhf.tar.gz",
      "frameos-2026.9.19-debian-bookworm-arm64.tar.gz.evil",
      "",
    ]:
      expect ValueError:
        verifyReleaseSignatureBinding(signature, otherName)

    # …or with the comment rewritten to match: the global signature is over
    # signature || comment, so an edited comment is nobody's word.
    let rewritten = RealReleaseMinisig.replace("2026.9.19", "2026.9.20")
    expect ValueError:
      verifyReleaseSignatureBinding(parseMinisig(rewritten),
        "frameos-2026.9.20-debian-bookworm-arm64.tar.gz")

  test "a signature with no signed comment is refused, not treated as legacy":
    let lines = RealReleaseMinisig.splitLines()
    # Bare file signature (what this parser accepted before).
    expect ValueError:
      discard parseMinisig(lines[0] & "\n" & lines[1] & "\n")
    # Comment without its global signature, and a truncated global signature.
    expect ValueError:
      discard parseMinisig(lines[0] & "\n" & lines[1] & "\n" & lines[2] & "\n")
    expect ValueError:
      discard parseMinisig(lines[0] & "\n" & lines[1] & "\n" & lines[2] & "\n" & encode("short") & "\n")
    # Two trusted comments: which one was signed is not a question to answer.
    expect ValueError:
      discard parseMinisig(lines[0] & "\n" & lines[1] & "\n" & lines[2] & "\n" & lines[2] & "\n" & lines[3] & "\n")

suite "upgrade status reporting":
  # A cloud OTA used to log "scheduled" and then nothing at all: the upgrade
  # runs detached, and its status file was read by the local admin page only.
  # The cloud client now watches that file, so the shape of what it logs is
  # part of the contract.
  test "the log line keeps what a person needs and drops the rest":
    let line = upgradeStatusLogLine(%*{
      "status": "running",
      "message": "FrameOS upgrade is running.",
      "current_version": "2026.8.20",
      "latest_version": "2026.8.21",
      "target": "debian-bookworm-arm64",
      "exit_code": 0,
      # Bulk the log has no use for: the whole release object and a path.
      "latest_release": {"version": "2026.8.21", "asset_url": "https://example.com/x.tar.gz"},
      "log_path": "/srv/frameos/logs/upgrade.log",
      "started_at": "2026-08-14T22:07:35Z",
    })
    check line{"event"}.getStr("") == "cloud:upgrade"
    check line{"status"}.getStr("") == "running"
    check line{"message"}.getStr("") == "FrameOS upgrade is running."
    check line{"current_version"}.getStr("") == "2026.8.20"
    check line{"latest_version"}.getStr("") == "2026.8.21"
    check line{"target"}.getStr("") == "debian-bookworm-arm64"
    check line{"exit_code"}.getInt(-1) == 0
    check not line.hasKey("latest_release")
    check not line.hasKey("log_path")
    check not line.hasKey("started_at")

  test "empty and missing fields are omitted rather than logged blank":
    # The provider names no version in notify_update_available, and a status
    # written before a target was detected has an empty target. `"target": ""`
    # in a log line reads as a bug in the frame.
    let line = upgradeStatusLogLine(%*{"status": "failed", "target": "", "message": "boom"})
    check line{"status"}.getStr("") == "failed"
    check line{"message"}.getStr("") == "boom"
    check not line.hasKey("target")
    check not line.hasKey("current_version")

  test "a missing or malformed status file reads as idle, never crashes":
    check upgradeStatusLogLine(nil){"status"}.getStr("") == "idle"
    check upgradeStatusLogLine(newJNull()){"status"}.getStr("") == "idle"
    check upgradeStatusLogLine(%*["not", "an", "object"]){"status"}.getStr("") == "idle"
    check upgradeStatusLogLine(%*{}){"status"}.getStr("") == "idle"

  test "every status the upgrade can end on is recognised as terminal":
    # The watcher stops polling on these; one missing here would leave a
    # finished upgrade being re-checked until the session ends.
    for status in ["success", "reboot_required", "failed", "up_to_date", "idle"]:
      check status in UpgradeTerminalStatuses
    # …and the in-flight ones are not, or the outcome would never be logged.
    for status in ["starting", "running"]:
      check status notin UpgradeTerminalStatuses

  test "an upgrade that needs a boot reboots itself":
    # The frame is on a wall, not on a desk: an upgrade that ends on
    # "reboot required" and then waits for a human leaves the device running
    # the OLD binary with the new release already symlinked in as current.
    check upgradeFinishAction(rebootRequired = false, mayReboot = true) == restartServices
    check upgradeFinishAction(rebootRequired = false, mayReboot = false) == restartServices
    check upgradeFinishAction(rebootRequired = true, mayReboot = true) == rebootDevice
    check upgradeFinishAction(rebootRequired = true, mayReboot = false) == stayPut

  test "--no-reboot is the only way to keep an upgrade from rebooting":
    check not parseFrameOSUpgradeOptions(@["--yes"]).noReboot
    check parseFrameOSUpgradeOptions(@["--yes", "--no-reboot"]).noReboot
    expect ValueError:
      discard parseFrameOSUpgradeOptions(@["--no-restart"])

  test "the watcher follows the status file and gives up on a dead child":
    # Before 2026-09-13 this watch lived in the cloud hub client, so an upgrade
    # started from the frame's own admin page reported nothing at all. It lives
    # in the runtime now and every surface reads the same log.
    let dir = getTempDir() / "frameos-upgrade-watch-test"
    removeDir(dir)
    createDir(dir)
    defer: removeDir(dir)
    putEnv("FRAMEOS_DIR", dir)
    defer: delEnv("FRAMEOS_DIR")

    # Nothing has ever been written: no replay, nothing to say.
    var (watcher, replay) = initUpgradeLogWatcher(1000.0)
    check replay == nil
    check watcher.poll(1000.0) == nil
    # Rate limited: a loop that ticks every millisecond must not stat the file
    # every millisecond.
    createDir(dir / "state")
    writeFile(frameosUpgradeStatusPath(), $(%*{"status": "running", "message": "downloading"}))
    check watcher.poll(1000.0 + UpgradeWatchCheckSeconds / 2) == nil

    let running = watcher.poll(1000.0 + UpgradeWatchCheckSeconds)
    check running != nil
    check running{"status"}.getStr() == "running"
    check running{"message"}.getStr() == "downloading"

    # The file stops moving for the whole stall window: say so once, then stop.
    let now = 1000.0 + UpgradeWatchCheckSeconds + UpgradeWatchStallSeconds
    let stalled = watcher.poll(now)
    check stalled != nil
    check stalled{"status"}.getStr() == "stalled"
    check watcher.poll(now + UpgradeWatchStallSeconds) == nil

  test "a status written just before the restart is replayed on the way back up":
    let dir = getTempDir() / "frameos-upgrade-replay-test"
    removeDir(dir)
    createDir(dir)
    defer: removeDir(dir)
    putEnv("FRAMEOS_DIR", dir)
    defer: delEnv("FRAMEOS_DIR")
    createDir(dir / "state")
    writeFile(frameosUpgradeStatusPath(), $(%*{"status": "success", "latest_version": "2026.9.15"}))

    # A successful upgrade restarts the runtime, so the outcome is written by a
    # process that is gone before anyone could read it.
    let (_, replayed) = initUpgradeLogWatcher(epochTime())
    check replayed != nil
    check replayed{"status"}.getStr() == "success"
    check replayed{"latest_version"}.getStr() == "2026.9.15"

  test "the mtime probe answers 0 for a device that never upgraded":
    let dir = getTempDir() / "frameos-upgrade-mtime-test"
    createDir(dir)
    defer: removeDir(dir)
    putEnv("FRAMEOS_DIR", dir)
    defer: delEnv("FRAMEOS_DIR")
    check upgradeStatusMtime() == 0.0

    writeUpgradeStatus(%*{"status": "starting"})
    check upgradeStatusMtime() > 0.0


suite "staging refuses to unpack onto a full disk":
  test "the shortfall is the archive times the extraction factor":
    check releaseSpaceShortfall(10_000_000, 30_000_000) == 0
    check releaseSpaceShortfall(10_000_000, 20_000_000) == 0
    check releaseSpaceShortfall(10_000_000, 19_999_999) == 1
    check releaseSpaceShortfall(10_000_000, 0) == 20_000_000
    # Unknown free space (statvfs unavailable) is not a reason to refuse.
    check releaseSpaceShortfall(10_000_000, -1) == 0
    check releaseSpaceShortfall(0, 0) == 0
    # 32-bit devices: a 60 MB archive against a 3 GB card must not overflow.
    check releaseSpaceShortfall(60_000_000, 3_000_000_000'i64) == 0

suite "the staged archive root installs, and the directory root removes after":
  # install-release as root: the archive is the unprivileged runtime's, in a
  # directory of its own, and root deletes that directory when it is done.
  setup:
    let root = getTempDir() / ("frameos-staged-archive-" & $getCurrentProcessId())
    removeDir(root)
    createDir(root)
    putEnv("FRAMEOS_DIR", root / "frameos")
    let staging = privilegedStagingDir(root / "frameos")
    createDir(staging / "frameos-upgrade-1")
    let archive = staging / "frameos-upgrade-1" / "frameos.tar.gz"
    writeFile(archive, "archive")
    createDir(root / "outside" / "inner")
    writeFile(root / "outside" / "keep", "kept")

  teardown:
    delEnv("FRAMEOS_DIR")
    removeDir(root)

  test "only a file in a directory of the staging directory is taken":
    check stagedArchiveDir(archive) == staging / "frameos-upgrade-1"
    check stagedArchiveInsideStagingDir(archive)
    check not stagedArchiveInsideStagingDir(staging / "frameos-upgrade-1" / "missing.tar.gz")

    # Deeper is refused: root could not reach the directory to remove from
    # one the runtime cannot replace.
    createDir(staging / "a" / "b")
    writeFile(staging / "a" / "b" / "frameos.tar.gz", "archive")
    check not stagedArchiveInsideStagingDir(staging / "a" / "b" / "frameos.tar.gz")
    writeFile(staging / "loose.tar.gz", "archive")
    check not stagedArchiveInsideStagingDir(staging / "loose.tar.gz")
    writeFile(root / "elsewhere.tar.gz", "archive")
    check not stagedArchiveInsideStagingDir(root / "elsewhere.tar.gz")

    # The path is taken as written: nothing in it is resolved for the check
    # that the kernel would resolve another way.
    # (Written out as text: `/` would tidy these before the check saw them.)
    for shaped in [
      staging & "/frameos-upgrade-1/./frameos.tar.gz",
      staging & "/a/../frameos-upgrade-1/frameos.tar.gz",
      staging & "//frameos-upgrade-1/frameos.tar.gz",
      staging & "/frameos-upgrade-1//frameos.tar.gz",
      staging & "/../staging/frameos-upgrade-1/frameos.tar.gz",
      staging & "/../frameos.tar.gz",
      staging & "/frameos-upgrade-1/",
      staging & "/frameos-upgrade-1/..",
      staging,
      "",
    ]:
      check stagedArchiveDir(shaped) == ""
      check not stagedArchiveInsideStagingDir(shaped)

    # A link at the directory or at the file is refused.
    createSymlink(staging / "frameos-upgrade-1", staging / "linked")
    check not stagedArchiveInsideStagingDir(staging / "linked" / "frameos.tar.gz")
    createSymlink(archive, staging / "frameos-upgrade-1" / "link.tar.gz")
    check not stagedArchiveInsideStagingDir(staging / "frameos-upgrade-1" / "link.tar.gz")

  test "the directory goes, with its links as names":
    createDir(staging / "frameos-upgrade-1" / "sub")
    createSymlink(root / "outside", staging / "frameos-upgrade-1" / "sub" / "out")
    createSymlink(root / "outside", staging / "frameos-upgrade-1" / "out")
    createDir(staging / "frameos-upgrade-2")
    removeStagedArchiveDir(archive)
    check not dirExists(staging / "frameos-upgrade-1")
    check dirExists(staging / "frameos-upgrade-2")
    check readFile(root / "outside" / "keep") == "kept"
    check dirExists(root / "outside" / "inner")
    removeStagedArchiveDir(archive) # gone already: no error

  test "a directory that became a link since the check is not followed":
    # What the runtime can do between root's check and root's delete.
    moveDir(staging / "frameos-upgrade-1", staging / "aside")
    createSymlink(root / "outside", staging / "frameos-upgrade-1")
    expect IOError:
      removeStagedArchiveDir(archive)
    check readFile(root / "outside" / "keep") == "kept"
    check dirExists(root / "outside" / "inner")
    check symlinkExists(staging / "frameos-upgrade-1")

  test "a path of another shape removes nothing":
    createDir(staging / "a" / "b")
    writeFile(staging / "a" / "b" / "frameos.tar.gz", "archive")
    removeStagedArchiveDir(staging / "a" / "b" / "frameos.tar.gz")
    removeStagedArchiveDir(root / "outside" / "keep")
    removeStagedArchiveDir(staging / "frameos-upgrade-1")
    check fileExists(staging / "a" / "b" / "frameos.tar.gz")
    check fileExists(archive)
    check readFile(root / "outside" / "keep") == "kept"

suite "staging verifies the signature before anything runs":
  # The crypto itself is covered above (wrong key, tampered bytes, malformed
  # sigs) and the transport in test_http_client — but neither pins the WIRING:
  # that stageFrameOSRelease checks the downloaded bytes against the compiled-
  # in key BEFORE tar touches them. `tar -xzf` on unverified bytes already
  # lets an attacker choose file contents and paths on the device, so a
  # refactor that reorders those two lines must fail here, not in the field.
  teardown:
    resetReleaseFetchersForTest()
    resetSetupCommandRunnerForTest()
    delEnv("FRAMEOS_DIR")
    delEnv("FRAMEOS_REMOTE_DIR")
    delEnv("FRAMEOS_ASSETS_DIR")

  test "an archive that fails verification never reaches tar":
    let root = getTempDir() / "frameos-stage-sig-test"
    removeDir(root)
    createDir(root)
    defer: removeDir(root)
    putEnv("FRAMEOS_DIR", root / "frameos")
    putEnv("FRAMEOS_REMOTE_DIR", root / "remote")
    putEnv("FRAMEOS_ASSETS_DIR", root / "assets")

    var commands: seq[string] = @[]
    setSetupCommandRunnerForTest(proc(command: string): SetupCommandResult =
      commands.add(command)
      (output: "", exitCode: 0))

    var archiveFetched = false
    setReleaseFetchersForTest(
      proc(release: FrameOSReleaseInfo, destination: string) =
        archiveFetched = true
        writeFile(destination, "definitely not the bytes that were signed"),
      proc(release: FrameOSReleaseInfo): string =
        # Well-formed, from the trusted key id and naming the right asset,
        # so it passes parsing and the failure is actual Ed25519
        # verification — the same shape a hijacked download would present.
        let blob = "ED" & parseHexStr(OtaSigningKeyIdHex) & repeat("\x00", 64)
        "untrusted comment: x\n" & encode(blob) & "\n" &
          "trusted comment: frameos " & release.assetName & "\n" &
          encode(repeat("\x00", 64)) & "\n")

    expect ValueError:
      discard stageFrameOSRelease(FrameOSReleaseInfo(
        version: "9.9.9",
        tagName: "v9.9.9",
        target: "debian-bookworm-arm64",
        assetName: "frameos-9.9.9-debian-bookworm-arm64.tar.gz",
        assetUrl: GitHubReleaseDownloadPrefix &
          "v9.9.9/frameos-9.9.9-debian-bookworm-arm64.tar.gz",
      ))

    check archiveFetched
    # The one command that must not have run: nothing may unpack (or execute
    # anything derived from) bytes the key check refused.
    for command in commands:
      check not command.contains("tar ")

suite "interrupted upgrade status":
  test "a stale running status is marked failed at runtime start, a fresh one is kept":
    let tempDir = getTempDir() / ("frameos-upgrade-interrupted-" & $epochTime().int64)
    createDir(tempDir)
    let hadFrameosDir = existsEnv("FRAMEOS_DIR")
    let oldFrameosDir = if hadFrameosDir: getEnv("FRAMEOS_DIR") else: ""
    try:
      putEnv("FRAMEOS_DIR", tempDir)
      # Nothing on disk: nothing to reconcile.
      check not reconcileInterruptedUpgradeStatus()
      # A terminal status is left alone.
      writeUpgradeStatus(%*{"status": "success", "message": "done"})
      check not reconcileInterruptedUpgradeStatus()
      check readUpgradeStatus(){"status"}.getStr("") == "success"
      # A "running" status stamped just now is believed (a runtime that
      # crashed while a detached upgrade is still downloading).
      writeUpgradeStatus(%*{"status": "running", "message": "FrameOS upgrade is running.",
        "latest_version": "2026.9.4"})
      check not reconcileInterruptedUpgradeStatus()
      check readUpgradeStatus(){"status"}.getStr("") == "running"
      # The same status stamped hours ago is an upgrade that died: failed,
      # release details kept, a stale-safe message.
      var stale = readUpgradeStatus()
      stale["updated_at"] = %"2026-09-04T07:49:12Z"
      writeFile(frameosUpgradeStatusPath(), $stale)
      check reconcileInterruptedUpgradeStatus()
      let after = readUpgradeStatus()
      check after{"status"}.getStr("") == "failed"
      check after{"interrupted"}.getBool(false)
      check after{"latest_version"}.getStr("") == "2026.9.4"
      check after{"message"}.getStr("").contains("interrupted")
      check after{"message"}.getStr("").contains("2026-09-04T07:49:12Z")
      # And it is terminal now: a second pass changes nothing.
      check not reconcileInterruptedUpgradeStatus()
      # A "running" status with no timestamp at all is stale by definition.
      writeFile(frameosUpgradeStatusPath(), """{"status": "starting"}""")
      check reconcileInterruptedUpgradeStatus()
      check readUpgradeStatus(){"status"}.getStr("") == "failed"
    finally:
      if hadFrameosDir:
        putEnv("FRAMEOS_DIR", oldFrameosDir)
      else:
        delEnv("FRAMEOS_DIR")
      removeDir(tempDir)

suite "scheduling an upgrade does not wait for it":
  test "the door path returns while the detached child is still running":
    # 2026-09-05: the `nohup … &` child inherited the captured runner's
    # stdout pipe, so scheduleFrameOSUpgrade only returned when the child
    # exited — on a door frame that is the restart at the end of the upgrade,
    # and the cloud session thread spent the whole upgrade in here, acking
    # nothing and answering no heartbeat.
    let tempDir = getTempDir() / "frameos-upgrade-detach-test"
    if dirExists(tempDir):
      removeDir(tempDir)
    createDir(tempDir / "current")
    let fakeBinary = tempDir / "current" / "frameos"
    writeFile(fakeBinary, "#!/bin/sh\nsleep 20\n")
    setFilePermissions(fakeBinary, {fpUserExec, fpUserRead, fpUserWrite})

    let hadFrameosDir = existsEnv("FRAMEOS_DIR")
    let oldFrameosDir = if hadFrameosDir: getEnv("FRAMEOS_DIR") else: ""
    setPrivilegedRequestHookForTest(proc(request: PrivilegedRequest): PrivilegedResult {.gcsafe.} =
      privilegedOk())
    try:
      putEnv("FRAMEOS_DIR", tempDir)
      check privilegedDoorAvailable()
      # The child is the test's own script, and what is tested is the real
      # start of it.
      runSetupCommandsForRealInTest(true)
      let startedAt = epochTime()
      let status = scheduleFrameOSUpgrade()
      check status{"status"}.getStr() == "starting"
      check epochTime() - startedAt < 5.0
    finally:
      runSetupCommandsForRealInTest(false)
      resetPrivilegedRequestHookForTest()
      if hadFrameosDir:
        putEnv("FRAMEOS_DIR", oldFrameosDir)
      else:
        delEnv("FRAMEOS_DIR")
      if dirExists(tempDir):
        removeDir(tempDir)

# Required upgrade stops (docs/upgrade-stops.md): what an update installs when
# a stop lies between the running release and the latest. The release API and
# the upgrade-stops.json asset are canned through the metadata seam.
const StopTarget = "debian-bookworm-arm64"

proc fakeRelease(version: string, stopsAsset = false, stopsUrl = ""): JsonNode =
  let download = "https://github.com/FrameOS/frameos/releases/download/v" & version & "/"
  result = %*{
    "tag_name": "v" & version,
    "draft": false,
    "prerelease": false,
    "html_url": "https://github.com/FrameOS/frameos/releases/tag/v" & version,
    "assets": [{
      "name": "frameos-" & version & "-" & StopTarget & ".tar.gz",
      "browser_download_url": download & "frameos-" & version & "-" & StopTarget & ".tar.gz",
    }],
  }
  if stopsAsset:
    result["assets"].add(%*{
      "name": "upgrade-stops.json",
      "browser_download_url": (if stopsUrl.len > 0: stopsUrl else: download & "upgrade-stops.json"),
    })

var cannedMetadata = initTable[string, string]()

proc cannedFetcher(url: string, maxBytes: int): string =
  if url notin cannedMetadata:
    raise newException(IOError, "no canned answer for " & url)
  cannedMetadata[url]

suite "FrameOS upgrade stops":
  setup:
    cannedMetadata.clear()
    setReleaseMetadataFetcherForTest(cannedFetcher)

  teardown:
    setReleaseMetadataFetcherForTest(nil)

  test "a release without upgrade-stops.json goes straight to the latest":
    cannedMetadata[GitHubLatestReleaseApi] = $fakeRelease("2027.2.1")
    let path = frameOSUpgradePath(StopTarget, "2026.9.3")
    check path.next.version == "2027.2.1"
    check path.newest.version == "2027.2.1"
    check path.stops.len == 0
    check upgradeStopSentence(path) == ""

  test "a stop the latest release declares is installed first, by tag":
    cannedMetadata[GitHubLatestReleaseApi] = $fakeRelease("2027.2.1", stopsAsset = true)
    cannedMetadata["https://github.com/FrameOS/frameos/releases/download/v2027.2.1/upgrade-stops.json"] = $(%*{
      "stops": [
        {"version": "2026.12.1", "components": ["linux"], "reason": "Moves the state folder."},
        {"version": "2027.1.1", "components": ["esp32"], "reason": "Not the runtime's."},
      ],
    })
    cannedMetadata[GitHubReleaseByTagApi & "v2026.12.1"] = $fakeRelease("2026.12.1")
    let path = frameOSUpgradePath(StopTarget, "2026.9.3")
    check path.next.version == "2026.12.1"
    check path.next.assetName == "frameos-2026.12.1-" & StopTarget & ".tar.gz"
    check path.newest.version == "2027.2.1"
    check path.stops.len == 1
    check upgradeStopSentence(path) ==
      " FrameOS 2026.12.1 has to run before anything newer than it: Moves the state folder. 2027.2.1 is the latest release."

    var status = %*{"status": "idle"}
    applyUpgradePathToStatus(status, path, "2026.9.3")
    # What an update installs keeps its old name, for the planes' readers.
    check status{"latest_version"}.getStr() == "2026.12.1"
    check status{"newest_version"}.getStr() == "2027.2.1"
    check status{"upgrade_stops"} == %*[{"version": "2026.12.1", "reason": "Moves the state folder."}]
    check status{"update_available"}.getBool()

    # Once on the stop, the rest of the way is clear and the extra keys go.
    let onStop = frameOSUpgradePath(StopTarget, "2026.12.1")
    check onStop.next.version == "2027.2.1"
    applyUpgradePathToStatus(status, onStop, "2026.12.1")
    check status{"latest_version"}.getStr() == "2027.2.1"
    check not status.hasKey("newest_version")
    check not status.hasKey("upgrade_stops")

  test "an Android frame's app is told which APK comes next, a stop included":
    # `frameos upgrade --check` (docs/android-frame.md "Updating itself").
    proc withApk(version: string, stopsAsset = false): string =
      var release = fakeRelease(version, stopsAsset)
      let name = "frameos-" & version & "-android-arm64-v8a.apk"
      release["assets"].add(%*{"name": name & ".minisig", "browser_download_url":
        GitHubReleaseDownloadPrefix & "v" & version & "/" & name & ".minisig"})
      release["assets"].add(%*{"name": name, "browser_download_url":
        GitHubReleaseDownloadPrefix & "v" & version & "/" & name})
      $release

    let hadTarget = existsEnv("FRAMEOS_TARGET")
    let oldTarget = getEnv("FRAMEOS_TARGET")
    putEnv("FRAMEOS_TARGET", "android-arm64-v8a")
    defer:
      if hadTarget: putEnv("FRAMEOS_TARGET", oldTarget) else: delEnv("FRAMEOS_TARGET")

    cannedMetadata[GitHubLatestReleaseApi] = withApk("9027.2.1")
    var answer = frameOSUpdateCheck("2026.12.4")
    check answer{"update_available"}.getBool()
    check answer{"current_version"}.getStr() == "2026.12.4"
    check answer{"latest_version"}.getStr() == "9027.2.1"
    check answer{"latest_release", "asset_url"}.getStr() ==
      GitHubReleaseDownloadPrefix & "v9027.2.1/frameos-9027.2.1-android-arm64-v8a.apk"

    cannedMetadata[GitHubLatestReleaseApi] = withApk("9027.2.1", stopsAsset = true)
    cannedMetadata[GitHubReleaseDownloadPrefix & "v9027.2.1/upgrade-stops.json"] = $(%*{
      "stops": [{"version": "9026.1.1", "components": ["linux"], "reason": "Moves the state folder."}],
    })
    cannedMetadata[GitHubReleaseByTagApi & "v9026.1.1"] = withApk("9026.1.1")
    answer = frameOSUpdateCheck("2026.12.4")
    check answer{"latest_version"}.getStr() == "9026.1.1"
    check answer{"latest_release", "asset_name"}.getStr() == "frameos-9026.1.1-android-arm64-v8a.apk"
    check answer{"newest_version"}.getStr() == "9027.2.1"
    check answer{"upgrade_stops"}[0]{"reason"}.getStr() == "Moves the state folder."

    # A release without the APK (made without its key) says so, and offers nothing.
    cannedMetadata[GitHubLatestReleaseApi] = $fakeRelease("9027.2.1")
    answer = frameOSUpdateCheck("2026.12.4")
    check not answer{"update_available"}.getBool()
    check "android-arm64-v8a" in answer{"latest_error"}.getStr()

  test "an upgrade-stops.json that cannot be read stops the update":
    cannedMetadata[GitHubLatestReleaseApi] = $fakeRelease("2027.2.1", stopsAsset = true)
    expect IOError:
      discard frameOSUpgradePath(StopTarget, "2026.9.3")

  test "an upgrade-stops.json from outside the release is refused":
    cannedMetadata[GitHubLatestReleaseApi] = $fakeRelease(
      "2027.2.1", stopsAsset = true, stopsUrl = "https://example.com/upgrade-stops.json")
    expect ValueError:
      discard frameOSUpgradePath(StopTarget, "2026.9.3")

  test "GitHub answering another release for a stop is refused":
    cannedMetadata[GitHubLatestReleaseApi] = $fakeRelease("2027.2.1", stopsAsset = true)
    cannedMetadata["https://github.com/FrameOS/frameos/releases/download/v2027.2.1/upgrade-stops.json"] = $(%*{
      "stops": [{"version": "2026.12.1", "components": ["linux"], "reason": "Moves the state folder."}],
    })
    cannedMetadata[GitHubReleaseByTagApi & "v2026.12.1"] = $fakeRelease("2027.2.1")
    expect ValueError:
      discard frameOSUpgradePath(StopTarget, "2026.9.3")
