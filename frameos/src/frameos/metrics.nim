import json, os, strutils, sequtils, posix, sets
import std/[atomics, options]
import frameos/types
import frameos/channels
import frameos/driver_render_hint
import frameos/runtime_diagnostics
import frameos/release_space
import frameos/utils/system

type
  # Holds no FrameConfig: the sampler thread must not read a ref the runner
  # rewrites in place on every reload (config.nim updateFrameConfigFrom). The
  # one setting it needs travels through the atomic below instead.
  MetricsLoggerThread = ref object

  ReadFileHook = proc(path: string): string {.gcsafe, nimcall.}
  CpuUsageHook = proc(interval: float): float {.gcsafe, nimcall.}
  SleepHook = proc(ms: int) {.gcsafe, nimcall.}
  MemoryUsageHook = proc(): tuple[total, used: int64, percentage: float] {.gcsafe, nimcall.}
  DiskUsageHook = proc(): JsonNode {.gcsafe, nimcall.}
  OpenFileDescriptorsHook = proc(): int {.gcsafe, nimcall.}
  CpuTimes = tuple[idle, total: uint64]

const noisyDiskFsTypes = [
  "autofs", "binfmt_misc", "bpf", "cgroup", "cgroup2", "configfs", "debugfs",
  "devpts", "devtmpfs", "efivarfs", "fusectl", "hugetlbfs", "mqueue", "nsfs",
  "overlay", "proc", "pstore", "ramfs", "rpc_pipefs", "securityfs", "squashfs",
  "sysfs", "tmpfs", "tracefs"
]
const systemDiskMounts = ["/boot", "/boot/efi", "/boot/firmware", "/efi", "/recovery"]

var thread: Thread[void]

# `metricsInterval` in milliseconds, published by applyMetricsSettings at
# start and on every config reload; 0 means disabled.
var metricsIntervalMillis: Atomic[int]

proc applyMetricsSettings*(frameConfig: FrameConfig) {.gcsafe.} =
  let ms = if frameConfig == nil: 0 else: (frameConfig.metricsInterval * 1000).int
  metricsIntervalMillis.store(max(0, ms), moRelaxed)
var metricsReadFileHook: ReadFileHook = proc(path: string): string = readFile(path)
var metricsSleepHook: SleepHook = proc(ms: int) = sleep(ms)
var metricsOpenFileDescriptorsHook: OpenFileDescriptorsHook = proc(): int =
  var fdCount = 0
  let dir = "/proc/" & $getpid() & "/fd"
  for _ in walkDir(dir):
    inc(fdCount)
  fdCount

proc parseCpuTimes(line: string): CpuTimes =
  let parts = line.splitWhitespace()
  if parts.len < 5 or parts[0] != "cpu":
    return (0'u64, 0'u64)

  for index in 1 ..< parts.len:
    result.total += parseBiggestUInt(parts[index]).uint64
  result.idle = parseBiggestUInt(parts[4]).uint64
  if parts.len > 5:
    result.idle += parseBiggestUInt(parts[5]).uint64

proc readCpuTimes(): CpuTimes =
  try:
    let lines = metricsReadFileHook("/proc/stat").splitLines()
    if lines.len > 0:
      return parseCpuTimes(lines[0])
  except CatchableError:
    discard
  (0'u64, 0'u64)

proc defaultCpuCount(): int =
  try:
    for line in metricsReadFileHook("/proc/stat").splitLines():
      let parts = line.splitWhitespace()
      if parts.len == 0:
        continue
      let name = parts[0]
      if name.len > 3 and name.startsWith("cpu") and name[3].isDigit:
        inc result
  except CatchableError:
    discard
  max(result, 1)

proc defaultCpuUsage(interval: float): float =
  let start = readCpuTimes()
  let ms = max(0, (interval * 1000.0).int)
  if ms > 0:
    metricsSleepHook(ms)
  let finish = readCpuTimes()
  if finish.total <= start.total or finish.idle < start.idle:
    return 0.0

  let totalDelta = finish.total - start.total
  if totalDelta == 0:
    return 0.0

  let idleDelta = finish.idle - start.idle
  ((totalDelta - idleDelta).float / totalDelta.float) * 100.0

proc parseMeminfoBytes(line: string): int64 =
  let parts = line.splitWhitespace()
  if parts.len < 2:
    return 0
  parseBiggestInt(parts[1]).int64 * 1024

proc defaultMemoryUsage(): tuple[total, used: int64, percentage: float] =
  var available: int64 = 0
  try:
    for line in metricsReadFileHook("/proc/meminfo").splitLines():
      if line.startsWith("MemTotal:"):
        result.total = parseMeminfoBytes(line)
      elif line.startsWith("MemAvailable:"):
        available = parseMeminfoBytes(line)
  except CatchableError:
    discard

  if result.total > 0:
    result.used = max(0'i64, result.total - available)
    result.percentage = (result.used.float / result.total.float) * 100.0
  else:
    result.percentage = 0.0

proc defaultProcessMemoryUsage*(): JsonNode =
  let pid = getpid()
  result = newJObject()
  try:
    for line in metricsReadFileHook("/proc/" & $pid & "/status").splitLines():
      if line.startsWith("VmRSS:"):
        result["rss"] = %(parseMeminfoBytes(line))
      elif line.startsWith("VmHWM:"):
        result["peakRss"] = %(parseMeminfoBytes(line))
      elif line.startsWith("VmSize:"):
        result["virtual"] = %(parseMeminfoBytes(line))
      elif line.startsWith("VmData:"):
        result["data"] = %(parseMeminfoBytes(line))
      elif line.startsWith("VmStk:"):
        result["stack"] = %(parseMeminfoBytes(line))
      elif line.startsWith("VmSwap:"):
        result["swap"] = %(parseMeminfoBytes(line))
      elif line.startsWith("RssAnon:"):
        result["rssAnon"] = %(parseMeminfoBytes(line))
      elif line.startsWith("RssFile:"):
        result["rssFile"] = %(parseMeminfoBytes(line))
      elif line.startsWith("RssShmem:"):
        result["rssShmem"] = %(parseMeminfoBytes(line))
  except CatchableError:
    discard

proc decodeMountField(value: string): string =
  result = value
  result = result.replace("\\040", " ")
  result = result.replace("\\011", "\t")
  result = result.replace("\\012", "\n")
  result = result.replace("\\134", "\\")

proc isDiskMount*(device, mount, fsType, options: string, android = defined(android)): bool =
  ## Whether a line of /proc/mounts is a disk to report. On Android not a
  ## read-only one: its system images are built full, and a tablet has some
  ## ninety of them (`/system_ext`, `/vendor`, `/apex/...`), each a disk at
  ## 100 % that nobody can do anything about. On a Linux frame it is listed: a
  ## partition the kernel turned read-only after an error is worth seeing.
  if android and "ro" in options.split(','):
    return false
  if mount.len == 0 or not mount.startsWith("/"):
    return false
  for systemMount in systemDiskMounts:
    if mount == systemMount or mount.startsWith(systemMount & "/"):
      return false
  if fsType in noisyDiskFsTypes or fsType.startsWith("fuse."):
    return false
  device.startsWith("/dev/") or device == "rootfs" or device.startsWith("UUID=") or device.startsWith("LABEL=")

proc getMountDiskUsage(mount: string): tuple[total, used, available: int64, percentage: float] =
  let fd = open(mount.cstring, O_RDONLY)
  if fd < 0:
    return (0'i64, 0'i64, 0'i64, 0.0)
  try:
    var stats: StatVfs
    if fstatvfs(fd, stats) != 0:
      return (0'i64, 0'i64, 0'i64, 0.0)

    # 64-bit arithmetic, always: see blocksToBytes. A 32-bit frame otherwise
    # raises OverflowDefect here on any filesystem over 2 GiB, and since the
    # whole sample is built in one expression, that killed every metrics line
    # the frame would ever have logged.
    let blockSize = stats.f_frsize.int64
    result.total = blocksToBytes(stats.f_blocks.int64, blockSize)
    let free = blocksToBytes(stats.f_bfree.int64, blockSize)
    result.available = blocksToBytes(stats.f_bavail.int64, blockSize)
    result.used = max(0'i64, result.total - free)
    if result.total > 0:
      result.percentage = (result.used.float / result.total.float) * 100.0
  finally:
    discard close(fd)

# The size of the current release, measured once per release rather than
# every sample (a walk of a few hundred files). Metrics thread only.
var currentReleaseSizeCache {.threadvar.}: tuple[name: string, bytes: int64]

proc currentReleaseBytes(installDir: string): int64 =
  let name = currentReleaseName(installDir)
  if name.len == 0:
    return 0
  if currentReleaseSizeCache.name != name:
    currentReleaseSizeCache = (name, directoryBytes(installDir / "releases" / name))
  currentReleaseSizeCache.bytes

proc mountFor*(mounts: seq[string], path: string): string =
  ## The longest mount point `path` lives under.
  for mount in mounts:
    let prefix = if mount == "/": "/" else: mount & "/"
    if (path == mount or path.startsWith(prefix)) and mount.len > result.len:
      result = mount

proc defaultDiskUsage(): JsonNode =
  var total = 0'i64
  var used = 0'i64
  var available = 0'i64
  var filesystems = newJArray()
  var seen = initHashSet[string]()
  var seenDevices = initHashSet[string]()
  var mounts: seq[string]

  try:
    for line in metricsReadFileHook("/proc/mounts").splitLines():
      let parts = line.splitWhitespace()
      if parts.len < 3:
        continue

      let device = decodeMountField(parts[0])
      let mount = decodeMountField(parts[1])
      let fsType = parts[2]
      if not isDiskMount(device, mount, fsType, if parts.len > 3: parts[3] else: ""):
        continue

      let identity = device & "\0" & mount
      if seen.contains(identity):
        continue
      seen.incl(identity)

      let usage = getMountDiskUsage(mount)
      if usage.total <= 0:
        continue

      # A bind mount (Buildroot binds state directories out of /srv/frameos)
      # is the same filesystem again: listed, not counted twice.
      if not seenDevices.contains(device):
        seenDevices.incl(device)
        total += usage.total
        used += usage.used
        available += usage.available
      mounts.add(mount)
      filesystems.add(%*{
        "mount": mount,
        "device": device,
        "type": fsType,
        "total": usage.total,
        "used": usage.used,
        "available": usage.available,
        "percentage": usage.percentage,
      })
  except CatchableError:
    discard

  result = newJObject()
  if total > 0:
    result["total"] = %total
    result["used"] = %used
    result["available"] = %available
    result["percentage"] = %((used.float / total.float) * 100.0)
    result["filesystems"] = filesystems
    # The headline is the filesystem FrameOS lives on, not the sum: summed
    # with a 60 GB assets partition, a full 2 GB /srv/frameos read "10%"
    # while every upgrade was refused for space.
    let installDir = frameosInstallDir()
    let installMount = mountFor(mounts, installDir)
    for filesystem in filesystems:
      if installMount.len > 0 and filesystem["mount"].getStr() == installMount:
        for key in ["total", "used", "available", "percentage"]:
          result[key] = filesystem[key]
        result["mount"] = %installMount
        # What the next upgrade needs free there (release_space.nim), so a
        # control plane can warn before the refusal instead of after it.
        let needed = upgradeHeadroomBytes(currentReleaseBytes(installDir))
        if needed > 0:
          result["upgradeHeadroom"] = %*{"needed": needed, "available": filesystem["available"]}
        break

var metricsCpuUsageHook: CpuUsageHook = proc(interval: float): float = defaultCpuUsage(interval)
var metricsMemoryUsageHook: MemoryUsageHook = proc(): tuple[total, used: int64, percentage: float] = defaultMemoryUsage()
var metricsDiskUsageHook: DiskUsageHook = proc(): JsonNode = defaultDiskUsage()

proc getLoadAverage(self: MetricsLoggerThread): seq[float] =
  let loadLine = metricsReadFileHook("/proc/loadavg")
  loadLine.split(" ")[0..2].map(parseFloat)

proc getCPUTemperature(self: MetricsLoggerThread): float =
  let cpuTempLine = metricsReadFileHook("/sys/class/thermal/thermal_zone0/temp")
  parseFloat(cpuTempLine.strip()) / 1000.0

proc getMemoryUsage(self: MetricsLoggerThread): JsonNode =
  let memoryInfo = metricsMemoryUsageHook()
  result = %*{
    "total": memoryInfo.total,
    "used": memoryInfo.used,
    "percentage": memoryInfo.percentage,
  }

proc getDiskUsage(self: MetricsLoggerThread): JsonNode =
  metricsDiskUsageHook()

proc getCPUUsage(self: MetricsLoggerThread): float =
  result = metricsCpuUsageHook(1.0)

proc getCPUCount(self: MetricsLoggerThread): int =
  defaultCpuCount()

proc getOpenFileDescriptors(self: MetricsLoggerThread): int =
  metricsOpenFileDescriptorsHook()

proc getProcessMemoryUsage*(self: MetricsLoggerThread): JsonNode =
  defaultProcessMemoryUsage()

# Every probe runs on its own: a `/proc` line that fails to parse, a thermal
# zone that is missing, or a hook that raises leaves that one field `null`
# (and names itself under `errors`) while the rest of the sample still goes
# out. Building the sample as one expression meant one ValueError — a
# "cpu_temp not available" board, a loadavg with an unexpected field — threw
# away every metric the frame would ever have logged.
template probe(payload: JsonNode, errors: JsonNode, key: string, body: untyped) =
  try:
    payload[key] = %(body)
  except CatchableError as e:
    payload[key] = newJNull()
    errors[key] = %e.msg

proc upgradeStatusSummary*(): JsonNode =
  ## The last `frameos upgrade`'s outcome, from the status file it writes, so a
  ## refused upgrade shows up where people look (the metrics alerts) and not
  ## only as a log line. nil when no upgrade ever ran.
  let path = frameosInstallDir() / "state" / "upgrade-status.json"
  if not fileExists(path):
    return nil
  let status = parseJson(metricsReadFileHook(path))
  if status.kind != JObject:
    return nil
  result = newJObject()
  for key in ["status", "current_version", "latest_version", "finished_at"]:
    if status.hasKey(key) and status[key].kind == JString:
      result[key] = status[key]
  if status{"status"}.getStr("") == "failed" and status{"message"}.getStr("").len > 0:
    result["message"] = %status["message"].getStr()[0 ..< min(300, status["message"].getStr().len)]

proc buildMetricsSample(self: MetricsLoggerThread): JsonNode =
  result = %*{"event": "metrics"}
  var errors = newJObject()
  probe(result, errors, "load"): self.getLoadAverage()
  probe(result, errors, "cpuTemperature"): self.getCPUTemperature()
  probe(result, errors, "memoryUsage"): self.getMemoryUsage()
  probe(result, errors, "diskUsage"): self.getDiskUsage()
  probe(result, errors, "processMemory"): self.getProcessMemoryUsage()
  probe(result, errors, "cpuUsage"): self.getCPUUsage()
  probe(result, errors, "cpuCount"): self.getCPUCount()
  probe(result, errors, "openFileDescriptors"): self.getOpenFileDescriptors()
  probe(result, errors, "runtime"): runtimeDiagnosticsSnapshot()
  # What the budgeted stores hold: a soak tells a leak from their filling.
  result["renderCacheBytes"] = %renderCacheBytes()
  result["recentLogBytes"] = %recentLogBytes()
  # The charge of a display with a battery of its own (a Samsung EMDX, read
  # at each push: frameos/driver_render_hint), in the sample after it was
  # read and in no other.
  let battery = takeDisplayBattery()
  if battery.isSome:
    result["batteryPercent"] = %battery.get().percent
    result["onBattery"] = %battery.get().onBattery
  try:
    let upgrade = upgradeStatusSummary()
    if upgrade != nil:
      result["upgrade"] = upgrade
  except CatchableError as e:
    errors["upgrade"] = %e.msg
  if errors.len > 0:
    result["errors"] = errors

proc logMetrics(self: MetricsLoggerThread) =
  log(self.buildMetricsSample())

proc logMetricsSample(self: MetricsLoggerThread) =
  try:
    self.logMetrics()
  except Exception as e:
    log(%*{
      "event": "metrics",
      "state": "error",
      "error": e.msg,
    })

proc logMetricsNow*() {.gcsafe.} =
  MetricsLoggerThread().logMetricsSample()

# How long a disabled sampler dozes between looks at its interval. The
# interval is re-read every pass (not once at start) so a settings save —
# local admin or cloud `set_settings` — that turns metrics on, off, or slower
# takes effect without a runtime restart: the runner's reload handler calls
# applyMetricsSettings. `metricsInterval == 0` is the documented "disabled"
# value; setConfigDefaults leaves it alone on purpose.
const MetricsDisabledPollMs = 60_000

proc runMetricsLoop(self: MetricsLoggerThread, maxIterations = -1) {.gcsafe.} =
  var iterations = 0
  var announcedDisabled = false
  while true:
    if maxIterations >= 0 and iterations >= maxIterations:
      break
    inc iterations
    let ms = metricsIntervalMillis.load(moRelaxed)
    if ms <= 0:
      if not announcedDisabled:
        log(%*{"event": "metrics", "state": "disabled"})
        announcedDisabled = true
      metricsSleepHook(MetricsDisabledPollMs)
      continue
    announcedDisabled = false
    self.logMetricsSample()
    metricsSleepHook(ms)

proc start(self: MetricsLoggerThread) {.gcsafe.} =
  self.runMetricsLoop()

proc createThreadRunner() {.thread.} =
  var metricsLoggerThread = MetricsLoggerThread()
  metricsLoggerThread.start()

proc newMetricsLogger*(frameConfig: FrameConfig): MetricsLogger =
  applyMetricsSettings(frameConfig)
  createThread(thread, createThreadRunner)
  result = MetricsLogger(
    frameConfig: frameConfig,
  )

proc setMetricsHooksForTest*(
  readFileHook: ReadFileHook = nil,
  cpuUsageHook: CpuUsageHook = nil,
  sleepHook: SleepHook = nil,
  memoryUsageHook: MemoryUsageHook = nil,
  diskUsageHook: DiskUsageHook = nil,
  openFileDescriptorsHook: OpenFileDescriptorsHook = nil
) =
  if readFileHook != nil: metricsReadFileHook = readFileHook
  if cpuUsageHook != nil: metricsCpuUsageHook = cpuUsageHook
  if sleepHook != nil: metricsSleepHook = sleepHook
  if memoryUsageHook != nil: metricsMemoryUsageHook = memoryUsageHook
  if diskUsageHook != nil: metricsDiskUsageHook = diskUsageHook
  if openFileDescriptorsHook != nil: metricsOpenFileDescriptorsHook = openFileDescriptorsHook

proc resetMetricsHooksForTest*() =
  metricsReadFileHook = proc(path: string): string = readFile(path)
  metricsCpuUsageHook = proc(interval: float): float = defaultCpuUsage(interval)
  metricsSleepHook = proc(ms: int) = sleep(ms)
  metricsMemoryUsageHook = proc(): tuple[total, used: int64, percentage: float] = defaultMemoryUsage()
  metricsDiskUsageHook = proc(): JsonNode = defaultDiskUsage()
  metricsOpenFileDescriptorsHook = proc(): int =
    var fdCount = 0
    let dir = "/proc/" & $getpid() & "/fd"
    for _ in walkDir(dir):
      inc(fdCount)
    fdCount

proc runMetricsLoopForTest*(frameConfig: FrameConfig, iterations: int) =
  applyMetricsSettings(frameConfig)
  var metricsLoggerThread = MetricsLoggerThread()
  metricsLoggerThread.runMetricsLoop(maxIterations = iterations)
