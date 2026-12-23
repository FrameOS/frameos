## The samples that size themselves by the panel, at the scale a frame's owner
## sets: each drawn with the answers its own app.test.ts plays, at 1x to 3x.
## FRAMEOS_SCALE_SHOTS=<dir> writes each picture there, FRAMEOS_SCALE_ONLY=<name>
## runs one sample.

import std/[algorithm, json, os, strutils, tables, times, unittest]
import pixie
import ../interpreter
import ../scene_rhythm
import ../types
import ../js_runtime/app_runtime
import ../ui/events
import ../ui/layout
import ./repo_scenes

const Samples = currentSourcePath().parentDir() / ".." / ".." / ".." / ".." / "repo" / "scenes" / "samples"

type Case = object
  sample: string
  setup: string ## JavaScript over the names of its app.test.ts, before a render
  state: JsonNode
  name: string

proc view(sample, name, setup: string, state: JsonNode): Case =
  Case(sample: sample, name: name, setup: setup, state: state)

const
  WledSetup = "wled({ [HOST]: { live: true } }); clockIs(T0)"
  PlexSetup = "plex(); clockIs(NOW)"
  PlexAt = "; frameos.remember('nav', { stack: "
  PlexSeen = ", seen: JSON.stringify(['home', '', '']), touched: NOW })"
  F1Setup = "jolpica(); clockIs(SATURDAY)"
  YnabSetup = "ynab(); clockIs(NOW)"
  PowerSetup = "api(); clockIs(DAY + 14 * H)"

let Cases = [
  view("WLED", "setup", "wled({})", %*{"address": ""}),
  view("WLED", "main", WledSetup, %*{"address": "10.0.0.5"}),
  view("WLED", "effects", WledSetup, %*{"address": "10.0.0.5", "view": "effects"}),
  view("WLED", "presets", WledSetup, %*{"address": "10.0.0.5", "view": "presets"}),
  view("Jellyfin", "home", "jelly(); clockIs(NOW)", %*{"server": "192.168.1.20:8096", "signIn": "tok-user"}),
  view("Jellyfin", "remote", "jelly(); clockIs(NOW)", %*{"server": "192.168.1.20:8096", "signIn": "tok-user", "view": "remote"}),
  view("Jellyfin", "title", "jelly(); clockIs(NOW)", %*{"server": "192.168.1.20:8096", "signIn": "tok-user", "view": "title", "title": "Glass Harbor"}),
  view("Jellyfin", "library", "jelly(); clockIs(NOW)", %*{"server": "192.168.1.20:8096", "signIn": "tok-user", "view": "library", "library": "Movies"}),
  view("Plex", "home", PlexSetup & PlexAt & "[{ v: 'home' }]" & PlexSeen, %*{"signIn": "account-token", "client": "frameos-test", "showPlaying": true, "view": "home"}),
  view("Plex", "playing", PlexSetup & PlexAt & "[{ v: 'playing' }]" & PlexSeen, %*{"signIn": "account-token", "client": "frameos-test", "showPlaying": true, "view": "home"}),
  view("Plex", "library", PlexSetup & PlexAt & "[{ v: 'home' }, { v: 'list', src: 'library', name: 'Movies' }]" & PlexSeen, %*{"signIn": "account-token", "client": "frameos-test", "view": "home"}),
  view("Plex", "title", PlexSetup & PlexAt & "[{ v: 'home' }, { v: 'item', key: '200' }]" & PlexSeen,
    %*{"signIn": "account-token", "client": "frameos-test", "view": "home"}),
  view("Formula 1", "next", F1Setup, %*{"view": "next"}),
  view("Formula 1", "drivers", F1Setup, %*{"view": "drivers"}),
  view("Formula 1", "race", F1Setup, %*{"view": "race"}),
  view("Formula 1", "calendar", F1Setup, %*{"view": "calendar"}),
  view("Budget for YNAB", "month", YnabSetup, %*{"token": "pat-0123456789abcdef"}),
  view("Budget for YNAB", "group", YnabSetup, %*{"token": "pat-0123456789abcdef", "view": "group", "group": "Bills"}),
  view("Budget for YNAB", "category", YnabSetup, %*{"token": "pat-0123456789abcdef", "view": "group", "group": "Groceries"}),
  view("Budget for YNAB", "accounts", YnabSetup, %*{"token": "pat-0123456789abcdef", "view": "accounts"}),
  view("Electricity prices (Europe)", "prices", PowerSetup, %*{"view": "prices"}),
  view("Electricity prices (Europe)", "best", PowerSetup, %*{"view": "best"}),
  view("Electricity prices (Europe)", "grid", PowerSetup, %*{"view": "grid"}),
  view("Bluesky", "feed", "bluesky(); clockIs(T0)", %*{}),
  view("Bluesky", "account", "account(); clockIs(T0)", %*{"account": "me.bsky.social", "appPassword": "abcd-efgh-ijkl-mnop"}),
  view("On this day", "day", "wikipedia(() => mock.json(FEED)); clockIs(NOW)", %*{}),
  view("NASA picture of the day", "picture", "mock.httpRequest(() => mock.json([post()])); clockIs(new Date(2026, 10, 28, 15).getTime())", %*{}),
]

# What an app.test.ts finds in the test harness, for a scene that is drawn: its
# tests are not run, its mocks answer the scene's own calls.
const Prologue = """
const real = frameos as any
const describe = (..._: any[]) => {}
const it = describe, test = describe, beforeEach = describe, afterEach = describe
const expect: any = () => ({}), makeApp: any = (x: any) => x, makeContext: any = (x: any) => x
const mock: any = {
  fn: (f: any) => f,
  json: (body: any, status?: number) => ({ status: status ?? 200, headers: {}, body: JSON.stringify(body) }),
  response: (status: number, body?: any, extra?: any) => ({ status, headers: {}, body: body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body), ...(extra || {}) }),
  httpRequest: (answer: any) => {
    real.httpRequest = answer
    real.fetchText = (url: string) => String(answer(url, { method: 'GET' }).body)
    real.fetchJson = (url: string) => JSON.parse(real.fetchText(url))
    return answer
  },
}
// A picture's pixels are not what is looked at here.
real.fetchImage = () => ({ image: real.picture({ width: 600, height: 400, color: '#3d6fa5' }), width: 600, height: 400, error: '' })
const clockIs = (when: number) => { Date.now = () => when }
"""

const Wrapper = """
import * as scene from './scene'
import { setup } from './answers'
let ready = false
export function get(app: any, context: any) {
  if (!ready) setup()
  ready = true
  return scene.get(app, context)
}
export const onEvent = (app: any, context: any) => (scene as any).onEvent ? (scene as any).onEvent(app, context) : false
"""

var
  clock = 1000.0
  problems: seq[string]
let assets = getTempDir() / "frameos-sample-scales-" & $epochTime().int

proc withAnswers(c: Case): JsonNode =
  result = repoScenes(Samples / c.sample / "scenes.json")[0]
  for key, app in result["apps"].pairs:
    let sources = app["sources"]
    var fixtures = sources["app.test.ts"].getStr().replace("from './app'", "from './scene'")
    sources["answers.ts"] = %(Prologue & fixtures & "\nexport function setup() { " & c.setup & " }\n")
    sources["scene.tsx"] = sources["app.tsx"]
    sources["app.tsx"] = %Wrapper
    sources.delete("app.test.ts")
    for file in ["screens.tsx", "views.tsx", "list.tsx", "player.tsx", "ui.tsx"]:
      if sources.hasKey(file): sources[file] = %sources[file].getStr().replace("from './app'", "from './scene'")

proc run(c: Case, width, height: int, scale: float): tuple[image: Image, regions: seq[UiRegion]] =
  var scene = withAnswers(c)
  let name = (c.sample & "-" & c.name & "-" & $width & "x" & $height & "-" & $scale).replace(" ", "_")
  let id = "scale/" & name
  scene["id"] = %id
  setUploadedInterpretedScenes(parseInterpretedScenes($(%*[scene])))
  resetInterpretedScenes()
  let config = FrameConfig(name: "scales", mode: "rpios", device: "framebuffer", width: width, height: height,
    rotate: 0, scalingMode: "cover", settings: %*{}, saveAssets: %*false, assetsPath: assets, renderScale: scale)
  let logger = Logger(frameConfig: config, enabled: true)
  logger.log = proc(payload: JsonNode) =
    if "error" in payload{"event"}.getStr(): problems.add name & ": " & $payload
  let frame = init(id.SceneId, config, logger, copy(c.state))
  for i in 0 .. 1:
    clock += 1
    rhythmClockOverride = clock
    result.image = render(frame, ExecutionContext(scene: frame, event: "render", payload: %*{},
      image: newImage(width, height), hasImage: true, loopIndex: 0, loopKey: ".", nextSleep: -1))
  for node in 0 .. 64:
    let target = uiTarget(id, node, create = false)
    if not target.isNil: result.regions.add target.regions
  let shots = getEnv("FRAMEOS_SCALE_SHOTS")
  if shots.len > 0:
    createDir(shots)
    result.image.writeFile(shots / name & ".png")

proc press(regions: seq[UiRegion], scale: float): float =
  ## How tall a thing to press is on the panel, the one in the middle.
  var heights: seq[float]
  for r in regions:
    if r.handlers[ueClick] > 0: heights.add r.h.float * scale
  if heights.len > 0: heights.sorted()[heights.len div 2] else: 0

const Pictures = ["Plex home", "Plex library", "Plex playing", "WLED main", "On this day day", "NASA picture of the day picture"]

suite "samples at the frame's scale":
  setup:
    createDir(assets)
    problems = @[]
  teardown:
    rhythmClockOverride = 0
    removeDir(assets)

  for c in Cases:
    if getEnv("FRAMEOS_SCALE_ONLY") notin ["", c.sample]: continue
    test c.sample & ", " & c.name:
      for (w, h) in [(480, 800), (800, 480), (480, 480)]:
        var one = 0.0
        for scale in [1.0, 1.25, 1.5, 2.0, 3.0]:
          checkpoint $w & "x" & $h & " at " & $scale
          let drawn = run(c, w, h, scale)
          let size = drawn.regions.press(scale)
          if scale == 1.0: one = size
          # A step up is a step up: what is pressed is that much bigger. (A
          # picture or a poster is as big as its room, whatever the scale.)
          if scale == 1.25 and w != h and c.sample & " " & c.name notin Pictures:
            check size >= one * 1.15
          if getEnv("FRAMEOS_SCALE_SHOTS").len > 0: echo "  ", c.sample, " ", c.name, " ", w, "x", h, " ", scale, ": ", size
          let slack = 2 * scale.float32 # the rounding of an app's own pixels
          for r in drawn.regions:
            if r.handlers[ueClick] > 0 and r.scroller == 0:
              checkpoint $(r.x, r.y, r.w, r.h)
              check r.x >= -1 and r.y >= -1 and (r.x + r.w) * scale.float32 <= w.float32 + slack and (r.y + r.h) * scale.float32 <= h.float32 + slack
      check problems.len == 0
      for problem in problems: echo problem[0 ..< min(400, problem.len)]
