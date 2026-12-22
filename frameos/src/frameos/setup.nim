import std/[json, os, sets, strutils]
import zippy
import assets/apps as appsAsset
import frameos/buildroot_privileges
import frameos/config
import frameos/device_setup
import frameos/hdmi_panels
import frameos/privileged
import frameos/release_space
import frameos/samba_mounts
import frameos/types
import frameos/scene_app
import frameos/cloud/contract
import frameos/utils/system
import frameos/utils/strict_json
import drivers/drivers as drivers
import lib/tz

proc addUnique(packages: var seq[string], seen: var HashSet[string], packageName: string) =
  let normalized = packageName.strip()
  if normalized.len == 0 or seen.contains(normalized):
    return
  seen.incl(normalized)
  packages.add(normalized)

proc addAptPackagesFromConfig(packages: var seq[string], seen: var HashSet[string], config: JsonNode) =
  if config == nil or config.kind != JObject:
    return
  let aptPackages = config{"apt"}
  if aptPackages == nil or aptPackages.kind != JArray:
    return
  for item in aptPackages.items:
    if item.kind == JString:
      packages.addUnique(seen, item.getStr())

proc configFromSources(sources: JsonNode): JsonNode =
  ## Read as the runtime reads it: a config.json that is not strict JSON is
  ## no config (utils/strict_json.nim).
  if sources == nil or sources.kind != JObject:
    return nil
  let configSource = sources{"config.json"}
  if configSource == nil or configSource.kind != JString:
    return nil
  strictJsonObject(configSource.getStr())

proc addAptPackagesFromSources(packages: var seq[string], seen: var HashSet[string], sources: JsonNode) =
  packages.addAptPackagesFromConfig(seen, configFromSources(sources))

proc addAptPackagesFromAppCatalog(
  packages: var seq[string],
  seen: var HashSet[string],
  appsPayload: JsonNode,
  keyword: string,
) =
  if keyword.len == 0 or appsPayload == nil or appsPayload.kind != JObject:
    return
  let apps = appsPayload{"apps"}
  if apps == nil or apps.kind != JObject or not apps.hasKey(keyword):
    return
  packages.addAptPackagesFromConfig(seen, apps[keyword])

proc addAptPackagesFromSceneApp(
  packages: var seq[string],
  seen: var HashSet[string],
  scene: JsonNode,
  keyword: string,
) =
  if keyword.len == 0 or scene == nil or scene.kind != JObject:
    return
  let sceneApps = scene{"apps"}
  if sceneApps == nil or sceneApps.kind != JObject or not sceneApps.hasKey(keyword):
    return
  let sceneApp = sceneApps[keyword]
  if sceneApp == nil or sceneApp.kind != JObject:
    return
  packages.addAptPackagesFromSources(seen, sceneApp{"sources"})

proc appAptPackagesFromScenes*(scenesPayload: JsonNode, appsPayload: JsonNode): seq[string] =
  var seen = initHashSet[string]()
  result = @[]
  if scenesPayload == nil or scenesPayload.kind != JArray:
    return

  for scene in scenesPayload.items:
    if scene == nil or scene.kind != JObject:
      continue
    let nodes = sceneNodes(scene)
    if nodes == nil or nodes.kind != JArray:
      continue

    for node in nodes.items:
      if node == nil or node.kind != JObject:
        continue

      let nodeType = node{"type"}.getStr()
      if nodeType == "app":
        let data = node{"data"}
        let keyword = data{"keyword"}.getStr()
        result.addAptPackagesFromAppCatalog(seen, appsPayload, keyword)
        result.addAptPackagesFromSceneApp(seen, scene, keyword)
        result.addAptPackagesFromSources(seen, data{"sources"})
      elif nodeType == "source":
        result.addAptPackagesFromSources(seen, node{"sources"})
        result.addAptPackagesFromSources(seen, node{"data"}{"sources"})

proc readJsonFile(path: string): JsonNode =
  let encoded = readFile(path)
  let decoded =
    if path.endsWith(".gz"):
      uncompress(encoded)
    else:
      encoded
  result = parseJson(decoded)

proc loadScenesPayload*(): JsonNode =
  ## The release's scenes.json. An all_scenes.json(.gz) next to it is a
  ## leftover from releases that also shipped the compiled scenes' JSON for
  ## this step; it is never read, so it cannot outrank a newer scenes.json.
  let scenesPath = getEnv("FRAMEOS_SCENES_JSON")
  if scenesPath.len > 0 and fileExists(scenesPath):
    return readJsonFile(scenesPath)

  for path in ["./scenes.json.gz", "./scenes.json"]:
    if fileExists(path):
      return readJsonFile(path)

  result = newJArray()

proc loadAppsPayload(): JsonNode =
  try:
    result = parseJson(appsAsset.getAppsJson())
  except CatchableError:
    result = %*{"apps": {}}

proc setupExportScenes(data: JsonNode): JsonNode =
  result = newJArray()
  if data == nil or data.kind != JObject:
    return
  let scenes = data{"scenes"}
  if scenes == nil or scenes.kind != JArray:
    return
  for scene in scenes.items:
    if scene == nil or scene.kind != JObject:
      continue
    # Every scene is interpreted (2026.12.0): an older backend's "compiled"
    # stamp no longer keeps one out.
    result.add(scene)

proc installServiceFile(sourcePath, destinationPath: string) =
  if not fileExists(sourcePath):
    setupLog("FrameOS setup: service file missing: " & sourcePath)
    return
  writePrivilegedFile(destinationPath, readFile(sourcePath))

proc frameosServiceUser*(): string =
  for candidate in [
    getEnv("FRAMEOS_SERVICE_USER"),
    getEnv("SUDO_USER"),
    getEnv("USER"),
    getEnv("LOGNAME"),
  ]:
    let user = candidate.strip()
    if user.len > 0:
      return user
  result = "root"

proc systemMemoryTotalKb*(): int =
  try:
    for line in readFile("/proc/meminfo").splitLines():
      if line.startsWith("MemTotal:"):
        let parts = line.splitWhitespace()
        if parts.len >= 2:
          return parseInt(parts[1])
  except CatchableError:
    discard
  0

proc serviceMemoryLimits*(memTotalKb: int): tuple[high, max: string] =
  ## FrameOS (and its child processes: ffmpeg, convert, chromium) may use all
  ## memory except what the OS needs to stay reachable. Real frames have hit
  ## 60% of RAM in normal operation, so the cap sits near the edge; it exists
  ## to catch runaway leaks, not to budget normal use. Percentages can't
  ## express a fixed OS reserve across 128MB..8GB devices, so compute
  ## absolute values from MemTotal.
  if memTotalKb <= 0:
    # /proc/meminfo unavailable (non-Linux); leave a generous percentage cap
    return (high: "80%", max: "90%")
  let reserveKb = clamp(memTotalKb div 8, 40 * 1024, 256 * 1024)
  let maxKb = max(memTotalKb - reserveKb, 32 * 1024)
  let highKb = maxKb - max(maxKb div 16, 16 * 1024)
  (high: $highKb & "K", max: $maxKb & "K")

proc frameosServiceContents*(user: string, consoleOutput = false, memTotalKb = -1, framebufferConsole = false): string =
  let memoryLimits = serviceMemoryLimits(if memTotalKb == -1: systemMemoryTotalKb() else: memTotalKb)
  result = "[Unit]\n" &
    "Description=FrameOS Service\n" &
    "After=network.target"
  if framebufferConsole:
    result &= " getty@tty1.service\n" &
      "Conflicts=getty@tty1.service\n"
  else:
    result &= "\n"
  result &= "\n" &
    "[Service]\n" &
    "User=" & user & "\n" &
    "WorkingDirectory=/srv/frameos/current\n" &
    "ExecStart=/srv/frameos/current/frameos\n" &
    "Restart=always\n" &
    "RestartSec=5\n" &
    "Type=notify\n" &
    "TimeoutStartSec=300\n" &
    # Restart if the runner loop stops sending WATCHDOG=1 heartbeats. 15 minutes
    # tolerates the slowest legitimate renders (chromium retries, e-ink refresh).
    "WatchdogSec=900\n" &
    # If FrameOS leaks memory, OOM-kill and restart it instead of letting the
    # device swap itself into an unreachable state.
    "MemoryHigh=" & memoryLimits.high & "\n" &
    "MemoryMax=" & memoryLimits.max & "\n" &
    "MemorySwapMax=64M\n" &
    # Its own /tmp: the browser-snapshot app stages an executable script and
    # a Chromium profile there, and the runtime's chunked uploads spool
    # there too. Nothing outside the unit reads them (privileged work goes
    # through sudo, which shares the namespace), so no other account on the
    # box gets to pre-plant or read them either.
    #
    # ProtectSystem is deliberately absent, and test_setup.nim pins that. This
    # is the sudo-based install: every privileged step runs as a child of the
    # unit and inherits its mount namespace, so a read-only /usr, /boot or
    # /etc here is read-only for them too. The steps write all of these —
    # /etc/systemd/system and its drop-ins (network, dropbear, watchdog,
    # resolved), /etc/cron.d, /etc/fstab, /etc/localtime and /etc/timezone,
    # /etc/NetworkManager/conf.d, /boot/firmware/cmdline.txt — and app apt
    # packages are installed through `apt-get`, whose dpkg writes /usr. A
    # ReadWritePaths= wide enough to keep that working would re-open every
    # path ProtectSystem closes, and a wrong list bricks the fleet on the
    # next OTA. The hardened Buildroot unit (frameos.service.unprivileged)
    # runs the runtime as its own user with ProtectSystem=strict and does the
    # privileged work through the door, in root's own namespace; that is the
    # path that gets ProtectSystem, not this one.
    "PrivateTmp=yes\n" &
    # Port 80 for the setup hotspot's captive-portal listener
    # (server/hotspot_listener.nim): a phone that joins the hotspot asks
    # captive.apple.com / connectivitycheck.gstatic.com on port 80, and the
    # 302 it gets there is what opens its "sign in to network" sheet on the
    # setup page. The runtime runs as the install's login user, which cannot
    # bind a port under 1024 without this; the Buildroot unit holds the same.
    "AmbientCapabilities=CAP_NET_BIND_SERVICE\n" &
    "ExecStopPost=-+/bin/sh -lc 'mkdir -p /srv/frameos/runtime; umask 022; printf \"serviceResult=%%s\\nexitCode=%%s\\nexitStatus=%%s\\n\" \"$SERVICE_RESULT\" \"$EXIT_CODE\" \"$EXIT_STATUS\" > /srv/frameos/runtime/frameos-last-exit'\n"
  if framebufferConsole:
    result &= "TTYPath=/dev/tty1\n" &
      "StandardInput=tty-force\n" &
      "TTYReset=yes\n" &
      "ExecStopPost=-+/bin/systemd-run --quiet --collect --on-active=10 /bin/sh -lc '/bin/systemctl show -p ActiveState --value frameos.service 2>/dev/null | /bin/grep -xq -e active -e activating -e reloading && exit 0; /bin/systemctl reset-failed getty@tty1.service; /bin/systemctl start getty@tty1.service'\n"
  if consoleOutput:
    result &= "StandardOutput=journal+console\n" &
      "StandardError=journal+console\n"
  result &= "\n" &
    "[Install]\n" &
    "WantedBy=multi-user.target\n"

proc installFrameOSServiceFile(consoleOutput = false, framebufferConsole = false) =
  writePrivilegedFile(
    "/etc/systemd/system/frameos.service",
    frameosServiceContents(frameosServiceUser(), consoleOutput, framebufferConsole = framebufferConsole),
  )

proc buildrootServiceUserForSetup*(frameOS: FrameOS): string =
  buildrootServiceUser(frameOS.frameConfig, installedServiceUser(), buildrootUsesNetworkManager())

proc installFrameOSServiceFile(frameOS: FrameOS) =
  if frameOS.frameConfig.mode == "buildroot":
    # Rendered, not copied from the release directory: the unit decides
    # which user the runtime is (docs/buildroot-privileges.md §3), and a
    # frame upgraded from a root-only release must pick up the hardened one.
    # writePrivilegedFile compares first, so an image composed from the same
    # template costs no rootfs write here.
    let user = buildrootServiceUserForSetup(frameOS)
    let rendered = renderBuildrootFrameosService(user, buildrootUsesNetworkManager())
    setupLog("FrameOS setup: systemd services: frameos.service runs as " & user)
    writePrivilegedFile("/etc/systemd/system/frameos.service", rendered)
    # Keep the release directory's copy in step for older upgrade code that
    # still copies it over the installed unit.
    try:
      if fileExists("/srv/frameos/current/frameos.service") and
          readFile("/srv/frameos/current/frameos.service") != rendered:
        writeFile("/srv/frameos/current/frameos.service", rendered)
    except CatchableError as e:
      setupLog("FrameOS setup: systemd services: could not refresh the release copy of frameos.service: " & e.msg)
  else:
    installFrameOSServiceFile(
      frameOS.frameConfig.mode == "buildroot",
      framebufferConsole = isHdmiDevice(frameOS.frameConfig.device),
    )

proc systemdServiceNames(frameOS: FrameOS): seq[string] =
  result = @["frameos.service"]
  if frameOS.frameConfig.agent != nil and frameOS.frameConfig.agent.agentEnabled and
      (frameOS.frameConfig.mode != "buildroot" or fileExists("/srv/frameos/remote/current/frameos-remote.service")):
    result.add("frameos-remote.service")

proc ensureSystemdServiceDirectories() =
  discard runSetupCommand(privilegedCommand("install -d -m 755 /etc/systemd/system /etc/cron.d"))

proc legacyRemoteCleanupScript(delaySeconds = 0): string =
  result = "for service in frameos_agent.service frameos-agent.service; do " &
    "systemctl disable --now \"$service\" >/dev/null 2>&1 || true; " &
    "systemctl reset-failed \"$service\" >/dev/null 2>&1 || true; " &
    "done; " &
    "rm -f " &
    "/etc/systemd/system/frameos_agent.service " &
    "/etc/systemd/system/frameos-agent.service " &
    "/etc/systemd/system/multi-user.target.wants/frameos_agent.service " &
    "/etc/systemd/system/multi-user.target.wants/frameos-agent.service " &
    "/etc/systemd/system/default.target.wants/frameos_agent.service " &
    "/etc/systemd/system/default.target.wants/frameos-agent.service " &
    "/lib/systemd/system/frameos_agent.service " &
    "/lib/systemd/system/frameos-agent.service " &
    "/usr/lib/systemd/system/frameos_agent.service " &
    "/usr/lib/systemd/system/frameos-agent.service >/dev/null 2>&1 || true; " &
    "if command -v pgrep >/dev/null 2>&1; then " &
    "for pid in $(pgrep -f '[f]rameos_agent' 2>/dev/null || true); do " &
    "exe=$(readlink -f \"/proc/$pid/exe\" 2>/dev/null || true); " &
    "case \"$exe\" in /srv/frameos/agent/*/frameos_agent) kill \"$pid\" >/dev/null 2>&1 || true ;; esac; " &
    "done; " &
    "fi; " &
    "rm -rf /srv/frameos/agent >/dev/null 2>&1 || true; " &
    "systemctl daemon-reload >/dev/null 2>&1 || true"
  if delaySeconds > 0:
    result = "sleep " & $delaySeconds & "; " & result

proc scheduleLegacyRemoteCleanupCommand(): string =
  let script = legacyRemoteCleanupScript(delaySeconds = 1)
  if commandExists("systemd-run"):
    return privilegedCommand(
      "systemd-run --quiet --unit=frameos-remote-disable-legacy-service --collect /bin/sh -lc " &
      shellQuote(script)
    )
  privilegedCommand("sh -c " & shellQuote("nohup sh -c " & shellQuote(script) & " >/dev/null 2>&1 &"))

proc setupSystemdServices*(frameOS: FrameOS): SetupResult =
  if not commandExists("systemctl"):
    setupLog("FrameOS setup: systemd services: systemctl not found, skipping")
    return setupOk()

  # Every step below writes to /etc/systemd/system, unit files and `systemctl
  # enable`'s wants/ symlinks alike, so the whole block runs inside one
  # writable scope instead of remounting per file (see withWritableMount).
  withWritableMount("/etc/systemd/system"):
    setupLog("FrameOS setup: systemd services: ensuring service directories")
    ensureSystemdServiceDirectories()

    setupLog("FrameOS setup: systemd services: installing frameos.service")
    installFrameOSServiceFile(frameOS)

    if frameOS.frameConfig.agent != nil and frameOS.frameConfig.agent.agentEnabled:
      setupLog("FrameOS setup: systemd services: installing frameos-remote.service")
      installServiceFile("/srv/frameos/remote/current/frameos-remote.service", "/etc/systemd/system/frameos-remote.service")
    else:
      discard runSetupCommand(privilegedCommand("systemctl disable frameos-remote.service"), raiseOnError = false)

    if frameOS.frameConfig.mode == "buildroot":
      let user = buildrootServiceUserForSetup(frameOS)
      setupLog("FrameOS setup: systemd services: installing the privileged door units")
      if user != "root" and not ensureBuildrootServiceUser(user):
        raise newException(OSError, "FrameOS setup: cannot create the " & user & " user for frameos.service")
      installBuildrootPrivilegedUnits(user)

    # Both talk to PID 1, which on a first boot is still starting the rest of
    # the system; a single failed round trip must not abort the whole setup
    # (seen 2026-09-04: `daemon-reload` -1 about 100 s into a Zero 2 W's first
    # boot left the card unconfigured with frameos-setup.json still on it).
    discard runSetupCommandRetrying(privilegedCommand("systemctl daemon-reload"))
    discard runSetupCommandRetrying(privilegedCommand("systemctl enable " & systemdServiceNames(frameOS).join(" ")))
    discard runSetupCommand(scheduleLegacyRemoteCleanupCommand(), raiseOnError = false)

  result = setupOk()

proc privilegedFileNeedsUpdate(path, content: string): bool =
  try:
    result = not fileExists(path) or readFile(path) != content
  except CatchableError:
    result = true

proc deviceNodeExists(path: string): bool =
  # fileExists() is false for device nodes; stat via getFileInfo instead
  try:
    discard getFileInfo(path)
    true
  except CatchableError:
    false

proc wirelessInterfaces(): seq[string] =
  try:
    for kind, path in walkDir("/sys/class/net"):
      if dirExists(path / "wireless"):
        result.add(lastPathPart(path))
  except CatchableError:
    discard

proc cgroupIndicatesRemoteService*(cgroupContent: string): bool =
  for line in cgroupContent.splitLines():
    if "frameos-remote.service" in line or "frameos_agent.service" in line or "frameos-agent.service" in line:
      return true
  false

proc runningUnderFrameosRemote*(): bool =
  ## Deploys can run "frameos setup" through the remote websocket connection;
  ## the spawned process (and its sudo children) stays in the remote cgroup.
  if getEnv("FRAMEOS_SETUP_UNDER_REMOTE").normalize in ["1", "true", "yes"] or
      getEnv("FRAMEOS_SETUP_UNDER_AGENT").normalize in ["1", "true", "yes"]:
    return true
  try:
    result = fileExists("/proc/self/cgroup") and
      cgroupIndicatesRemoteService(readFile("/proc/self/cgroup"))
  except CatchableError:
    result = false

const brcmfmacRoamOffParam* = "brcmfmac.roamoff=1"

proc kernelCmdlineAdditions*(current: string, roamOff: bool): seq[string] =
  ## What setupSystemHardening appends to the one-line kernel cmdline. A
  ## `brcmfmac.roamoff=` that is already there, 0 included, is left alone:
  ## that is somebody's decision about this frame.
  if "cgroup_enable=memory" notin current:
    result.add("cgroup_enable=memory cgroup_memory=1")
  if roamOff:
    for param in current.splitWhitespace():
      if param.startsWith("brcmfmac.roamoff="):
        return
    result.add(brcmfmacRoamOffParam)

const
  captivePortalDnsPath* = "/etc/NetworkManager/dnsmasq-shared.d/10-frameos-captive.conf"
  captivePortalDnsLine = "address=/#/10.42.0.1"
  captivePortalDnsConf* = "# FrameOS: the setup hotspot is a captive portal.\n" &
    "#\n" &
    "# NetworkManager's shared-IPv4 hotspot runs dnsmasq with this directory as\n" &
    "# its conf-dir. Answering every name with the hotspot's own address makes a\n" &
    "# phone's connectivity probe land on the frame's port-80 listener, whose\n" &
    "# redirect opens the setup page by itself (server/hotspot_listener.nim).\n" &
    captivePortalDnsLine & "\n"

proc captivePortalDnsNeedsUpdate*(current: string): bool =
  ## Whether the drop-in lacks the one line that matters. Not an exact
  ## compare: a Buildroot image ships its own copy, with its own comment, on
  ## a read-only root, and that one must cost no write here.
  for line in current.splitLines():
    if line.strip() == captivePortalDnsLine:
      return false
  true

proc ensureCaptivePortalDns() =
  ## NetworkManager reads the conf-dir each time it starts the hotspot's
  ## dnsmasq, so nothing has to be reloaded.
  var current = ""
  try:
    if fileExists(captivePortalDnsPath):
      current = readFile(captivePortalDnsPath)
  except CatchableError:
    discard
  if not captivePortalDnsNeedsUpdate(current):
    setupLog("FrameOS setup: system hardening: captive portal DNS already in place")
    return
  setupLog("FrameOS setup: system hardening: setup hotspot answers every name (captive portal)")
  withWritableMount(captivePortalDnsPath):
    discard runSetupCommand(privilegedCommand("install -d -m 755 /etc/NetworkManager/dnsmasq-shared.d"),
      raiseOnError = false)
    writePrivilegedFile(captivePortalDnsPath, captivePortalDnsConf)

proc setupSystemHardening*(liveApply = true): SetupResult =
  result = setupOk()
  if not commandExists("systemctl"):
    setupLog("FrameOS setup: system hardening: systemctl not found, skipping")
    return

  # Hardware watchdog: reboot the device if the kernel itself locks up
  # (e.g. brcmfmac/SDIO wifi firmware wedging the SoC on a Pi Zero 2 W).
  try:
    if not deviceNodeExists("/dev/watchdog"):
      setupLog("FrameOS setup: system hardening: /dev/watchdog missing; " &
        "the hardware watchdog config will only take effect once the watchdog driver is available")
    const watchdogConfPath = "/etc/systemd/system.conf.d/10-frameos-watchdog.conf"
    const watchdogConf = "[Manager]\nRuntimeWatchdogSec=15s\nRebootWatchdogSec=2min\n"
    if privilegedFileNeedsUpdate(watchdogConfPath, watchdogConf):
      setupLog("FrameOS setup: system hardening: enabling hardware watchdog")
      withWritableMount(watchdogConfPath):
        discard runSetupCommand(privilegedCommand("install -d -m 755 /etc/systemd/system.conf.d"),
          raiseOnError = false)
        writePrivilegedFile(watchdogConfPath, watchdogConf)
      if liveApply:
        # Apply without a reboot; PID 1 re-executes in place.
        discard runSetupCommand(privilegedCommand("systemctl daemon-reexec"), raiseOnError = false)
      else:
        setupLog("FrameOS setup: system hardening: deferring systemd daemon-reexec; " &
          "the watchdog config applies at the next reboot")
    else:
      setupLog("FrameOS setup: system hardening: hardware watchdog already enabled")
  except CatchableError as e:
    setupLog("FrameOS setup: system hardening: hardware watchdog failed: " & e.msg)

  # Wifi power save is a notorious source of dropouts and firmware wedges on
  # the Pi Zero 2 W's brcmfmac chip. Persist the NetworkManager setting and
  # also switch it off on the running interfaces right away.
  #
  # /etc/NetworkManager exists even on images that have no NetworkManager at
  # all (buildroot stages it as a bind-mount point on every platform), so also
  # require the systemd unit before writing config for — and reloading — a
  # service that is not there. The `iw` fallback below still disables power
  # save on those images.
  let networkManagerInstalled = dirExists("/etc/NetworkManager") and
    commandSucceeds("systemctl cat NetworkManager.service >/dev/null 2>&1")
  if networkManagerInstalled:
    try:
      const powersaveConfPath = "/etc/NetworkManager/conf.d/wifi-powersave-off.conf"
      const powersaveConf = "[connection]\n# 2 = disable wifi power saving\nwifi.powersave = 2\n"
      if privilegedFileNeedsUpdate(powersaveConfPath, powersaveConf):
        setupLog("FrameOS setup: system hardening: disabling wifi power save")
        withWritableMount(powersaveConfPath):
          discard runSetupCommand(privilegedCommand("install -d -m 755 /etc/NetworkManager/conf.d"),
            raiseOnError = false)
          writePrivilegedFile(powersaveConfPath, powersaveConf)
        if liveApply:
          # reload (unlike restart) re-reads config without dropping connections
          discard runSetupCommand(privilegedCommand("systemctl reload NetworkManager"), raiseOnError = false)
        else:
          setupLog("FrameOS setup: system hardening: deferring NetworkManager reload; " &
            "the power save config applies at the next reboot")
      else:
        setupLog("FrameOS setup: system hardening: wifi power save already disabled in NetworkManager")
    except CatchableError as e:
      setupLog("FrameOS setup: system hardening: wifi power save failed: " & e.msg)
    try:
      ensureCaptivePortalDns()
    except CatchableError as e:
      setupLog("FrameOS setup: system hardening: captive portal DNS failed: " & e.msg)

  if not liveApply:
    setupLog("FrameOS setup: system hardening: deferring live wifi power_save changes")
  elif commandExists("iw"):
    for interfaceName in wirelessInterfaces():
      setupLog("FrameOS setup: system hardening: power_save off for " & interfaceName)
      discard runSetupCommand(
        privilegedCommand("iw dev " & shellQuote(interfaceName) & " set power_save off"),
        raiseOnError = false)

  # The memory clamps in frameos.service need the cgroup memory controller,
  # which Raspberry Pi OS only enables with these kernel cmdline flags.
  #
  # Where FrameOS drives the Wi-Fi itself (no NetworkManager: the Pi Zero W
  # image), brcmfmac's firmware roaming goes as well. A frame never moves,
  # and on a mesh network the firmware hopped to the other node a minute
  # after every boot, after which nothing got through (2026-10-27). With it
  # off, wpa_supplicant only changes access point when it loses this one.
  # The module reads the flag when it loads, hence the reboot.
  let roamOff = dirExists("/sys/module/brcmfmac") and not networkManagerInstalled
  for cmdlinePath in ["/boot/firmware/cmdline.txt", "/boot/cmdline.txt"]:
    if not fileExists(cmdlinePath):
      continue
    try:
      let current = readFile(cmdlinePath).strip()
      if current.len == 0 or "\n" in current:
        setupLog("FrameOS setup: system hardening: unexpected cmdline format in " & cmdlinePath & ", leaving as is")
      else:
        if "cgroup_enable=memory" in current:
          setupLog("FrameOS setup: system hardening: memory cgroup already enabled")
        let additions = kernelCmdlineAdditions(current, roamOff)
        if additions.len > 0:
          setupLog("FrameOS setup: system hardening: adding " & additions.join(" ") & " to " & cmdlinePath)
          writePrivilegedFile(cmdlinePath, current & " " & additions.join(" ") & "\n")
          result.rebootRequired = true
    except CatchableError as e:
      setupLog("FrameOS setup: system hardening: could not update " & cmdlinePath & ": " & e.msg)
    break

const resolvedDnssecDropinPath = "/etc/systemd/resolved.conf.d/10-frameos.conf"
const resolvedDnssecDropin = """# FrameOS: no DNSSEC validation on frames.
#
# Buildroot builds systemd-resolved with default-dnssec=allow-downgrade, and
# many consumer routers answer DO-flagged queries without RRSIGs: every
# lookup then fails "DNSSEC validation failed: no-signature" while Wi-Fi,
# DHCP and the LAN all look healthy (Pi Zero W, 2026-08-30). New SD images
# ship this drop-in in the rootfs; frameos setup retrofits it onto frames
# flashed from base images that predate it, so nobody has to reflash.
[Resolve]
DNSSEC=no
"""

proc dropinTurnsDnssecOff*(content: string): bool =
  ## Any existing config that already turns validation off counts, whichever
  ## build of the image wrote it — this step must not fight the SD builder's
  ## copy over comment wording.
  for line in content.splitLines():
    if line.strip() == "DNSSEC=no":
      return true
  false

proc setupResolvedDnssec*(liveApply = true, dropinPath = resolvedDnssecDropinPath): SetupResult =
  result = setupOk()
  if not commandExists("systemctl"):
    setupLog("FrameOS setup: resolved DNSSEC: systemctl not found, skipping")
    return
  if not commandSucceeds("systemctl is-active --quiet systemd-resolved.service"):
    setupLog("FrameOS setup: resolved DNSSEC: systemd-resolved not active, skipping")
    return
  var current = ""
  try:
    if fileExists(dropinPath):
      current = readFile(dropinPath)
  except CatchableError:
    discard
  if dropinTurnsDnssecOff(current):
    setupLog("FrameOS setup: resolved DNSSEC: already off")
    return
  setupLog("FrameOS setup: resolved DNSSEC: turning DNSSEC validation off")
  withWritableMount(dropinPath):
    discard runSetupCommand(privilegedCommand("install -d -m 755 " & shellQuote(parentDir(dropinPath))),
      raiseOnError = false)
    writePrivilegedFile(dropinPath, resolvedDnssecDropin)
  if liveApply:
    # Safe with the deploy connection open: resolved serializes per-link DNS
    # state to /run/systemd/resolve/netif/ and restores it across a restart,
    # so the servers the DHCP lease registered stay known.
    discard runSetupCommand(privilegedCommand("systemctl try-restart systemd-resolved.service"),
      raiseOnError = false)
  else:
    setupLog("FrameOS setup: resolved DNSSEC: deferring resolved restart; applies at the next reboot")

const networkServiceDropinPath = "/etc/systemd/system/network.service.d/10-frameos.conf"
const networkServiceDropin = """# FrameOS: no phantom "Network Connectivity" failure on Wi-Fi-only boards.
#
# Buildroot's ifupdown network.service runs `ifup -a` over an
# /etc/network/interfaces that lists eth0; boards without an Ethernet port
# (Pi Zero W, Zero 2 W) have no eth0, so the unit failed on every boot and
# `systemctl --failed` pointed straight at "Network Connectivity" — nothing
# to do with Wi-Fi, but exactly what a debugging session latches onto.
# Skip ifup when there is no eth0; run it for real when there is one.
[Service]
ExecStart=
ExecStart=/bin/sh -c 'if [ -d /sys/class/net/eth0 ]; then exec /sbin/ifup -a; fi'
ExecStop=
ExecStop=/bin/sh -c 'if [ -d /sys/class/net/eth0 ]; then exec /sbin/ifdown -a; fi'
"""

proc setupNetworkServiceEth0Guard*(liveApply = true, dropinPath = networkServiceDropinPath): SetupResult =
  result = setupOk()
  if not commandExists("systemctl"):
    setupLog("FrameOS setup: network.service eth0 guard: systemctl not found, skipping")
    return
  if not commandSucceeds("systemctl cat network.service >/dev/null 2>&1"):
    setupLog("FrameOS setup: network.service eth0 guard: no network.service on this image, skipping")
    return
  var current = ""
  try:
    if fileExists(dropinPath):
      current = readFile(dropinPath)
  except CatchableError:
    discard
  if current.contains("/sys/class/net/eth0"):
    setupLog("FrameOS setup: network.service eth0 guard: already in place")
    return
  setupLog("FrameOS setup: network.service eth0 guard: installing drop-in")
  withWritableMount(dropinPath):
    discard runSetupCommand(privilegedCommand("install -d -m 755 " & shellQuote(parentDir(dropinPath))),
      raiseOnError = false)
    writePrivilegedFile(dropinPath, networkServiceDropin)
  if liveApply:
    discard runSetupCommand(privilegedCommand("systemctl daemon-reload"), raiseOnError = false)
    # Only restart a unit that already failed: on an Ethernet board a restart
    # would ifdown the very link the deploy may be running over, while a
    # failed unit has nothing up to drop and the restart clears the red
    # status immediately.
    if commandSucceeds("systemctl is-failed --quiet network.service"):
      discard runSetupCommand(privilegedCommand("systemctl restart network.service"), raiseOnError = false)
  else:
    setupLog("FrameOS setup: network.service eth0 guard: deferring restart; applies at the next reboot")

const dropbearHostKeyDropinPath = "/etc/systemd/system/dropbear.service.d/10-frameos-hostkey.conf"
const dropbearHostKeyDir = "/srv/frameos/state/dropbear"
const dropbearHostKeyDropin = """# FrameOS: the root filesystem is read-only, so dropbear's own -R could never
# write a host key into /etc/dropbear and every SSH connection died at key
# exchange (2026-09-04 bench: uus2w, Cloud-5). Keep the host key on the
# persistent FrameOS partition instead. $DROPBEAR_ARGS still comes from
# /etc/default/dropbear, so the root-password / key-only toggle is untouched.
[Unit]
RequiresMountsFor=/srv/frameos
[Service]
ExecStartPre=/bin/sh -c 'mkdir -p -m 700 """ & dropbearHostKeyDir & """ && { test -s """ &
  dropbearHostKeyDir & """/dropbear_ed25519_host_key || /usr/bin/dropbearkey -t ed25519 -f """ &
  dropbearHostKeyDir & """/dropbear_ed25519_host_key; }'
ExecStart=
ExecStart=/usr/sbin/dropbear -F -r """ & dropbearHostKeyDir & """/dropbear_ed25519_host_key $DROPBEAR_ARGS
"""

proc setupDropbearHostKey*(liveApply = true, dropinPath = dropbearHostKeyDropinPath): SetupResult =
  ## Buildroot images run dropbear with `-R` on a read-only rootfs, so the host
  ## key it would generate on the first connection never lands and SSH fails
  ## at key exchange. This drop-in generates an ed25519 key on the persistent
  ## partition before start and hands it to dropbear with `-r`.
  result = setupOk()
  if not commandExists("systemctl"):
    setupLog("FrameOS setup: dropbear host key: systemctl not found, skipping")
    return
  if not commandSucceeds("systemctl cat dropbear.service >/dev/null 2>&1"):
    setupLog("FrameOS setup: dropbear host key: no dropbear.service on this image, skipping")
    return
  var current = ""
  try:
    if fileExists(dropinPath):
      current = readFile(dropinPath)
  except CatchableError:
    discard
  if current.contains(dropbearHostKeyDir):
    setupLog("FrameOS setup: dropbear host key: already in place")
    return
  setupLog("FrameOS setup: dropbear host key: installing drop-in")
  withWritableMount(dropinPath):
    discard runSetupCommand(privilegedCommand("install -d -m 755 " & shellQuote(parentDir(dropinPath))),
      raiseOnError = false)
    writePrivilegedFile(dropinPath, dropbearHostKeyDropin)
  if liveApply:
    discard runSetupCommand(privilegedCommand("systemctl daemon-reload"), raiseOnError = false)
    # A restart kills dropbear's control group, i.e. every SSH session
    # including the one a deploy may be running over. Only restart a unit
    # that is already failed (nothing to cut); a running dropbear picks the
    # drop-in up on the next boot.
    if commandSucceeds("systemctl is-failed --quiet dropbear.service"):
      discard runSetupCommand(privilegedCommand("systemctl restart dropbear.service"), raiseOnError = false)
  else:
    setupLog("FrameOS setup: dropbear host key: deferring restart; applies at the next reboot")

# Bind mounts that give NetworkManager and timesyncd a writable state directory
# on the persistent FrameOS partition. The Buildroot rootfs is read-only, so
# without them the setup hotspot died two seconds after it came up (dnsmasq
# could not create its lease file under /var/lib/NetworkManager) and a Pi with
# no RTC battery booted into the image's build date (timesyncd floors the
# clock at its clock file's mtime). Keep the lines byte-identical to
# BUILDROOT_NETWORK_MANAGER_VARLIB_FSTAB_LINE / BUILDROOT_TIMESYNC_FSTAB_LINE in
# backend/app/tasks/buildroot_image.py — new images ship them in /etc/fstab and
# this step is a no-op there.
type PersistentStateMount = object
  state: string   # on /srv/frameos
  mount: string   # on the read-only rootfs
  owner: string   # "" = root, else the service user to chown the state dir to
  mode: string
  fstabLine: string

const persistentStateMounts = [
  PersistentStateMount(state: "/srv/frameos/state/NetworkManager/var-lib", mount: "/var/lib/NetworkManager",
    owner: "", mode: "700",
    fstabLine: "/srv/frameos/state/NetworkManager/var-lib /var/lib/NetworkManager none " &
      "bind,nofail,x-systemd.requires-mounts-for=/srv/frameos,x-systemd.before=NetworkManager.service 0 0"),
  PersistentStateMount(state: "/srv/frameos/state/timesync", mount: "/var/lib/systemd/timesync",
    owner: "systemd-timesync", mode: "755",
    fstabLine: "/srv/frameos/state/timesync /var/lib/systemd/timesync none " &
      "bind,nofail,x-systemd.requires-mounts-for=/srv/frameos,x-systemd.before=systemd-timesyncd.service 0 0"),
]

proc fstabMentionsMount(fstab, mount: string): bool =
  for line in fstab.splitLines():
    let parts = line.strip().splitWhitespace()
    if parts.len >= 2 and not parts[0].startsWith("#") and parts[1] == mount:
      return true
  false

proc setupPersistentStateMounts*(liveApply = true, fstabPath = "/etc/fstab"): SetupResult =
  result = setupOk()
  if not commandExists("mount"):
    setupLog("FrameOS setup: persistent state mounts: mount not found, skipping")
    return
  var fstab = ""
  try:
    if fileExists(fstabPath):
      fstab = readFile(fstabPath)
  except CatchableError as e:
    # An unreadable fstab must not read as an EMPTY one: every entry would
    # look missing and the rewrite below would replace root, boot and state
    # with just the FrameOS lines — an unbootable device. Leave it alone.
    setupLog("FrameOS setup: persistent state mounts: cannot read " & fstabPath &
      " (" & e.msg & "), leaving it untouched")
    return
  var missing: seq[PersistentStateMount] = @[]
  for entry in persistentStateMounts:
    if not fstabMentionsMount(fstab, entry.mount):
      missing.add(entry)
  if missing.len == 0:
    setupLog("FrameOS setup: persistent state mounts: already in fstab")
    return
  for entry in missing:
    setupLog("FrameOS setup: persistent state mounts: adding " & entry.mount & " -> " & entry.state)
    discard runSetupCommand(privilegedCommand("install -d -m " & entry.mode & " " & shellQuote(entry.state)),
      raiseOnError = false)
    if entry.owner.len > 0 and commandSucceeds("id -u " & shellQuote(entry.owner) & " >/dev/null 2>&1"):
      discard runSetupCommand(privilegedCommand("chown " & shellQuote(entry.owner & ":" & entry.owner) & " " &
        shellQuote(entry.state)), raiseOnError = false)
  var updated = fstab
  if updated.len > 0 and not updated.endsWith("\n"):
    updated.add("\n")
  for entry in missing:
    updated.add(entry.fstabLine & "\n")
  withWritableMount(fstabPath):
    writePrivilegedFile(fstabPath, updated)
  if liveApply:
    discard runSetupCommand(privilegedCommand("systemctl daemon-reload"), raiseOnError = false)
    for entry in missing:
      if not commandSucceeds("mountpoint -q " & shellQuote(entry.mount)):
        discard runSetupCommand(privilegedCommand("mount --bind " & shellQuote(entry.state) & " " &
          shellQuote(entry.mount)), raiseOnError = false)
  else:
    setupLog("FrameOS setup: persistent state mounts: deferring the bind mounts; they apply at the next reboot")

proc setupReleaseActivation*(currentDir = getAppDir()): SetupResult =
  let normalizedDir = currentDir.strip(chars = {'/'})
  if normalizedDir.len == 0:
    setupLog("FrameOS setup: release activation: unknown app directory")
    return setupOk()

  let appDir = "/" & normalizedDir
  let stateLink = appDir / "state"

  setupLog("FrameOS setup: release activation: ensuring shared state directory")
  discard runSetupCommand("mkdir -p /srv/frameos/state")
  discard runSetupCommand("rm -rf " & shellQuote(stateLink) & " && ln -s /srv/frameos/state " & shellQuote(stateLink))

  # Make the release durable before anything points at it. A deploy writes
  # frame.json and scenes.json.gz over the wire and moves straight on; ext4
  # keeps those in delayed allocation for up to 30 s, so a frame that loses
  # power or takes a watchdog reset inside that window comes back with
  # `current` aimed at a release whose data files have a size and no blocks —
  # NULs, which nothing can inflate or parse (ukseraamike, 2026-09-14). One
  # `sync` per deploy buys the whole payload; the frame is idle here anyway,
  # between the upload and the service restart.
  setupLog("FrameOS setup: release activation: flushing the release to disk")
  discard runSetupCommand("sync", raiseOnError = false)

  if appDir.startsWith("/srv/frameos/releases/release_"):
    setupLog("FrameOS setup: release activation: activating " & appDir)
    discard runSetupCommand("rm -rf /srv/frameos/current && ln -s " & shellQuote(appDir) & " /srv/frameos/current")
  else:
    setupLog("FrameOS setup: release activation: current app directory is " & appDir)

  result = setupOk()

proc etcTimezonePath(): string =
  ## Overridable like FRAMEOS_BOOT_CONFIG, so the test can watch the write
  ## without a real /etc.
  getEnv("FRAMEOS_ETC_TIMEZONE", "/etc/timezone")

proc syncEtcTimezone(normalized: string) =
  ## systemd writes /etc/localtime and nothing else; /etc/timezone is the
  ## Debian-era plain-text copy `lib/tz.nim` falls back to when the symlink
  ## cannot be read. Only the fallback branch below ever wrote it, so a frame
  ## whose zone was set by `timedatectl` — every systemd frame, including the
  ## root worker behind the privileged door — kept whatever the image shipped
  ## (`Etc/UTC` on Buildroot; seen on uus2w, 2026.9.7). Keep the two in step.
  ##
  ## Only when the file is already there: creating it on a system that does
  ## not keep one would be inventing state, and the fallback branch (which
  ## does write it) is the one that runs where that file is the mechanism.
  ## Best effort — the zone is already set, so nothing here is worth failing.
  let path = etcTimezonePath()
  if not fileExists(path):
    return
  try:
    # writePrivilegedFile is a no-op when the content already matches and
    # brings its own writable mount.
    writePrivilegedFile(path, normalized & "\n")
  except CatchableError as error:
    setupLog("FrameOS setup: timezone: could not update " & path & ": " & error.msg)

proc setupTimezone*(timeZone: string): SetupResult =
  let normalized = timeZone.strip()
  if normalized.len == 0:
    setupLog("FrameOS setup: timezone: none configured")
    return setupOk()

  # The zone reaches here from frame.json, the cloud (`set_settings`) and
  # enrollment personalization. It is joined onto /usr/share/zoneinfo and
  # symlinked to /etc/localtime as root, so a `../../etc/shadow` would hand
  # the file to every reader of /etc/localtime — refuse anything that is not
  # an IANA zone name before touching the path.
  if not isIanaZone(normalized):
    setupLog("FrameOS setup: timezone: refusing invalid zone name " & normalized)
    return setupOk()

  let zoneinfoPath = "/usr/share/zoneinfo" / normalized
  if not fileExists(zoneinfoPath):
    setupLog("FrameOS setup: timezone: zoneinfo file not found for " & normalized)
    return setupOk()

  let current = detectSystemTimeZone()
  if current == normalized:
    setupLog("FrameOS setup: timezone: already " & normalized)
    # The link may be right while the text copy is stale — every systemd
    # frame that got its zone before the sync existed (uus2w after its 9.8
    # OTA: localtime Europe/Brussels, /etc/timezone still Etc/UTC). A no-op
    # when the file already agrees.
    if runningAsRoot() or not privilegedDoorAvailable():
      syncEtcTimezone(normalized)
    return setupOk()

  # As the unprivileged runtime (cloud enrolment personalisation, a settings
  # push) neither timedatectl nor the /etc/localtime link is ours to write:
  # the hardened unit sets NoNewPrivileges, so `sudo -n` cannot even start.
  # Ask the root worker, which runs this same proc.
  if privilegedDoorAvailable():
    let res = requestPrivileged(pvSetTimezone, %*{"zone": normalized}, timeoutMs = 30_000)
    if res.ok:
      setupLog("FrameOS setup: timezone: set " & normalized & " through the privileged door")
    else:
      setupLog("FrameOS setup: timezone: privileged door failed: " & res.error)
    return setupOk()

  if commandExists("timedatectl"):
    let timedateResult = runSetupCommand(
      privilegedCommand("timedatectl set-timezone " & shellQuote(normalized)),
      raiseOnError = false,
    )
    if timedateResult.exitCode == 0:
      syncEtcTimezone(normalized)
      return setupOk()

  setupLog("FrameOS setup: timezone: setting " & normalized)
  withWritableMount("/etc/localtime"):
    discard runSetupCommand(privilegedCommand("ln -sfn " & shellQuote(zoneinfoPath) & " /etc/localtime"))
  syncEtcTimezone(normalized)
  result = setupOk()

proc startFrameOSSystemdServices*(configPath = "") =
  if not commandExists("systemctl"):
    setupLog("FrameOS setup: systemd services: systemctl not found, cannot start services")
    return
  let frameOS = FrameOS(frameConfig: loadConfig(configPath))
  # First-boot setup runs in a oneshot ordered Before=frameos*. Queue the starts
  # so systemd can run them after the setup unit exits instead of waiting here.
  var names = systemdServiceNames(frameOS)
  if frameOS.frameConfig.mode == "buildroot" and buildrootServiceUserForSetup(frameOS) != "root":
    names.add(BuildrootPrivilegedPathUnitName)
  discard runSetupCommand(privilegedCommand("systemctl --no-block start " & names.join(" ")))

proc setupAppAptPackages*(): SetupResult =
  setupAptPackages(appAptPackagesFromScenes(loadScenesPayload(), loadAppsPayload()))

proc updateFrameConfigDimensions*(payload: JsonNode, frameConfig: FrameConfig): bool =
  if payload == nil or payload.kind != JObject or frameConfig == nil or frameConfig.width <= 0 or frameConfig.height <= 0:
    return false

  if payload{"width"}.getInt(0) == frameConfig.width and payload{"height"}.getInt(0) == frameConfig.height:
    return false

  payload["width"] = %frameConfig.width
  payload["height"] = %frameConfig.height
  true

proc writeFrameConfigDimensions*(configPath: string, frameConfig: FrameConfig): bool =
  if frameConfig == nil or frameConfig.width <= 0 or frameConfig.height <= 0:
    setupLog("FrameOS setup: frame config: dimensions not persisted; invalid detected dimensions")
    return false

  let path = getConfigFilename(configPath)
  if path.len == 0 or not fileExists(path):
    setupLog("FrameOS setup: frame config: dimensions not persisted; config file not found")
    return false

  var payload = readJsonFile(path)
  if payload == nil or payload.kind != JObject:
    setupLog("FrameOS setup: frame config: dimensions not persisted; config file is not a JSON object")
    return false

  if not updateFrameConfigDimensions(payload, frameConfig):
    setupLog("FrameOS setup: frame config: dimensions already " & $frameConfig.width & "x" & $frameConfig.height)
    return false

  setupLog("FrameOS setup: frame config: updating " & path & " dimensions to " &
    $frameConfig.width & "x" & $frameConfig.height)
  writePrivilegedFile(path, pretty(payload, indent = 4) & "\n", private = true)
  true

proc setupFrameOS*(configPath = ""): SetupResult =
  setupLog("FrameOS setup: starting")
  let frameOS = FrameOS(frameConfig: loadConfig(configPath))
  setupLog("FrameOS setup: target " & frameOS.frameConfig.device & " (" & frameOS.frameConfig.mode & ")")
  if frameOS.frameConfig.mode == "rpios":
    addSetupResult(result, runSetupStep("app apt packages", proc(): SetupResult = setupAppAptPackages()))
    addSetupResult(result, runSetupStep("samba mounts", proc(): SetupResult = setupSambaMounts(frameOS.frameConfig.mountpoints)))
  else:
    setupLog("FrameOS setup: app apt packages: skipped for mode " & frameOS.frameConfig.mode)
    setupLog("FrameOS setup: samba mounts: skipped for mode " & frameOS.frameConfig.mode)
  if frameOS.frameConfig.mode in ["buildroot", "rpios"]:
    addSetupResult(result, runSetupStep("timezone", proc(): SetupResult = setupTimezone(frameOS.frameConfig.timeZone)))
  setupLog("FrameOS setup: driver setup: starting")
  addSetupResult(result, runSetupStep("HDMI panel", proc(): SetupResult = setupHdmiPanel(frameOS.frameConfig.device)))
  addSetupResult(result, drivers.setup(frameOS))
  setupLog("FrameOS setup: driver setup: complete")
  addSetupResult(result, runSetupStep("frame config dimensions", proc(): SetupResult =
    discard writeFrameConfigDimensions(configPath, frameOS.frameConfig)
    setupOk()
  ))
  addSetupResult(result, runSetupStep("systemd services", proc(): SetupResult = setupSystemdServices(frameOS)))
  # When setup runs as a child of FrameOS Remote (deploys over the remote websocket),
  # live-applying network/systemd changes can drop the very connection the
  # deploy is running on. Write the configs but defer their activation.
  let liveApply = not runningUnderFrameosRemote()
  if not liveApply:
    setupLog("FrameOS setup: running inside frameos-remote.service; deferring live system changes " &
      "to keep the remote connection alive")
  addSetupResult(result, runSetupStep("system hardening", proc(): SetupResult = setupSystemHardening(liveApply)))
  if frameOS.frameConfig.mode == "buildroot":
    # Retrofits for frames flashed from base images that predate the rootfs
    # fixes: DNSSEC validation off (Buildroot's resolved default breaks all
    # DNS behind many consumer routers) and no phantom failed network.service
    # on boards without eth0, and dropbear's host key on the persistent
    # partition (the rootfs is read-only, so `-R` could never write one).
    # New images ship all three in the rootfs, making these steps no-ops
    # there.
    addSetupResult(result, runSetupStep("resolved DNSSEC off", proc(): SetupResult = setupResolvedDnssec(liveApply)))
    addSetupResult(result, runSetupStep("network.service eth0 guard",
      proc(): SetupResult = setupNetworkServiceEth0Guard(liveApply)))
    addSetupResult(result, runSetupStep("dropbear host key",
      proc(): SetupResult = setupDropbearHostKey(liveApply)))
    addSetupResult(result, runSetupStep("persistent state mounts",
      proc(): SetupResult = setupPersistentStateMounts(liveApply)))
  addSetupResult(result, runSetupStep("release activation", proc(): SetupResult = setupReleaseActivation()))
  # Every upgrade and deploy that lands here added a release; keep the ones a
  # rollback needs and room for the next upgrade (release_space.nim). A no-op
  # outside an installed /srv/frameos layout.
  addSetupResult(result, runSetupStep("old releases", proc(): SetupResult =
    discard pruneReleases(frameosInstallDir(), frameosRemoteInstallDir(),
      log = proc(message: string) = setupLog(message))
    setupOk()
  ))
  if frameOS.frameConfig.mode == "buildroot":
    # Last, after everything above may have created root-owned files under
    # /srv/frameos: the runtime user must own its state before it restarts.
    addSetupResult(result, runSetupStep("privilege separation ownership", proc(): SetupResult =
      applyBuildrootOwnership(buildrootServiceUserForSetup(frameOS))
      setupOk()
    ))
  if result.rebootRequired:
    setupLog("FrameOS setup: reboot required")
  setupLog("FrameOS setup: complete")

proc setupFrameOSDrivers*(configPath = ""): SetupResult =
  setupLog("FrameOS setup: driver setup: starting")
  let frameOS = FrameOS(frameConfig: loadConfig(configPath))
  setupLog("FrameOS setup: target " & frameOS.frameConfig.device & " (" & frameOS.frameConfig.mode & ")")
  addSetupResult(result, runSetupStep("HDMI panel", proc(): SetupResult = setupHdmiPanel(frameOS.frameConfig.device)))
  addSetupResult(result, drivers.setup(frameOS))
  addSetupResult(result, runSetupStep("frame config dimensions", proc(): SetupResult =
    discard writeFrameConfigDimensions(configPath, frameOS.frameConfig)
    setupOk()
  ))
  if frameOS.frameConfig.mode == "buildroot" and runningAsRoot():
    applyBuildrootOwnership(buildrootServiceUserForSetup(frameOS))
  if result.rebootRequired:
    setupLog("FrameOS setup: driver setup: reboot required")
  setupLog("FrameOS setup: driver setup: complete")

proc scheduleSetupRebootIfRequired*(setupResult: SetupResult, reason = "FrameOS setup", delaySeconds = 2): bool =
  if not setupResult.rebootRequired:
    return false
  setupLog(reason & ": reboot required; scheduling reboot")
  scheduleSystemReboot(delaySeconds)
  true

proc setupPayloadHandoffUser*(mode, installedUser: string): string =
  ## Who the files `writeSetupReleasePayload` writes belong to afterwards:
  ## the unprivileged Buildroot runtime the unit was installed for, or
  ## nobody ("" — root keeps them) everywhere else. Only Buildroot separates
  ## the runtime from root under /srv/frameos (docs/buildroot-privileges.md);
  ## an rpios frame's `User=pi` must not trigger the Buildroot layout sweep.
  if mode == "buildroot" and installedUser.len > 0 and installedUser != "root":
    installedUser
  else:
    ""

proc writeSetupReleasePayload*(
  configPath: string,
  frameosCurrentDir = "/srv/frameos/current",
  remoteCurrentDir = "/srv/frameos/remote/current",
) =
  if configPath.len == 0:
    return

  let payload = readJsonFile(configPath)
  let frameJson = pretty(payload, indent = 4) & "\n"
  # frame.json carries the API key, the admin password and every service
  # token: never world-readable.
  writePrivateFile(frameosCurrentDir / "frame.json", frameJson)
  if dirExists(remoteCurrentDir):
    writePrivateFile(remoteCurrentDir / "frame.json", frameJson)

  writeFile(frameosCurrentDir / "scenes.json.gz", compress(pretty(setupExportScenes(payload), indent = 4) & "\n", dataFormat = dfGzip))

  # This runs as root AFTER setupFrameOS's "privilege separation ownership"
  # step, so the frame.json it just replaced is root's, 0600 — and a
  # Buildroot runtime installed as `frameos` could not open it: a card
  # personalised from a setup blob booted into "FrameOS fatal: cannot open:
  # ./frame.json" on every boot, blank panel, no logs (HyperPixel 2r native
  # first-boot bench, 2026-09-12). Hand the payload to the user the unit was
  # just installed for; the sweep is idempotent and touches nothing else.
  let handoffUser = setupPayloadHandoffUser(payload{"mode"}.getStr(""), installedServiceUser())
  if handoffUser.len > 0:
    applyBuildrootOwnership(handoffUser, parentDir(frameosCurrentDir))
