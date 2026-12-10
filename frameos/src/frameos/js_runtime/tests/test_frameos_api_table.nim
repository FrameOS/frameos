## The runtime's JS API held to docs/frameos-api.json, the one description of
## it (docs/greenfield.md step 2.6): the editor's declarations and the scene
## guide are generated from that table (frameos/tools/generate_frameos_api.py),
## and this test asks the runtime itself what a JS app is handed, so a call
## added to the prelude and not to the table, or the other way round, fails
## here. Context keys are the events contract's (docs/events-contract.json).

import std/[json, os, sets, strutils, unittest]

import frameos/js_runtime/app_runtime
import frameos/types
import frameos/values

const
  Docs = currentSourcePath().parentDir() / ".." / ".." / ".." / ".." / ".." / "docs"
  TablePath = Docs / "frameos-api.json"
  ContractPath = Docs / "events-contract.json"

proc testConfig(): FrameConfig =
  FrameConfig(width: 8, height: 6, scalingMode: "cover", debug: true, saveAssets: %*false, assetsPath: "/tmp")

proc testLogger(config: FrameConfig): Logger =
  var logger = Logger(frameConfig: config, enabled: true)
  logger.log = proc(payload: JsonNode) = discard payload
  logger.enable = proc() = logger.enabled = true
  logger.disable = proc() = logger.enabled = false
  logger

proc names(node: JsonNode): HashSet[string] =
  for item in node:
    result.incl(item.getStr())

proc listedIn(members: JsonNode, published = false, required = false): HashSet[string] =
  ## The table's names: every one, or only the published, or only the keys
  ## a runtime must have (not optional).
  for member in members:
    if published and member{"published"}.getBool(true) == false:
      continue
    if required and member{"optional"}.getBool(false):
      continue
    result.incl(member["name"].getStr())

const Probe = """export function get(app, context) {
    const globals = __GLOBALS__;
    return {
      frameos: Object.keys(frameos),
      frameosTypes: Object.fromEntries(Object.keys(frameos).map((k) => [k, typeof frameos[k]])),
      // Each namespace's own calls (ops, and linux on a Linux frame).
      spaces: Object.fromEntries(Object.keys(frameos).filter((k) => frameos[k] && typeof frameos[k] == "object")
        .map((k) => [k, Object.keys(frameos[k])])),
      app: Object.keys(app),
      frame: Object.keys(app.frame),
      context: Object.keys(context),
      // console is the prelude's lexical const, not a property of globalThis.
      missingGlobals: globals.filter((name) => new Function("return typeof " + name)() === "undefined"),
    }
  }"""

proc probe(table: JsonNode): JsonNode =
  var globals = newJArray()
  for member in table["globals"]:
    globals.add(member["name"])
  let config = testConfig()
  let scene = FrameScene(id: "tests/frameos-api".SceneId, frameConfig: config, state: %*{"kept": 1},
    logger: testLogger(config))
  let owner = AppRoot(nodeId: 3.NodeId, nodeName: "probe", scene: scene, frameConfig: config)
  let context = ExecutionContext(scene: scene, event: "render", payload: %*{}, hasImage: false, loopIndex: 0,
    loopKey: ".", nextSleep: -1)
  var source = Probe
  source = source.replace("__GLOBALS__", $globals)
  let runtime = newJsAppRuntime(category = "data", outputType = "json", source = source)
  let value = runtime.get(owner, %*{"a": 1}, context)
  check value.kind == fkJson
  value.asJson()

let table = parseJson(readFile(TablePath))
let contract = parseJson(readFile(ContractPath))

suite "the JS API (docs/frameos-api.json)":
  let seen = probe(table)

  test "the frameos object is the table's, the unpublished calls included":
    let runtime = names(seen["frameos"])
    let listed = listedIn(table["frameos"])
    check runtime - listed == initHashSet[string]()
    check listed - runtime == initHashSet[string]()
    for member in table["frameos"]:
      let name = member["name"].getStr()
      if name in runtime:
        let kind = seen["frameosTypes"][name].getStr()
        if member.hasKey("members"):
          check kind == "object"
          check names(seen["spaces"][name]) == listedIn(member["members"])
        else:
          check kind == "function"

  test "app and app.frame hold nothing the table does not list, and every key it requires":
    for (section, key) in [("app", "app"), ("frame", "frame")]:
      let runtime = names(seen[key])
      checkpoint(section)
      check runtime - listedIn(table[section]) == initHashSet[string]()
      check listedIn(table[section], required = true) - runtime == initHashSet[string]()

  test "context holds the events contract's app keys":
    var listed, required: HashSet[string]
    for key in contract["context"]["keys"]:
      var inApps = false
      for sandbox in key["sandboxes"]:
        inApps = inApps or sandbox.getStr() == "app"
      if inApps:
        listed.incl(key["name"].getStr())
        if not key{"optional"}.getBool(false):
          required.incl(key["name"].getStr())
    let runtime = names(seen["context"])
    check runtime - listed == initHashSet[string]()
    check required - runtime == initHashSet[string]()

  test "every global the table lists is there":
    check seen["missingGlobals"].len == 0
    if seen["missingGlobals"].len > 0:
      echo "missing: ", seen["missingGlobals"]
