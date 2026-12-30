import std/[os, sequtils, strutils, times]
import ../device_setup
import ../../drivers/inkyPython/inkyPython as inkyPythonDriver
import ../../drivers/noSpi/noSpi as noSpiDriver
import ../../drivers/spi/spi as spiDriver

block test_a_test_binary_runs_no_setup_command_unless_its_test_says_so:
  # With no runner set, a setup command in a test binary used to be run for
  # real, `sudo -n timedatectl set-timezone` among them.
  let marker = getTempDir() / ("frameos-setup-command-ran-" & $getCurrentProcessId())
  removeFile(marker)
  try:
    let refused = runSetupCommand("touch " & shellQuote(marker), raiseOnError = false)
    doAssert refused.exitCode != 0
    doAssert not fileExists(marker)
    doAssertRaises(OSError):
      discard runSetupCommand("touch " & shellQuote(marker))
    # No `&`: the shell is waited for, so the file would be there by now.
    runSetupCommandDetached("touch " & shellQuote(marker))
    doAssert not fileExists(marker)

    # A runner a test set is asked, and letting go of it refuses again.
    var asked: seq[string] = @[]
    setSetupCommandRunnerForTest(proc(command: string): SetupCommandResult =
      asked.add(command)
      ("", 0)
    )
    doAssert runSetupCommand("touch " & shellQuote(marker)).exitCode == 0
    doAssert asked.len == 1
    resetSetupCommandRunnerForTest()
    doAssert runSetupCommand("touch " & shellQuote(marker), raiseOnError = false).exitCode != 0
    doAssert not fileExists(marker)

    # A test about a real command asks for it.
    runSetupCommandsForRealInTest(true)
    doAssert runSetupCommand("touch " & shellQuote(marker)).exitCode == 0
    doAssert fileExists(marker)
    removeFile(marker)
    runSetupCommandDetached("touch " & shellQuote(marker))
    doAssert fileExists(marker)
  finally:
    runSetupCommandsForRealInTest(false)
    resetSetupCommandRunnerForTest()
    removeFile(marker)

block test_retrying_setup_command_succeeds_after_a_transient_failure:
  var commands: seq[string] = @[]
  setSetupCommandRunnerForTest(proc(command: string): SetupCommandResult =
    commands.add(command)
    # -1 is what runShellCapture reports for a timeout or a spawn failure.
    if commands.len == 1: ("", -1) else: ("", 0)
  )
  try:
    let res = runSetupCommandRetrying("systemctl daemon-reload", attempts = 3, pauseMs = 0)
    doAssert res.exitCode == 0
    doAssert commands == @["systemctl daemon-reload", "systemctl daemon-reload"]
  finally:
    resetSetupCommandRunnerForTest()

block test_retrying_setup_command_stops_at_the_first_success:
  var calls = 0
  setSetupCommandRunnerForTest(proc(command: string): SetupCommandResult =
    inc calls
    ("", 0)
  )
  try:
    doAssert runSetupCommandRetrying("systemctl enable frameos.service", attempts = 3, pauseMs = 0).exitCode == 0
    doAssert calls == 1
  finally:
    resetSetupCommandRunnerForTest()

block test_retrying_setup_command_raises_after_the_last_attempt:
  var calls = 0
  setSetupCommandRunnerForTest(proc(command: string): SetupCommandResult =
    inc calls
    ("", 1)
  )
  try:
    var raised = ""
    try:
      discard runSetupCommandRetrying("systemctl daemon-reload", attempts = 3, pauseMs = 0)
    except OSError as e:
      raised = e.msg
    doAssert calls == 3
    doAssert raised.contains("after 3 attempts"), raised
    doAssert raised.contains("systemctl daemon-reload"), raised
  finally:
    resetSetupCommandRunnerForTest()

block test_boot_config_adds_and_removes_lines:
  let applied = applyBootConfigLines(
    "dtparam=spi=on\nkeep=1\n",
    @["dtoverlay=spi0-0cs", "#dtparam=spi=on"],
  )
  doAssert applied.changed
  doAssert applied.content.contains("keep=1\n")
  doAssert applied.content.contains("dtoverlay=spi0-0cs\n")
  doAssert not applied.content.contains("dtparam=spi=on")

block test_boot_config_is_idempotent:
  let applied = applyBootConfigLines("dtoverlay=spi0-0cs\n", @["dtoverlay=spi0-0cs"])
  doAssert not applied.changed
  doAssert applied.content == "dtoverlay=spi0-0cs\n"

block test_boot_config_path_prefers_configured_path:
  doAssert chooseBootConfigPath("/tmp/frameos-boot-config.txt", "/boot/config.txt", "/boot/firmware/config.txt") ==
    "/tmp/frameos-boot-config.txt"

block test_boot_config_path_prefers_buildroot_active_boot_config:
  let root = getTempDir() / ("frameos-test-boot-root-" & $epochTime().int64)
  let bootConfigPath = root / "boot" / "config.txt"
  let firmwareConfigPath = root / "boot" / "firmware" / "config.txt"
  createDir(parentDir(bootConfigPath))
  createDir(parentDir(firmwareConfigPath))
  try:
    writeFile(bootConfigPath, "kernel=Image\narm_64bit=1\n")
    writeFile(firmwareConfigPath, "dtoverlay=spi0-0cs\n")
    doAssert chooseBootConfigPath("", bootConfigPath, firmwareConfigPath) == bootConfigPath
  finally:
    if dirExists(root):
      removeDir(root)

block test_boot_config_path_prefers_firmware_config_for_rpios:
  let root = getTempDir() / ("frameos-test-firmware-root-" & $epochTime().int64)
  let bootConfigPath = root / "boot" / "config.txt"
  let firmwareConfigPath = root / "boot" / "firmware" / "config.txt"
  createDir(parentDir(bootConfigPath))
  createDir(parentDir(firmwareConfigPath))
  try:
    writeFile(bootConfigPath, "disable_overscan=1\n")
    writeFile(firmwareConfigPath, "dtoverlay=spi0-0cs\n")
    doAssert chooseBootConfigPath("", bootConfigPath, firmwareConfigPath) == firmwareConfigPath
  finally:
    if dirExists(root):
      removeDir(root)

block test_setup_boot_config_writes_local_file:
  let path = getTempDir() / ("frameos-test-boot-config-" & $epochTime().int64 & ".txt")
  writeFile(path, "existing=1\n")
  try:
    let setupResult = setupBootConfig(@["dtoverlay=spi0-0cs"], path)
    let content = readFile(path)
    doAssert setupResult.rebootRequired
    doAssert content.contains("existing=1\n")
    doAssert content.contains("dtoverlay=spi0-0cs\n")
  finally:
    if fileExists(path):
      removeFile(path)

block test_write_privileged_file_skips_unchanged_file:
  let path = getTempDir() / ("frameos-test-privileged-skip-" & $epochTime().int64 & ".txt")
  writeFile(path, "existing\n")
  var commands: seq[string] = @[]
  setSetupCommandRunnerForTest(proc(command: string): SetupCommandResult =
    commands.add(command)
    ("", 0)
  )
  try:
    writePrivilegedFile(path, "existing\n")
    doAssert readFile(path) == "existing\n"
    doAssert commands.len == 0
  finally:
    resetSetupCommandRunnerForTest()
    if fileExists(path):
      removeFile(path)

block test_write_privileged_file_falls_back_after_direct_write_failure:
  let path = getTempDir() / ("frameos-test-missing-parent-" & $epochTime().int64) / "target.txt"
  var commands: seq[string] = @[]
  setSetupCommandRunnerForTest(proc(command: string): SetupCommandResult =
    commands.add(command)
    ("", 0)
  )
  try:
    writePrivilegedFile(path, "content\n")
    doAssert commands.len == 1
    doAssert commands[0].contains("install -m 644")
    doAssert commands[0].contains(shellQuote(path))
  finally:
    resetSetupCommandRunnerForTest()

block test_write_privileged_file_private_is_owner_only:
  let path = getTempDir() / ("frameos-test-privileged-private-" & $epochTime().int64 & ".credentials")
  # Pre-existing and world-readable, as a plain writeFile would have left it.
  writeFile(path, "username=old\n")
  setFilePermissions(path, {fpUserRead, fpUserWrite, fpGroupRead, fpOthersRead})
  setSetupCommandRunnerForTest(proc(command: string): SetupCommandResult = ("", 0))
  try:
    writePrivilegedFile(path, "username=u\npassword=p\n", private = true)
    doAssert readFile(path) == "username=u\npassword=p\n"
    doAssert getFilePermissions(path) == {fpUserRead, fpUserWrite}
  finally:
    resetSetupCommandRunnerForTest()
    if fileExists(path):
      removeFile(path)

block test_write_privileged_file_private_fallback_installs_0600:
  let path = getTempDir() / ("frameos-test-missing-parent-private-" & $epochTime().int64) / "mount-1.credentials"
  var commands: seq[string] = @[]
  setSetupCommandRunnerForTest(proc(command: string): SetupCommandResult =
    commands.add(command)
    ("", 0)
  )
  try:
    writePrivilegedFile(path, "password=p\n", private = true)
    doAssert commands.len == 1
    doAssert commands[0].contains("install -m 0600")
  finally:
    resetSetupCommandRunnerForTest()

block test_schedule_system_reboot_detaches_and_falls_back:
  # The reboot has to outlive the process asking for it (setup and the upgrade
  # both reboot the device out from under themselves), and `systemctl` is not
  # the only init a frame can run.
  var commands: seq[string] = @[]
  setSetupCommandRunnerForTest(proc(command: string): SetupCommandResult =
    commands.add(command)
    ("", 0)
  )
  try:
    scheduleSystemReboot(7)
    doAssert commands.len == 1
    doAssert commands[0].contains("sleep 7")
    doAssert commands[0].contains("systemctl reboot || reboot")
    doAssert commands[0].endsWith("&'")
  finally:
    resetSetupCommandRunnerForTest()

block test_setup_spi_enables_when_raspi_config_reports_disabled:
  var commands: seq[string] = @[]
  setSetupCommandRunnerForTest(proc(command: string): SetupCommandResult =
    commands.add(command)
    if command.contains("command -v"):
      return ("", 0)
    if command.contains("get_spi"):
      return ("", 0)
    return ("", 0)
  )
  try:
    let setupResult = spiDriver.setup()
    doAssert setupResult.rebootRequired
    doAssert commands.anyIt(it.contains("raspi-config nonint get_spi"))
    doAssert commands.anyIt(it.contains("raspi-config nonint do_spi 0"))
  finally:
    resetSetupCommandRunnerForTest()

block test_setup_nospi_disables_when_raspi_config_reports_enabled:
  var commands: seq[string] = @[]
  setSetupCommandRunnerForTest(proc(command: string): SetupCommandResult =
    commands.add(command)
    if command.contains("command -v"):
      return ("", 0)
    if command.contains("get_spi"):
      return ("", 0)
    return ("", 0)
  )
  try:
    let setupResult = noSpiDriver.setup()
    doAssert setupResult.rebootRequired
    doAssert commands.anyIt(it.contains("raspi-config nonint get_spi"))
    doAssert commands.anyIt(it.contains("raspi-config nonint do_spi 1"))
  finally:
    resetSetupCommandRunnerForTest()

block test_setup_spi_uses_boot_config_fallback_when_raspi_config_missing:
  let path = getTempDir() / ("frameos-test-spi-boot-config-" & $epochTime().int64 & ".txt")
  let previousBootConfig = getEnv("FRAMEOS_BOOT_CONFIG")
  putEnv("FRAMEOS_BOOT_CONFIG", path)
  var commands: seq[string] = @[]
  setSetupCommandRunnerForTest(proc(command: string): SetupCommandResult =
    commands.add(command)
    if command.contains("command -v"):
      return ("", 1)
    return ("", 0)
  )
  try:
    let setupResult = spiDriver.setup()
    let content = if fileExists(path): readFile(path) else: ""
    doAssert setupResult.rebootRequired
    doAssert content.contains("dtparam=spi=on\n")
    doAssert commands.anyIt(it.contains("command -v"))
    doAssert not commands.anyIt(it.contains("raspi-config nonint do_spi"))
  finally:
    resetSetupCommandRunnerForTest()
    if previousBootConfig.len > 0:
      putEnv("FRAMEOS_BOOT_CONFIG", previousBootConfig)
    else:
      delEnv("FRAMEOS_BOOT_CONFIG")
    if fileExists(path):
      removeFile(path)

block test_setup_nospi_uses_boot_config_fallback_when_raspi_config_missing:
  let path = getTempDir() / ("frameos-test-nospi-boot-config-" & $epochTime().int64 & ".txt")
  let previousBootConfig = getEnv("FRAMEOS_BOOT_CONFIG")
  putEnv("FRAMEOS_BOOT_CONFIG", path)
  writeFile(path, "dtparam=spi=on\nkeep=1\n")
  var commands: seq[string] = @[]
  setSetupCommandRunnerForTest(proc(command: string): SetupCommandResult =
    commands.add(command)
    if command.contains("command -v"):
      return ("", 1)
    return ("", 0)
  )
  try:
    let setupResult = noSpiDriver.setup()
    let content = readFile(path)
    doAssert setupResult.rebootRequired
    doAssert not content.contains("dtparam=spi=on")
    doAssert content.contains("keep=1\n")
    doAssert commands.anyIt(it.contains("command -v"))
    doAssert not commands.anyIt(it.contains("raspi-config nonint do_spi"))
  finally:
    resetSetupCommandRunnerForTest()
    if previousBootConfig.len > 0:
      putEnv("FRAMEOS_BOOT_CONFIG", previousBootConfig)
    else:
      delEnv("FRAMEOS_BOOT_CONFIG")
    if fileExists(path):
      removeFile(path)

block test_setup_inky_python_vendor_driver:
  var commands: seq[string] = @[]
  setSetupCommandRunnerForTest(proc(command: string): SetupCommandResult =
    commands.add(command)
    return ("", 0)
  )
  try:
    let setupResult = inkyPythonDriver.setup()
    doAssert not setupResult.rebootRequired
    doAssert commands.len == 1
    doAssert commands[0].contains("cd '/srv/frameos/vendor/inkyPython'")
    doAssert commands[0].contains("python3 -m venv env")
    doAssert commands[0].contains("env/bin/pip3 install -r requirements.txt")
    doAssert commands[0].contains("requirements unchanged; reusing env")
  finally:
    resetSetupCommandRunnerForTest()
