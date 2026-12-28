import std/[json, options, os, sequtils, strutils, unittest]

import ../channels
import ../driver_render_hint
import ../metrics
import ../runtime_diagnostics
import ../types

proc drainLogChannel() =
  while true:
    let (ok, _) = logChannel.tryRecv()
    if not ok:
      break

proc logJson(payload: SerializedLog): JsonNode =
  parseJson(payload.line)

suite "metrics loop":
  setup:
    drainLogChannel()
    resetMetricsHooksForTest()
    resetRuntimeDiagnosticsForTest()

  teardown:
    resetMetricsHooksForTest()
    resetRuntimeDiagnosticsForTest()

  test "a display's battery reading goes into the next sample, and only that one":
    setMetricsHooksForTest(
      readFileHook = proc(path: string): string {.gcsafe, nimcall.} = "0 0 0 1/1 1\n",
      cpuUsageHook = proc(interval: float): float {.gcsafe, nimcall.} = 1.0,
      sleepHook = proc(ms: int) {.gcsafe, nimcall.} = discard,
      memoryUsageHook = proc(): tuple[total, used: int64, percentage: float] {.gcsafe, nimcall.} =
        (2000'i64, 1000'i64, 50.0),
      openFileDescriptorsHook = proc(): int {.gcsafe, nimcall.} = 3
    )
    reportDisplayBattery(29, onBattery = false)
    logMetricsNow()
    let (ok, payload) = logChannel.tryRecv()
    check ok
    let sample = logJson(payload)
    check sample["batteryPercent"].getInt() == 29
    check sample["onBattery"].getBool() == false

    logMetricsNow()
    let (okNext, nextPayload) = logChannel.tryRecv()
    check okNext
    check not logJson(nextPayload).hasKey("batteryPercent")

    # A shared library's reading, as the host folds it in.
    reportDisplayBattery(140, onBattery = true)
    let packed = takePackedDisplayBattery()
    check takeDisplayBattery().isNone
    foldDisplayBattery(packed)
    foldDisplayBattery(0)
    check takeDisplayBattery() == some((percent: 100, onBattery: true))

  test "a sample says what the budgeted stores hold":
    # The runner's pixie caches and the admin page's recent logs fill to their
    # budgets over a frame's first dozen rounds of its scenes; a soak tells
    # that from a leak by these (tools/frame-bench, Cloud-5 2026-12-11).
    setMetricsHooksForTest(
      readFileHook = proc(path: string): string {.gcsafe, nimcall.} = "0 0 0 1/1 1\n",
      cpuUsageHook = proc(interval: float): float {.gcsafe, nimcall.} = 1.0,
      sleepHook = proc(ms: int) {.gcsafe, nimcall.} = discard,
      memoryUsageHook = proc(): tuple[total, used: int64, percentage: float] {.gcsafe, nimcall.} =
        (2000'i64, 1000'i64, 50.0),
      openFileDescriptorsHook = proc(): int {.gcsafe, nimcall.} = 3
    )
    noteRenderCacheBytes(9_000_000)
    noteRecentLogBytes(1_500_000)
    logMetricsNow()
    let (ok, payload) = logChannel.tryRecv()
    check ok
    let sample = logJson(payload)
    check sample["renderCacheBytes"].getInt() == 9_000_000
    check sample["recentLogBytes"].getInt() == 1_500_000
    noteRenderCacheBytes(0)
    noteRecentLogBytes(0)

  test "disabled interval logs disabled state and skips samples":
    # The disabled sampler dozes MetricsDisabledPollMs (a minute) between
    # looks at its interval; with the real sleep this one test was 60 s of
    # the whole Nim suite's run time.
    setMetricsHooksForTest(sleepHook = proc(ms: int) {.gcsafe, nimcall.} = discard)
    runMetricsLoopForTest(FrameConfig(metricsInterval: 0), iterations = 1)

    let (ok, payload) = logChannel.tryRecv()
    check ok
    check payload.event == "metrics"
    let payloadJson = logJson(payload)
    check payloadJson["event"].getStr() == "metrics"
    check payloadJson["state"].getStr() == "disabled"

    let (hasNext, _) = logChannel.tryRecv()
    check not hasNext

  test "enabled interval logs one metrics sample with hook values and runtime diagnostics":
    setMetricsHooksForTest(
      readFileHook = proc(path: string): string {.gcsafe, nimcall.} =
        if path == "/proc/loadavg":
          "0.10 0.20 0.30 1/123 456\n"
        elif path == "/sys/class/thermal/thermal_zone0/temp":
          "42000\n"
        else:
          raise newException(IOError, "unexpected path"),
      cpuUsageHook = proc(interval: float): float {.gcsafe, nimcall.} = 12.5,
      sleepHook = proc(ms: int) {.gcsafe, nimcall.} = discard,
      memoryUsageHook = proc(): tuple[total, used: int64, percentage: float] {.gcsafe, nimcall.} =
        (1234'i64, 778'i64, 63.0),
      diskUsageHook = proc(): JsonNode {.gcsafe, nimcall.} = %*{
        "total": 16000'i64,
        "used": 8900'i64,
        "available": 7100'i64,
        "percentage": 55.625,
        "filesystems": [
          {
            "mount": "/",
            "device": "/dev/root",
            "type": "ext4",
            "total": 16000'i64,
            "used": 8900'i64,
            "available": 7100'i64,
            "percentage": 55.625,
          }
        ],
      },
      openFileDescriptorsHook = proc(): int {.gcsafe, nimcall.} = 9
    )

    runMetricsLoopForTest(FrameConfig(metricsInterval: 1), iterations = 1)

    let (okSample, samplePayload) = logChannel.tryRecv()
    check okSample
    check samplePayload.event == "metrics"
    let sampleJson = logJson(samplePayload)
    check sampleJson["event"].getStr() == "metrics"
    check not sampleJson.hasKey("state")
    check not sampleJson.hasKey("intervalMs")
    check sampleJson["load"].len == 3
    check abs(sampleJson["cpuTemperature"].getFloat() - 42.0) < 0.0001
    check sampleJson["memoryUsage"]["total"].getInt() == 1234
    check sampleJson["memoryUsage"]["used"].getInt() == 778
    check abs(sampleJson["memoryUsage"]["percentage"].getFloat() - 63.0) < 0.0001
    check sampleJson["diskUsage"]["total"].getInt() == 16000
    check sampleJson["diskUsage"]["used"].getInt() == 8900
    check sampleJson["diskUsage"]["available"].getInt() == 7100
    check abs(sampleJson["diskUsage"]["percentage"].getFloat() - 55.625) < 0.0001
    check sampleJson["diskUsage"]["filesystems"].len == 1
    check sampleJson["diskUsage"]["filesystems"][0]["mount"].getStr() == "/"
    check not sampleJson["processMemory"].hasKey("pid")
    check abs(sampleJson["cpuUsage"].getFloat() - 12.5) < 0.0001
    check sampleJson["cpuCount"].getInt() == 1
    check sampleJson["openFileDescriptors"].getInt() == 9
    check sampleJson["runtime"]["active"].getBool() == false
    let bootId = sampleJson["runtime"]["bootId"].getStr()
    check bootId.len == 8
    check bootId.allIt(it.isAlphaNumeric())
    check sampleJson["runtime"]["sequence"].getInt() == 0

  test "one-shot metrics request logs one sample when interval is disabled":
    setMetricsHooksForTest(
      readFileHook = proc(path: string): string {.gcsafe, nimcall.} =
        if path == "/proc/loadavg":
          "0.40 0.50 0.60 1/123 456\n"
        elif path == "/sys/class/thermal/thermal_zone0/temp":
          "41000\n"
        else:
          raise newException(IOError, "unexpected path"),
      cpuUsageHook = proc(interval: float): float {.gcsafe, nimcall.} = 10.0,
      sleepHook = proc(ms: int) {.gcsafe, nimcall.} = discard,
      memoryUsageHook = proc(): tuple[total, used: int64, percentage: float] {.gcsafe, nimcall.} =
        (2000'i64, 1000'i64, 50.0),
      openFileDescriptorsHook = proc(): int {.gcsafe, nimcall.} = 12
    )

    logMetricsNow()

    let (okSample, samplePayload) = logChannel.tryRecv()
    check okSample
    check samplePayload.event == "metrics"
    let sampleJson = logJson(samplePayload)
    check sampleJson["event"].getStr() == "metrics"
    check not sampleJson.hasKey("state")
    check sampleJson["load"][0].getFloat() == 0.4
    check sampleJson["openFileDescriptors"].getInt() == 12

  test "enabled interval includes active runtime diagnostics without debug mode":
    setMetricsHooksForTest(
      readFileHook = proc(path: string): string {.gcsafe, nimcall.} =
        if path == "/proc/loadavg":
          "0.10 0.20 0.30 1/123 456\n"
        elif path == "/sys/class/thermal/thermal_zone0/temp":
          "42000\n"
        else:
          raise newException(IOError, "unexpected path"),
      cpuUsageHook = proc(interval: float): float {.gcsafe, nimcall.} = 12.5,
      sleepHook = proc(ms: int) {.gcsafe, nimcall.} = discard,
      memoryUsageHook = proc(): tuple[total, used: int64, percentage: float] {.gcsafe, nimcall.} =
        (1234'i64, 778'i64, 63.0),
      openFileDescriptorsHook = proc(): int {.gcsafe, nimcall.} = 9
    )
    markRuntimeStart("render", "scene-a", "render", 80, 60)
    markRuntimeCheckpoint("node:start", currentSceneId = "scene-b", contextEvent = "render",
      nodeId = 42, nodeType = "app", keyword = "data/demo")

    runMetricsLoopForTest(FrameConfig(metricsInterval: 1), iterations = 1)

    let (okSample, samplePayload) = logChannel.tryRecv()
    check okSample
    check samplePayload.event == "metrics"
    let runtime = logJson(samplePayload)["runtime"]
    check runtime["active"].getBool() == true
    check runtime["mode"].getStr() == "render"
    check runtime["sceneId"].getStr() == "scene-a"
    check runtime["currentSceneId"].getStr() == "scene-b"
    check runtime["contextEvent"].getStr() == "render"
    check runtime["nodeId"].getInt() == 42
    check runtime["nodeType"].getStr() == "app"
    check runtime["keyword"].getStr() == "data/demo"

  test "one failing probe nulls its field and keeps the rest of the sample":
    # A ValueError from one probe (a thermal zone reading "N/A", a loadavg
    # with an unexpected shape, a hook that raises) used to replace the whole
    # sample with an error line. Every other field must still be reported.
    setMetricsHooksForTest(
      readFileHook = proc(path: string): string {.gcsafe, nimcall.} =
        if path == "/proc/loadavg":
          "0.10 0.20 0.30 1/123 456\n"
        elif path == "/sys/class/thermal/thermal_zone0/temp":
          "N/A\n"
        else:
          raise newException(IOError, "unexpected path"),
      cpuUsageHook = proc(interval: float): float {.gcsafe, nimcall.} =
        raise newException(ValueError, "cpu probe failed"),
      sleepHook = proc(ms: int) {.gcsafe, nimcall.} = discard,
      memoryUsageHook = proc(): tuple[total, used: int64, percentage: float] {.gcsafe, nimcall.} =
        (1234'i64, 778'i64, 63.0),
      diskUsageHook = proc(): JsonNode {.gcsafe, nimcall.} = %*{"total": 16000'i64},
      openFileDescriptorsHook = proc(): int {.gcsafe, nimcall.} = 7
    )

    runMetricsLoopForTest(FrameConfig(metricsInterval: 1), iterations = 1)

    let (okSample, samplePayload) = logChannel.tryRecv()
    check okSample
    check samplePayload.event == "metrics"
    let sampleJson = logJson(samplePayload)
    check not sampleJson.hasKey("state")
    check sampleJson["load"].len == 3
    check sampleJson["load"][2].getFloat() == 0.3
    check sampleJson["cpuTemperature"].kind == JNull
    check sampleJson["cpuUsage"].kind == JNull
    check sampleJson["memoryUsage"]["used"].getInt() == 778
    check sampleJson["diskUsage"]["total"].getInt() == 16000
    check sampleJson["openFileDescriptors"].getInt() == 7
    check sampleJson["runtime"].kind == JObject
    check "cpu probe failed" in sampleJson["errors"]["cpuUsage"].getStr()
    check sampleJson["errors"].hasKey("cpuTemperature")
    let (hasNext, _) = logChannel.tryRecv()
    check not hasNext

  test "the loop keeps sampling after a probe fails":
    setMetricsHooksForTest(
      readFileHook = proc(path: string): string {.gcsafe, nimcall.} =
        raise newException(ValueError, "no proc here"),
      cpuUsageHook = proc(interval: float): float {.gcsafe, nimcall.} = 1.0,
      sleepHook = proc(ms: int) {.gcsafe, nimcall.} = discard,
      memoryUsageHook = proc(): tuple[total, used: int64, percentage: float] {.gcsafe, nimcall.} =
        (10'i64, 5'i64, 50.0),
      diskUsageHook = proc(): JsonNode {.gcsafe, nimcall.} = newJObject(),
      openFileDescriptorsHook = proc(): int {.gcsafe, nimcall.} = 1
    )

    runMetricsLoopForTest(FrameConfig(metricsInterval: 1), iterations = 3)

    var samples = 0
    while true:
      let (ok, payload) = logChannel.tryRecv()
      if not ok:
        break
      let sampleJson = logJson(payload)
      check sampleJson["load"].kind == JNull
      check sampleJson["cpuUsage"].getFloat() == 1.0
      inc samples
    check samples == 3

suite "disk and upgrade health":
  test "the install partition is the longest mount FrameOS lives under":
    let mounts = @["/", "/srv/assets", "/srv/frameos", "/etc/wpa_supplicant"]
    check mountFor(mounts, "/srv/frameos") == "/srv/frameos"
    check mountFor(mounts, "/srv/frameos/releases") == "/srv/frameos"
    check mountFor(@["/", "/srv/assets"], "/srv/frameos") == "/"
    check mountFor(@["/srv/frameosX"], "/srv/frameos") == ""

  test "Android's read-only system images are no disks, a Linux frame's read-only partition is":
    # A Lenovo tablet's, on dm-verity and loop devices, all full.
    for (device, mount, fsType) in [("/dev/block/dm-36", "/system_ext", "ext4"),
        ("/dev/block/dm-39", "/vendor_dlkm", "erofs"), ("/dev/block/loop4", "/apex/com.android.i18n", "ext4")]:
      check not isDiskMount(device, mount, fsType, "ro,seclabel,relatime", android = true)
    check isDiskMount("/dev/block/dm-82", "/data/data/net.frameos.frame", "f2fs", "rw,lazytime,seclabel", android = true)
    # "ro" is an option of its own, not a part of another's name.
    check isDiskMount("/dev/block/dm-82", "/data", "ext4", "rw,errors=remount-ro", android = true)
    check isDiskMount("/dev/mmcblk0p4", "/srv/assets", "vfat", "ro,relatime,errors=remount-ro", android = false)
    check isDiskMount("/dev/mmcblk0p2", "/", "ext4", "ro,relatime", android = false)

  test "a refused upgrade rides along with the metrics":
    let dir = getTempDir() / ("frameos-metrics-upgrade-" & $getCurrentProcessId())
    createDir(dir / "state")
    putEnv("FRAMEOS_DIR", dir)
    try:
      check upgradeStatusSummary().isNil
      writeFile(dir / "state" / "upgrade-status.json", $(%*{
        "status": "failed", "current_version": "2026.9.17", "latest_version": "2026.9.21",
        "finished_at": "2026-09-21T23:23:50Z",
        "message": "Not enough free disk space in /srv/frameos/tmp to unpack the release",
        "latest_release": {"asset_url": "https://example.invalid/x.tar.gz"}}))
      let summary = upgradeStatusSummary()
      check summary["status"].getStr() == "failed"
      check summary["latest_version"].getStr() == "2026.9.21"
      check summary["message"].getStr().startsWith("Not enough free disk space")
      check not summary.hasKey("latest_release")
      writeFile(dir / "state" / "upgrade-status.json", $(%*{"status": "success", "message": "FrameOS upgraded"}))
      check not upgradeStatusSummary().hasKey("message")
    finally:
      delEnv("FRAMEOS_DIR")
      removeDir(dir)
