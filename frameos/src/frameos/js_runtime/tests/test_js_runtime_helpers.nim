import std/[json, math, os, random, sets, strutils, tables, times, unittest]
import chroma
import chrono
import pixie

import frameos/js_runtime/runtime
import frameos/interpreter
import frameos/types
import lib/tz

## What a scene's own code has beside its arguments: the time helpers it
## calls by name (`format`, `now`, `parseTs`), in the frame's time zone. They
## are JavaScript, a part of the graph interpreter (graph/time.js), and what
## they give is what chrono gave when the runtime had them from it in Nim:
## this holds them to chrono itself. And the scene context's lifetime.

type LogStore = ref object
  entries: seq[JsonNode]

proc testLogger(store: LogStore): Logger =
  Logger(
    enabled: true,
    log: proc(payload: JsonNode) = store.entries.add(payload),
    enable: proc() = discard,
    disable: proc() = discard
  )

proc codeScene(code: string, config: FrameConfig, store: LogStore): InterpretedFrameScene =
  ## A scene of one code node, started.
  let sceneId = "tests/js-runtime".SceneId
  var uploaded = initTable[SceneId, ExportedInterpretedScene]()
  uploaded[sceneId] = ExportedInterpretedScene(name: "code", backgroundColor: parseHtmlColor("#000000"),
    refreshInterval: 60.0, publicStateFields: @[], apps: %*{}, edges: @[],
    nodes: @[DiagramNode(id: 1.NodeId, nodeType: "code", data: %*{"codeArgs": [], "codeJS": code})])
  setUploadedInterpretedScenes(uploaded)
  resetInterpretedScenes()
  InterpretedFrameScene(interpreter.init(sceneId, config, testLogger(store), %*{}))

proc value(scene: InterpretedFrameScene): string =
  ## What the code node gives now.
  let got = scene.getDataNode(1.NodeId, ExecutionContext(scene: scene, event: "render", payload: %*{},
    hasImage: false, loopIndex: 0, loopKey: "."))
  check got.kind == fkString
  if got.kind == fkString: result = got.s

const Hours = """format(1788076800, "{hour/2}:{minute/2}") + " " + format(1768464000, "{hour/2}:{minute/2}")"""

# Every case of a batch in one call: ["f", seconds, pattern] or ["p", pattern,
# text], answered with what the helper gave, or "!" and its error's words.
const Batch = """JSON.stringify(state.cases.map((c) => {
  try {
    var v = c[0] == "f" ? format(c[1], c[2]) : parseTs(c[1], c[2])
    return typeof v == "number" && v !== v ? "NaN" : v
  } catch (e) {
    return "!" + e.message
  }
}))"""

const Unreadable = "<chrono has no answer>"

proc chronoFormat(ts: float, pattern, zone: string): string =
  ## chrono's own `format`, as the runtime called it (its error said the way
  ## the native said it).
  try:
    chrono.format(Timestamp(ts), pattern, tzName = zone)
  except ValueError as e:
    "!format failed: " & e.msg
  except Defect:
    # A pattern chrono reads past the end of (an unclosed brace, six digits of
    # a fraction that has fewer).
    Unreadable

proc chronoParse(pattern, text: string): JsonNode =
  try:
    let ts = chrono.parseTs(pattern, text).float
    if ts != ts: %"NaN" else: %ts
  except ValueError as e:
    %("!parseTs failed: " & e.msg)
  except Defect:
    %Unreadable

proc ask(scene: InterpretedFrameScene, cases: JsonNode): JsonNode =
  scene.state["cases"] = cases
  parseJson(scene.value)

const Zones = ["UTC", "Europe/Brussels", "America/New_York", "Asia/Kolkata", "Pacific/Chatham",
  "Australia/Lord_Howe", "America/St_Johns", "Pacific/Apia", "Mars/Olympus_Mons"]

const FormatTokens = ["year", "year/2", "year/4", "month", "month/2", "month/n", "month/n/3", "day", "day/2",
  "hour", "hour/2", "hour/ap", "hour/2/ap", "am/pm", "minute", "minute/2", "second", "second/2",
  "secondFraction", "secondFraction/2", "secondFraction/7", "weekday", "weekday/3", "weekday/2", "tzName",
  "dstName"]

const ParseOnlyTokens = ["offsetDir", "offsetHour/2", "offsetMinute/2", "offsetSecond/2"]

proc samplePatterns(): seq[string] =
  ## Every text with a curly token in it that a sample's code holds: what the
  ## scenes people run ask `format` for. (Read off the scenes' JSON as text:
  ## the code is in it, quoted.)
  var seen = initHashSet[string]()
  let samples = currentSourcePath().parentDir / ".." / ".." / ".." / ".." / ".." / "repo" / "scenes" / "samples"
  for file in walkDirRec(samples):
    if file.extractFilename != "scenes.json": continue
    let text = readFile(file)
    if "format(" notin text and "parseTs(" notin text: continue
    for quote in ["\\\"", "'"]:
      var at = 0
      while true:
        let a = text.find(quote, at)
        if a < 0: break
        let b = text.find(quote, a + quote.len)
        if b < 0: break
        let inner = text[a + quote.len ..< b]
        # (From this quote on: one that opens nothing, an apostrophe, must
        # not put every text after it between the wrong two.)
        at = b
        if inner.len < 80 and '{' in inner and '}' in inner and '\\' notin inner and '\n' notin inner and
            not seen.containsOrIncl(inner):
          result.add inner

suite "js runtime helper seams":
  test "format renders in the scene's configured time zone":
    # A Word clock scene asks `format(now(), "{hour}")`. It must answer in
    # the frame's zone on every platform — the ESP32 has no /etc/localtime,
    # so the old detectSystemTimeZone() fallback rendered UTC there.
    initTimeZone()
    let store = LogStore()
    let scene = codeScene(Hours, FrameConfig(width: 4, height: 3, timeZone: "Europe/Brussels"), store)
    # 2026-08-30T08:00:00Z; Brussels is on CEST (UTC+2). And
    # 2026-01-15T08:00:00Z; CET (UTC+1) — the DST fold must follow the date.
    check scene.value == "10:00 09:00"

    # The ESP32 pushes a changed zone into the same frameConfig every render
    # pass; the running QuickJS context must pick it up without a rebuild.
    scene.frameConfig.timeZone = "America/New_York"
    check scene.value == "04:00 03:00"

    # A zone chrono has no data for renders as UTC rather than failing the
    # app (an ESP32 whose tz slice has not arrived yet).
    scene.frameConfig.timeZone = "Mars/Olympus_Mons"
    check scene.value == "08:00 08:00"
    for entry in store.entries:
      check "error" notin entry{"event"}.getStr().toLowerAscii()
    cleanupSceneJs(scene)

  test "format falls back to setJsTimeZone when the frame names no zone":
    initTimeZone()
    setJsTimeZone("Asia/Tokyo")
    let scene = codeScene(Hours, FrameConfig(width: 4, height: 3), LogStore())
    check scene.value == "17:00 17:00"
    cleanupSceneJs(scene)
    setJsTimeZone("")

  test "now is the clock, in seconds":
    let scene = codeScene("String(now())", FrameConfig(width: 4, height: 3, timeZone: "UTC"), LogStore())
    check abs(parseFloat(scene.value) - epochTime()) < 5
    cleanupSceneJs(scene)

  test "a scene whose code names no time helper reads none":
    # format and parseTs are a part of the interpreter read by the first code
    # that names one: a scene without them does not pay for them.
    let scene = codeScene("typeof format + typeof parseTs + typeof now",
      FrameConfig(width: 4, height: 3, timeZone: "UTC"), LogStore())
    check scene.value == "functionfunctionfunction"
    cleanupSceneJs(scene)
    let none = codeScene("""typeof globalThis["for" + "mat"] + typeof globalThis["parse" + "Ts"] + typeof now""",
      FrameConfig(width: 4, height: 3, timeZone: "UTC"), LogStore())
    check none.value == "undefinedundefinedfunction"
    cleanupSceneJs(none)

  test "format is chrono's: every token, the samples' patterns, random times in zones with summer time":
    initTimeZone()
    let config = FrameConfig(width: 4, height: 3, timeZone: "UTC")
    let scene = codeScene(Batch, config, LogStore())
    var rng = initRand(20261217)
    var patterns: seq[string]
    for token in FormatTokens: patterns.add "{" & token & "}"
    for token in ParseOnlyTokens: patterns.add "{" & token & "}" # no token of format's: its error
    patterns.add ["", "plain text, no token", "HH:mm", "}{hour}}", "{nope}", "{hour/3}", "{Hour}", "{ hour}", "{}",
      "{year/4}-{month/2}-{day/2}T{hour/2}:{minute/2}:{second/2}Z", "{hour/ap}:{minute/2}{am/pm}",
      "{weekday}, {month/n} {day}", "{weekday/3} {day} {month/n/3} {year/2}", "{year}/{month}/{day} {tzName} {dstName}",
      "{second}.{secondFraction}", "{{hour}", "é{hour}ü€😀{minute/2}"]
    let fromSamples = samplePatterns()
    # (The samples do ask for times: if this reads none, it reads the wrong place.)
    check fromSamples.len >= 8
    check "{hour/2}:{minute/2}" in fromSamples
    check "{am/pm}" in fromSamples
    patterns.add fromSamples
    # Times: fixed ones (the epoch, a leap day, the ends of days, months and
    # years, fractions of every length), and random ones up to 2100.
    var times = @[0.0, 0.5, 1.0, 59.0, 86399.0, 86400.0, 951782400.0, 951868799.0, 1709164800.0, 1709251199.999,
      1735689599.0, 1735689600.0, 1788076800.0, 1768464000.0, 1700000000.25, 1700000000.5, 1700000000.125,
      1700000000.1234567, 1700000000.000001, 4102444799.0, 4102444800.0, 32503680000.0, 253402300799.0]
    for i in 0 ..< 400: times.add rng.rand(4102444800.0)
    for i in 0 ..< 200: times.add float(rng.rand(4102444800))
    var compared, unreadable = 0
    for zone in Zones:
      scene.frameConfig.timeZone = zone
      var here = times
      # Around every change of this zone's clock from 1970 to 2100: the
      # second before, the second of it, and the second after.
      let tz = findTimeZone(zone)
      if tz.valid:
        for change in findDstChanges(tz):
          if change.start >= 0 and change.start < 4102444800.0:
            here.add [change.start - 1, change.start - 0.5, change.start, change.start + 1]
      var cases = newJArray()
      var asked: seq[(float, string)]
      for i, ts in here:
        # Every pattern at the fixed times, three of them at each other one.
        if i < 23:
          for pattern in patterns: asked.add (ts, pattern)
        else:
          for n in 0 ..< 3: asked.add (ts, patterns[rng.rand(patterns.high)])
          # And one put together of tokens and text.
          var made = ""
          for n in 0 ..< rng.rand(1 .. 5):
            made.add ["", " ", ":", "-", "T", ", ", "at "][rng.rand(6)]
            made.add "{" & FormatTokens[rng.rand(FormatTokens.high)] & "}"
          asked.add (ts, made)
      for (ts, pattern) in asked: cases.add %*["f", ts, pattern]
      let got = scene.ask(cases)
      check got.len == asked.len
      var wrong = 0
      for i, (ts, pattern) in asked:
        let want = chronoFormat(ts, pattern, zone)
        if want == Unreadable:
          inc unreadable
          continue
        inc compared
        if got[i].getStr() != want and wrong < 10:
          inc wrong
          checkpoint zone & " " & $ts & " " & pattern & ": chrono " & want & ", JavaScript " & got[i].getStr()
      check wrong == 0
    check compared > 40_000
    # (Where chrono reads past the end of a text, which is no answer to hold to.)
    check unreadable < compared div 20
    cleanupSceneJs(scene)

  test "parseTs is chrono's: every token, what does not fit, and back from format":
    initTimeZone()
    let scene = codeScene(Batch, FrameConfig(width: 4, height: 3, timeZone: "Europe/Brussels"), LogStore())
    var rng = initRand(20261218)
    var asked: seq[(string, string)]
    # Texts written by chrono's own format, read back by the pattern that wrote them.
    const Full = ["{year/4}-{month/2}-{day/2}T{hour/2}:{minute/2}:{second/2}Z", "{year}-{month}-{day} {hour}:{minute}:{second}",
      "{month/2}/{day/2}/{year/2} {hour/2/ap}:{minute/2} {am/pm}", "{weekday}, {day} {month/n} {year/4} {hour/ap}{am/pm}",
      "{weekday/3} {month/n/3} {day/2} {year/4} {hour/2}:{minute/2}:{second/2}.{secondFraction}",
      "{weekday/2} {year/4}{month/2}{day/2}{hour/2}{minute/2}{second/2}", "{hour/2}:{minute/2}", "{year/4}",
      "{day/2}.{month/2}.{year/4} {hour/2}:{minute/2}:{second/2} {secondFraction/2} {secondFraction/7}"]
    for i in 0 ..< 600:
      let ts = if i mod 3 == 0: rng.rand(4102444800.0) else: float(rng.rand(4102444800))
      for pattern in Full:
        let text = chronoFormat(ts, pattern, "UTC")
        if text == Unreadable: continue
        asked.add (pattern, text)
        # The same text damaged: cut short, a letter turned, something added.
        if text.len > 0 and i mod 4 == 0:
          let at = rng.rand(text.high)
          asked.add (pattern, text[0 ..< at])
          asked.add (pattern, text[0 ..< at] & "x" & text[at + 1 .. ^1])
          asked.add (pattern, text & " ")
          asked.add (pattern, text.toUpperAscii())
          asked.add (pattern, " " & text)
    # What chrono does that nobody would write again, held as it is: a
    # fraction read as a whole number and scaled by its own size, an offset
    # whose sign turns at every step after a "-", names read one after the
    # other, spaces before a number of any length and none before one of two
    # digits, a month past twelve and a day past its month's end.
    for (pattern, text) in [
        ("{secondFraction}", "0"), ("{secondFraction}", "1"), ("{secondFraction}", "10"), ("{secondFraction}", "05"),
        ("{secondFraction}", "5"), ("{secondFraction}", "123"), ("{secondFraction}", "100"),
        ("{secondFraction/2}", "999999999"), ("{secondFraction/7}", "1234567"), ("{second}.{secondFraction}", "7.25"),
        ("{offsetDir}{offsetHour/2}:{offsetMinute/2}", "-07:00"), ("{offsetDir}{offsetHour/2}:{offsetMinute/2}", "+05:30"),
        ("{offsetDir}{offsetHour/2}{offsetMinute/2}", "-0700"), ("{offsetDir}{offsetHour/2}{offsetMinute/2}", "+0700"),
        ("{offsetDir}{offsetHour/2}:{offsetMinute/2}:{offsetSecond/2}", "-01:02:03"),
        ("{year/4}-{month/2}-{day/2}T{hour/2}:{minute/2}:{second/2}{offsetDir}{offsetHour/2}:{offsetMinute/2}",
          "2026-08-30T10:00:00+02:00"),
        ("{year/4}-{month/2}-{day/2}T{hour/2}:{minute/2}:{second/2}{offsetDir}{offsetHour/2}:{offsetMinute/2}",
          "2026-08-30T01:00:00-07:00"),
        ("{offsetDir}{offsetHour/2}:{offsetMinute/2} {year/4}-{month/2}-{day/2}", "-07:00 2026-08-30"),
        ("{offsetDir}{offsetHour/2}", "x07"), ("{offsetHour/2}", "07"), ("{offsetDir}", "-"),
        ("{month/n}", "may"), ("{month/n}", "MayJune"), ("{month/n}", "Maybe"), ("{month/n}", "Smarch"),
        ("{month/n/3}", "MAY"), ("{month/n/3}", "MayJun"), ("{month/n/3} {day}", "dec 24"), ("{month/n} {day}", "december 24"),
        ("{weekday}", "Monday"), ("{weekday}", "MondayTuesday"), ("{weekday/3}", "tue"), ("{weekday/2}", "We"),
        ("{weekday}", "Moonday"), ("{weekday/3}, {day}", "Fri, 13"),
        ("{year}", "  2026"), ("{year}", "2026  "), ("{year/4}", " 2026"), ("{year/4}", "202"), ("{year/4}", "20266"),
        ("{year}", "12012"), ("{year}", "-5"), ("{year}", ""), ("{year}", "x"), ("{year/2}", "30"), ("{year/2}", "31"),
        ("{year/2}", "00"), ("{year/2}", "99"), ("{year/2}", "7"),
        ("{month}", "13"), ("{month}", "14"), ("{month}", "15"), ("{month}", "0"), ("{month}/{day}", "2/31"),
        ("{year/4}-{month}-{day}", "2024-2-29"), ("{year/4}-{month}-{day}", "2023-2-29"),
        ("{year/4}-{month}-{day}", "2026-25-70"), ("{day}", "400"), ("{hour}", "30"), ("{minute}", "90"),
        ("{second}", "4000"), ("{hour}:{minute}", "25:61"),
        ("{hour/ap}{am/pm}", "12am"), ("{hour/ap}{am/pm}", "12pm"), ("{hour/ap}{am/pm}", "1PM"), ("{hour/ap}{am/pm}", "11Am"),
        ("{hour/ap} {am/pm}", "7 xm"), ("{am/pm}", "pm"), ("{am/pm}{hour/ap}", "pm7"), ("{hour/2/ap}{am/pm}", "07pm"),
        ("{hour/2/ap}{am/pm}", "7pm"), ("{hour}{am/pm}", "13pm"),
        ("", ""), ("", "x"), ("x", ""), ("x", "x"), ("abc", "abd"), ("{nope}", "1"), ("{tzName}", "UTC"),
        ("{dstName}", "CET"), ("{hour/3}", "007"), ("{year}{", "2026{"), ("é{hour}ü", "é7ü"), ("é{hour}ü", "e7ü"),
        ("{year}{month/2}", "202608"), ("{year/4}{month/2}", "202608"), ("at {hour} o'clock", "at 9 o'clock"),
        ("{hour}h", "9"), ("{hour}", "9h")]:
      asked.add (pattern, text)
    var cases = newJArray()
    for (pattern, text) in asked: cases.add %*["p", pattern, text]
    let got = scene.ask(cases)
    check got.len == asked.len
    var wrong, compared, unreadable, numbers = 0
    for i, (pattern, text) in asked:
      let want = chronoParse(pattern, text)
      if want.kind == JString and want.getStr() == Unreadable:
        inc unreadable
        continue
      inc compared
      # The same number to the bit, or the same error in the same words.
      let same = if want.kind == JFloat: got[i].kind in {JFloat, JInt} and got[i].getFloat() == want.getFloat()
                 else: got[i].kind == JString and got[i].getStr() == want.getStr()
      if want.kind == JFloat: inc numbers
      if not same and wrong < 10:
        inc wrong
        checkpoint pattern & " <- " & text & ": chrono " & $want & ", JavaScript " & $got[i]
    check wrong == 0
    check compared > 10_000
    check numbers > 5000
    check unreadable < compared div 20
    cleanupSceneJs(scene)

  test "what chrono had no answer for has one":
    initTimeZone()
    let scene = codeScene(Batch, FrameConfig(width: 4, height: 3, timeZone: "Europe/Brussels"), LogStore())
    const Whole = "{weekday} {year}-{month/2}-{day/2} {hour/2}:{minute/2}:{second/2} {dstName}"
    let got = scene.ask(%*[
      # Before 1970: the date it was (chrono's was a day off before March
      # 1968, and in a zone no date at all).
      ["f", -1, Whole], ["f", -0.5, "{second/2}.{secondFraction}"], ["f", -86400, Whole],
      ["f", -2208988800.0, "{weekday} {year}-{month/2}-{day/2}"], ["f", -62135596800.0, "{year}-{month}-{day}"],
      # A brace never closed, and what is no time.
      ["f", 0, "{hour"], ["p", "{hour", "7"], ["f", "soon", "{hour}"], ["f", 1e300, "{year}"],
      # A fraction shorter than the digits asked for is all of it.
      ["f", 1700000000.5, "{secondFraction/7}"], ["f", 1700000000, "{secondFraction/7}"],
      # What is no number is read as JavaScript reads one, what is no text as its text.
      ["f", "1788076800", "{hour/2}"], ["f", 1788076800, 12], ["p", "{year}", 2026]])
    check got == %*[
      "Thursday 1970-01-01 00:59:59 CET", "59.5", "Wednesday 1969-12-31 01:00:00 CET",
      "Monday 1900-01-01", "1-1-1",
      "!format failed: A { is not closed", "!parseTs failed: A { is not closed", "!format failed: Not a time: NaN",
      "!format failed: Not a time: 1e+300",
      "5", "0",
      "10", "12", 1767225600]
    cleanupSceneJs(scene)

  test "cleanupSceneJs closes the quickjs runtime":
    var scene = InterpretedFrameScene(id: "tests/js-runtime".SceneId)
    ensureSceneJs(scene)
    check scene.jsReady
    check scene.js.context != nil

    cleanupSceneJs(scene)

    check scene.jsReady == false
    check scene.js.context == nil
