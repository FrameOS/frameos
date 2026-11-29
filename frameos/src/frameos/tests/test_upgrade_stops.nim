import std/[json, os, sequtils]
import ../upgrade_stops

# The Nim runner of docs/upgrade-stops-fixtures.json (docs/upgrade-stops.md).
# The backend (app/utils/tests/test_upgrade_stops.py) and the SPA/cloud
# (shared-spa/upgrade-stops-fixtures.test.ts) replay the same cases.

const repoRoot = currentSourcePath().parentDir / ".." / ".." / ".." / ".."
let fixtures = parseFile(repoRoot / "docs" / "upgrade-stops-fixtures.json")
let contract = parseFile(repoRoot / "docs" / "upgrade-stops.json")

proc stopsOf(node: JsonNode): seq[UpgradeStop] =
  parseUpgradeStops(%*{"stops": node})

proc asJson(stops: seq[UpgradeStop]): JsonNode =
  result = newJArray()
  for stop in stops:
    result.add(%*{"version": stop.version, "components": stop.components, "reason": stop.reason})

block compiled_table_is_the_contract:
  doAssert compiledUpgradeStops() == parseUpgradeStops(contract)
  var names: seq[string]
  for name, _ in contract["components"].pairs:
    names.add(name)
  doAssert @UpgradeStopComponents == names

block next_cases:
  var ran = 0
  for c in fixtures["next"]:
    let stops = stopsOf(c["stops"])
    let got = nextUpgradeVersion(c["from"].getStr, c["to"].getStr, c["component"].getStr, stops)
    doAssert got == c["next"].getStr, c["name"].getStr & ": next " & got
    let between = upgradeStopsBetween(c["from"].getStr, c["to"].getStr, c["component"].getStr, stops)
    let expected = c["between"].getElems().mapIt(it.getStr)
    doAssert between.mapIt(it.version) == expected, c["name"].getStr & ": between " & $between.mapIt(it.version)
    inc ran
  doAssert ran > 0

block merge_cases:
  for c in fixtures["merge"]:
    let merged = mergeUpgradeStops(stopsOf(c["a"]), stopsOf(c["b"]))
    doAssert asJson(merged) == c["merged"], c["name"].getStr & ": " & $asJson(merged)

block parse_cases:
  for c in fixtures["parse"]:
    let parsed = parseUpgradeStops(c["document"])
    doAssert asJson(parsed) == c["stops"], c["name"].getStr & ": " & $asJson(parsed)

block api_shape:
  let stops = stopsOf(%*[{"version": "2026.12.1", "components": ["linux"], "reason": "Moves the state folder."}])
  doAssert upgradeStopsJson(stops) == %*[{"version": "2026.12.1", "reason": "Moves the state folder."}]
