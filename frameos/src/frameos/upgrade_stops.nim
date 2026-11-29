## Required upgrade stops (docs/upgrade-stops.md): releases nothing may be
## upgraded past without having run them first.
##
## The table is docs/upgrade-stops.json, generated into upgrade_stops_gen.nim:
## what this runtime knew when it was built. A frame updating itself picks a
## release newer than itself, so frameos/upgrade.nim also reads the latest
## release's `upgrade-stops.json` asset and merges it in: a stop declared
## after this runtime was built still holds it.
##
## The rules are pinned by docs/upgrade-stops-fixtures.json, which the backend
## (app/utils/upgrade_stops.py) and the SPA/cloud
## (frontend/src/utils/upgradeStops.ts) replay too.

import std/[algorithm, json, sequtils, sets, strutils]

import frameos/upgrade_stops_gen
export upgrade_stops_gen.UpgradeStopComponents

type
  UpgradeStop* = object
    version*: string
    components*: seq[string]
    reason*: string

const UpgradeStopsAssetName* = "upgrade-stops.json"

proc normalizeStopVersion*(value: string): string =
  ## "v2026.9.3+ced9" -> "2026.9.3"; "" for anything that is not dotted
  ## numbers (a developer's build, "unknown", "dev").
  var cleaned = value.strip()
  if cleaned.startsWith("v"):
    cleaned = cleaned[1 .. ^1]
  let plus = cleaned.find('+')
  if plus >= 0:
    cleaned = cleaned[0 ..< plus]
  if cleaned.len == 0:
    return ""
  var parts: seq[string]
  for part in cleaned.split('.'):
    if part.len == 0 or not part.allCharsInSet(Digits) or part.len > 9:
      return ""
    parts.add($parseInt(part))
  parts.join(".")

proc versionKey(version: string): seq[int] =
  for part in version.split('.'):
    result.add(parseInt(part))
  while result.len < 3:
    result.add(0)

proc compareStopVersions*(left, right: string): int =
  ## Both normalized (normalizeStopVersion), never "".
  let a = versionKey(left)
  let b = versionKey(right)
  for i in 0 ..< max(a.len, b.len):
    let x = if i < a.len: a[i] else: 0
    let y = if i < b.len: b[i] else: 0
    if x < y: return -1
    if x > y: return 1
  0

proc mergeUpgradeStops*(first, second: openArray[UpgradeStop]): seq[UpgradeStop] =
  ## Both tables in one, by version, oldest first: a version in both gets the
  ## components of both and the first's reason (the second's when the first
  ## has none).
  for stop in @first & @second:
    var found = false
    for known in result.mitems:
      if known.version == stop.version:
        found = true
        var names = known.components.toHashSet()
        for name in stop.components:
          names.incl(name)
        known.components = names.toSeq().sorted()
        if known.reason.len == 0:
          known.reason = stop.reason
        break
    if not found:
      result.add(UpgradeStop(
        version: stop.version,
        components: stop.components.toHashSet().toSeq().sorted(),
        reason: stop.reason,
      ))
  result.sort(proc(a, b: UpgradeStop): int = compareStopVersions(a.version, b.version))

proc parseUpgradeStops*(document: JsonNode): seq[UpgradeStop] =
  ## The stops of an upgrade-stops.json document, normalized and oldest first.
  ## What is not a stop is left out, never an error: the document may come
  ## from a newer release than this runtime.
  if document == nil or document.kind != JObject:
    return @[]
  let raw = document{"stops"}
  if raw == nil or raw.kind != JArray:
    return @[]
  var stops: seq[UpgradeStop]
  for entry in raw.items:
    if entry.kind != JObject:
      continue
    let versionNode = entry{"version"}
    let componentsNode = entry{"components"}
    if versionNode == nil or versionNode.kind != JString or componentsNode == nil or componentsNode.kind != JArray:
      continue
    let version = normalizeStopVersion(versionNode.getStr())
    if version.len == 0:
      continue
    var names: seq[string]
    for name in componentsNode.items:
      if name.kind == JString and name.getStr().len > 0:
        names.add(name.getStr())
    if names.len == 0:
      continue
    let reasonNode = entry{"reason"}
    let reason = if reasonNode != nil and reasonNode.kind == JString: reasonNode.getStr() else: ""
    stops.add(UpgradeStop(version: version, components: names, reason: reason))
  mergeUpgradeStops(stops, [])

proc compiledUpgradeStops*(): seq[UpgradeStop] =
  parseUpgradeStops(parseJson(CompiledUpgradeStopsJson))

proc upgradeStopsBetween*(current, target, component: string, stops: openArray[UpgradeStop]): seq[UpgradeStop] =
  ## The stops of `component` strictly between `current` and `target`, oldest
  ## first: each must run before the next, and the last before `target`.
  ## None when either is no release number, or it is no upgrade.
  let currentVersion = normalizeStopVersion(current)
  let targetVersion = normalizeStopVersion(target)
  if currentVersion.len == 0 or targetVersion.len == 0:
    return @[]
  if compareStopVersions(targetVersion, currentVersion) <= 0:
    return @[]
  for stop in mergeUpgradeStops(stops, []):
    if component in stop.components and
        compareStopVersions(currentVersion, stop.version) < 0 and
        compareStopVersions(stop.version, targetVersion) < 0:
      result.add(stop)

proc nextUpgradeVersion*(current, target, component: string, stops: openArray[UpgradeStop]): string =
  ## The release to install next on the way from `current` to `target`: the
  ## oldest stop between them, else `target` itself, as given.
  let between = upgradeStopsBetween(current, target, component, stops)
  if between.len > 0: between[0].version else: target

proc upgradeStopsJson*(stops: openArray[UpgradeStop]): JsonNode =
  ## The stops as an API reports them: `[{version, reason}]`.
  result = newJArray()
  for stop in stops:
    result.add(%*{"version": stop.version, "reason": stop.reason})
