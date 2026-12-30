import chrono
import json
import locks
import os
import system
import strutils
import tables
import pixie/inflatestream
import assets/tz_aliases

# The POSIX rule an ESP32 hands newlib is C (fos_tz_rule.c): `posixTzRule`
# below finds the changes it is made from. Only an ESP32 asks for one, so
# only its build and the tests have the proc, and only they link the C.
const hasPosixRule = defined(frameosEmbedded) or defined(testing)

when hasPosixRule:
  const libDir = currentSourcePath().rsplit({'/', '\\'}, 1)[0]
  {.passC: "-I" & libDir.}
  {.compile: "fos_tz_rule.c".} # the firmware's CMake has it of its own (components/frameos_nim)

  const RuleMax = 64 # FOS_TZ_RULE_MAX
  {.emit: "/*INCLUDESECTION*/\n#include \"fos_tz_rule.h\"\n_Static_assert(FOS_TZ_RULE_MAX == 64, \"lib/tz.nim and lib/fos_tz_rule.h say different things\");\n".}

  type TzChange {.importc: "fos_tz_change_t", header: "fos_tz_rule.h", bycopy.} = object
    start: cdouble
    name: cstring
    nameLen {.importc: "name_len".}: int
    offset: int32

  proc fos_tz_posix_rule(changes: ptr TzChange, count: cint, rule: ptr char) {.
    importc, header: "fos_tz_rule.h", cdecl, gcsafe, raises: [].}

var timeZoneDataLoaded = false
var timeZoneAliasDataLoaded = false
var timeZoneDataLoadedFromOverride = false
var timeZoneAliases: Table[string, string]
var timeZoneDataLock: Lock
initLock(timeZoneDataLock)

const TimeZoneStateFolder = "state" / "tz"

proc timeZoneDataPath*(): string =
  TimeZoneStateFolder / "tzdata.json"

proc timeZoneHashPath*(): string =
  TimeZoneStateFolder / "tzdata.sha256"

proc timeZoneEtagPath*(): string =
  TimeZoneStateFolder / "tzdata.etag"

proc loadedTimeZoneDataSource*(): string =
  if timeZoneDataLoadedFromOverride:
    "override"
  elif timeZoneDataLoaded:
    "embedded"
  else:
    ""

proc loadTzDataJson(tzData: string) =
  ## chrono's `loadTzData`, read field by field: its `json.to` was the only
  ## user of std/json's typed reader, 3 KB of generic code on an ESP32 for
  ## two small types. Missing keys raise as they did.
  let parsed = parseJson(tzData)
  var zones: seq[TimeZone]
  for node in parsed["timezones"]:
    zones.add TimeZone(id: node["id"].getInt().int16, name: node["name"].getStr())
  var changes: seq[DstChange]
  for node in parsed["dstChanges"]:
    changes.add DstChange(
      tzId: node["tzId"].getInt().int16,
      name: node["name"].getStr(),
      start: node["start"].getFloat(),
      offset: node["offset"].getFloat().int32) # a whole number, whichever way it was written
  tzs = move zones
  dstChanges = move changes

proc loadTimeZoneData*(tzData: string, fromOverride = false) {.gcsafe.} =
  withLock timeZoneDataLock:
    {.cast(gcsafe).}:
      loadTzDataJson(tzData)
    timeZoneDataLoaded = true
    timeZoneDataLoadedFromOverride = fromOverride

proc loadTimeZoneDataFile*(path: string) =
  loadTimeZoneData(readFile(path), fromOverride = true)

proc initTimeZone*() =
  let overridePath = timeZoneDataPath()
  if fileExists(overridePath) and not timeZoneDataLoadedFromOverride:
    try:
      loadTimeZoneDataFile(overridePath)
      return
    except CatchableError as e:
      echo "FrameOS warning: failed to load timezone data override " & overridePath & ": " & e.msg

  if timeZoneDataLoaded:
    return
  when defined(frameosEmbedded):
    # The full tzdata.json is ~1.4MB — too big for the 3MB OTA app partitions
    # next to QuickJS and pixie. The embedded build runs in UTC; an override
    # file can still be loaded from /state/tz/tzdata.json above. (Baking the
    # frame's own zone at firmware build time is a follow-up.)
    timeZoneDataLoaded = true
  else:
    # TODO: allow users to only load the timezones and years that matter
    const tzData = staticRead("../../assets/compiled/tz/tzdata.json")
    loadTimeZoneData(tzData)

proc initTimeZoneAliases() =
  if timeZoneAliasDataLoaded:
    return
  # assets/compiled/tz/timezone_aliases.json, raw-deflated by prepare_assets:
  # 2.5 KB in the image instead of 8.6 KB.
  let aliases = parseJson(uncompressDeflate(
    cast[pointer](timeZoneAliasesDeflated.cstring), timeZoneAliasesDeflated.len))
  if aliases.kind == JObject:
    for alias, target in aliases:
      if target.kind == JString:
        timeZoneAliases[alias] = target.getStr()
  timeZoneAliasDataLoaded = true

proc canonicalTimeZone*(timeZone: string): string =
  result = timeZone.strip()
  if result.len == 0:
    return
  initTimeZoneAliases()
  if timeZoneAliases.hasKey(result):
    result = timeZoneAliases[result]


proc detectSystemTimeZone*(): string =
  ## Returns e.g. "Europe/Brussels"; never raises.
  when not defined(frameosEmbedded):
    # The ESP32's VFS has no symlinks: its readlink is EINVAL for every path
    # (frameos_nim_glue.c), so expandSymlink raised there every time.
    const zoneinfoPrefixes = [
      "/usr/share/zoneinfo/",
      "/etc/zoneinfo/",
      "/var/db/timezone/zoneinfo/"
    ]
    const relativeZoneinfoPrefixes = [
      "usr/share/zoneinfo/",
      "etc/zoneinfo/",
      "var/db/timezone/zoneinfo/"
    ]
    try:
      # Works whenever /etc/localtime is a symlink (systemd-managed distros)
      let tgt = expandSymlink("/etc/localtime")
      for prefix in zoneinfoPrefixes:
        if tgt.startsWith(prefix):
          result = tgt[prefix.len .. ^1] # strip the prefix
          break
      if result.len == 0:
        for prefix in relativeZoneinfoPrefixes:
          let index = tgt.find(prefix)
          if index >= 0:
            result = tgt[index + prefix.len .. ^1]
            break

      if result.len == 0:
        echo "Unknown timezone path: " & tgt
    except OSError: discard

  # Debian/Raspberry-Pi fallback: /etc/timezone is a plain text copy
  if result.len == 0 and fileExists("/etc/timezone"):
    result = readFile("/etc/timezone").strip()

  # Last-ditch: stay explicit
  if result.len == 0:
    return "UTC"

  let lc = result.toLowerAscii()
  if lc in ["etc/utc", "utc", "uct", "universal", "zulu", "z"]:
    return "UTC"

  result = canonicalTimeZone(result)
  initTimeZone()
  # check if result is a valid timezone
  if not valid(findTimeZone(result)):
    echo "FrameOS warning: timezone not recognized, using UTC instead of ", result
    return "UTC"


# ---------------------------------------------------------------------------
# Per-zone slices (ESP32). The full tzdata.json is ~1.4 MB; a board with one
# zone needs that zone's transitions from last year onward — about 1.5 KB in
# the same {"timezones","dstChanges"} shape, so chrono loads it unchanged.
# Producers: ../tz (dist/zone/<Zone>.json), the backend (embedded settings
# poll + baked firmware default) and the cloud (set_settings timezone_data).
# The C side (fos_tz.c) keeps the slice in /state/tz.json and installs the
# POSIX rule derived here so newlib, QuickJS Date and the schedule agree with
# chrono.

proc loadTimeZoneSlice*(sliceJson: string): bool {.gcsafe.} =
  ## Loads a per-zone slice into chrono. False (and the old data kept) when
  ## the payload is not a slice.
  try:
    let parsed = parseJson(sliceJson)
    if parsed.kind != JObject or not parsed.hasKey("timezones") or not parsed.hasKey("dstChanges") or
        parsed["timezones"].kind != JArray or parsed["dstChanges"].kind != JArray or
        parsed["timezones"].len == 0:
      return false
    loadTimeZoneData(sliceJson, fromOverride = true)
    true
  except CatchableError:
    false

proc utcOffsetSeconds*(timeZone: string, epoch: float): int =
  ## The zone's UTC offset (seconds east, DST folded in) at `epoch` from the
  ## loaded chrono data; 0 for UTC and for zones that are not loaded. The
  ## wasm preview routes QuickJS's Date through this so JS clocks follow the
  ## frame's zone like the Nim side does.
  let name = canonicalTimeZone(timeZone)
  if name.len == 0 or name.toLowerAscii() in ["utc", "etc/utc", "uct", "universal", "zulu", "z"]:
    return 0
  initTimeZone()
  let tz = findTimeZone(name)
  if not tz.valid:
    return 0
  result = 0
  for change in findDstChanges(tz):
    if change.start > epoch:
      break
    result = change.offset.int

when hasPosixRule:
  proc posixTzRule*(timeZone: string, nowEpoch: float): string =
    ## The POSIX TZ rule matching the loaded chrono data at `nowEpoch`:
    ## "STD-1DST,Mm.w.d,Mm.w.d" when the zone alternates over the coming year,
    ## plain "STD-1" otherwise. Empty when the zone is not loaded or its
    ## changes give no rule. Valid until the rule itself changes — the next
    ## slice refresh replaces it.
    ##
    ## The rule itself is C (fos_tz_rule.c): what is found here is the change
    ## in force, the last one that is not after `nowEpoch` before the first
    ## that is, and the two after it.
    let tz = findTimeZone(timeZone)
    if tz.valid:
      var kept: array[3, DstChange]
      var count = 0
      var inForce = false
      for change in findDstChanges(tz):
        if not inForce:
          if change.start > nowEpoch:
            inForce = true # the one kept, or this one where none was before it
          else:
            count = 0
        if count < kept.len:
          kept[count] = change
          inc count
      var changes {.noinit.}: array[3, TzChange]
      for i in 0 ..< count:
        changes[i] = TzChange(start: kept[i].start, name: kept[i].name.cstring, nameLen: kept[i].name.len,
          offset: kept[i].offset)
      var rule {.noinit.}: array[RuleMax, char]
      fos_tz_posix_rule(addr changes[0], count.cint, addr rule[0])
      result = $cast[cstring](addr rule[0])
