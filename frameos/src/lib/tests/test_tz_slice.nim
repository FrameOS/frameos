import std/[unittest, json]
import chrono
import ../tz

# Europe/Brussels, 2025-2027, as ../tz emits it (dist/zone/Europe/Brussels.json).
const brusselsSlice = """{"timezones":[{"id":1,"name":"Europe/Brussels"}],"dstChanges":[
  {"tzId":1,"name":"CET","start":1729990800,"offset":3600},
  {"tzId":1,"name":"CEST","start":1743296400,"offset":7200},
  {"tzId":1,"name":"CET","start":1761440400,"offset":3600},
  {"tzId":1,"name":"CEST","start":1774746000,"offset":7200},
  {"tzId":1,"name":"CET","start":1792890000,"offset":3600},
  {"tzId":1,"name":"CEST","start":1806195600,"offset":7200},
  {"tzId":1,"name":"CET","start":1824944400,"offset":3600}]}"""

const tokyoSlice = """{"timezones":[{"id":1,"name":"Asia/Tokyo"}],"dstChanges":[
  {"tzId":1,"name":"JST","start":-577962000,"offset":32400}]}"""

const stJohnsSlice = """{"timezones":[{"id":1,"name":"America/St_Johns"}],"dstChanges":[
  {"tzId":1,"name":"NST","start":1730608200,"offset":-12600},
  {"tzId":1,"name":"NDT","start":1741498200,"offset":-9000},
  {"tzId":1,"name":"NST","start":1762057800,"offset":-12600},
  {"tzId":1,"name":"NDT","start":1772947800,"offset":-9000},
  {"tzId":1,"name":"NST","start":1793507400,"offset":-12600}]}"""

# Australia/Sydney: daylight time is in force at the turn of the year.
const sydneySlice = """{"timezones":[{"id":1,"name":"Australia/Sydney"}],"dstChanges":[
  {"tzId":1,"name":"AEST","start":1743868800,"offset":36000},
  {"tzId":1,"name":"AEDT","start":1759593600,"offset":39600},
  {"tzId":1,"name":"AEST","start":1775318400,"offset":36000},
  {"tzId":1,"name":"AEDT","start":1791043200,"offset":39600},
  {"tzId":1,"name":"AEST","start":1806768000,"offset":36000}]}"""

# Australia/Lord_Howe: names that are numbers, daylight time half an hour ahead.
const lordHoweSlice = """{"timezones":[{"id":1,"name":"Australia/Lord_Howe"}],"dstChanges":[
  {"tzId":1,"name":"+1030","start":1743865200,"offset":37800},
  {"tzId":1,"name":"+11","start":1759591800,"offset":39600},
  {"tzId":1,"name":"+1030","start":1775314800,"offset":37800},
  {"tzId":1,"name":"+11","start":1791041400,"offset":39600},
  {"tzId":1,"name":"+1030","start":1806764400,"offset":37800}]}"""

proc sliceOf(changes: openArray[(string, float, int)]): string =
  ## A slice of one zone, "Test/Zone", with these changes (name, start, offset).
  var list = newJArray()
  for change in changes:
    list.add(%*{"tzId": 1, "name": change[0], "start": change[1], "offset": change[2]})
  $(%*{"timezones": [{"id": 1, "name": "Test/Zone"}], "dstChanges": list})

suite "per-zone tz slices":
  test "a Brussels slice gives chrono CEST in summer and CET in winter":
    check loadTimeZoneSlice(brusselsSlice)
    var summer = Timestamp(1755820800.0).calendar() # 2025-08-22 00:00 UTC
    summer.applyTimezone("Europe/Brussels")
    check summer.hour == 2
    check summer.dstName == "CEST"
    var winter = Timestamp(1767225600.0).calendar() # 2026-01-01 00:00 UTC
    winter.applyTimezone("Europe/Brussels")
    check winter.hour == 1
    check winter.dstName == "CET"

  test "utcOffsetSeconds follows the zone's transitions (what the wasm preview feeds QuickJS's Date)":
    check loadTimeZoneSlice(brusselsSlice)
    check utcOffsetSeconds("Europe/Brussels", 1755820800.0) == 7200 # 2025-08-22, CEST
    check utcOffsetSeconds("Europe/Brussels", 1767225600.0) == 3600 # 2026-01-01, CET
    check utcOffsetSeconds("UTC", 1755820800.0) == 0
    check utcOffsetSeconds("Etc/UTC", 1755820800.0) == 0
    check utcOffsetSeconds("Nowhere/Unknown", 1755820800.0) == 0
    check loadTimeZoneSlice(stJohnsSlice)
    check utcOffsetSeconds("America/St_Johns", 1755820800.0) == -9000

  test "the POSIX rule for Brussels is the EU rule":
    check loadTimeZoneSlice(brusselsSlice)
    check posixTzRule("Europe/Brussels", 1755820800.0) == "CET-1CEST,M3.5.0,M10.5.0/3"
    # Same rule from inside winter.
    check posixTzRule("Europe/Brussels", 1767225600.0) == "CET-1CEST,M3.5.0,M10.5.0/3"

  test "a zone without DST gives a plain offset rule":
    check loadTimeZoneSlice(tokyoSlice)
    check posixTzRule("Asia/Tokyo", 1755820800.0) == "JST-9"

  test "half-hour zones keep their minutes":
    check loadTimeZoneSlice(stJohnsSlice)
    check posixTzRule("America/St_Johns", 1755820800.0) == "NST3:30NDT,M3.2.0,M11.1.0"

  test "daylight time in force at the turn of the year is still the rule's second name":
    check loadTimeZoneSlice(sydneySlice)
    check posixTzRule("Australia/Sydney", 1767225600.0) == "AEST-10AEDT,M10.1.0,M4.1.0/3" # 2026-01-01, AEDT
    check posixTzRule("Australia/Sydney", 1780000000.0) == "AEST-10AEDT,M10.1.0,M4.1.0/3" # 2026-05-28, AEST

  test "a name that is a number is quoted, and daylight time not an hour ahead says its offset":
    check loadTimeZoneSlice(lordHoweSlice)
    check posixTzRule("Australia/Lord_Howe", 1767225600.0) == "<+1030>-10:30<+11>-11,M10.1.0,M4.1.0"
    check loadTimeZoneSlice(sliceOf([("+0545", 0.0, 20700)]))
    check posixTzRule("Test/Zone", 1.0) == "<+0545>-5:45"
    check loadTimeZoneSlice(sliceOf([("-03", 0.0, -10800)]))
    check posixTzRule("Test/Zone", 1.0) == "<-03>3"
    # A name of fewer than three letters, or with anything else in it, is the offset.
    check loadTimeZoneSlice(sliceOf([("ab", 0.0, 0)]))
    check posixTzRule("Test/Zone", 1.0) == "<+00>0"
    check loadTimeZoneSlice(sliceOf([("AB1", 0.0, -34200)]))
    check posixTzRule("Test/Zone", 1.0) == "<-0930>9:30"

  test "the change in force is the last one before now, and the first one where none is":
    check loadTimeZoneSlice(sliceOf([("AAA", 1000.0, -3600), ("BBB", 2000.0, -3600), ("CCC", 3000.0, -3600)]))
    check posixTzRule("Test/Zone", 0.0) == "AAA1"
    check posixTzRule("Test/Zone", 1000.0) == "AAA1"
    check posixTzRule("Test/Zone", 2500.0) == "BBB1"
    check posixTzRule("Test/Zone", 1e12) == "CCC1"

  test "a change's minutes, and a change at the first minute of a day":
    # 2026-03-29 00:30 and 2026-10-25 00:00, on the wall clocks in force before them.
    check loadTimeZoneSlice(sliceOf([("STD", 1761350400.0, 0), ("DST", 1774744200.0, 3600), ("STD", 1792882800.0, 0)]))
    check posixTzRule("Test/Zone", 1770000000.0) == "STD0DST,M3.5.0/0:30,M10.5.0/0"

  test "a change before 1970 has its date":
    # 1960: the last Sunday of April at 02:00 and of September at 03:00.
    check loadTimeZoneSlice(sliceOf([("STD", -323910000.0, 3600), ("DST", -305766000.0, 7200), ("STD", -292460400.0, 3600)]))
    check posixTzRule("Test/Zone", -310000000.0) == "STD-1DST,M4.5.0,M9.5.0/3"

  test "a rule is cut where the firmware's buffer ends, and what has no rule gives none":
    let long = "ABCDEFGHIJKLMNOPQRSTUVWXYZABCDEFGHIJKLMNOPQRSTUVWXYZABCDEFGHIJKLMNOPQRSTUVWXYZ"
    check loadTimeZoneSlice(sliceOf([(long, 0.0, 0)]))
    check posixTzRule("Test/Zone", 1.0) == long[0 ..< 63]
    # An offset with no magnitude in 32 bits, and a change after the last day there is a date for.
    check loadTimeZoneSlice(sliceOf([("x", 0.0, -2147483648)]))
    check posixTzRule("Test/Zone", 1.0) == ""
    # With a name of letters, the one a board's Nim freed a stray pointer for.
    check loadTimeZoneSlice(sliceOf([("GMT", 0.0, -2147483648)]))
    check posixTzRule("Test/Zone", 1.0) == ""
    check loadTimeZoneSlice(sliceOf([("STD", 0.0, 0), ("DST", 1e7, 3600), ("STD", 1e15, 0)]))
    check posixTzRule("Test/Zone", 1.0) == ""
    check posixTzRule("Test/Zone", 1e16) == "STD0"

  test "garbage is refused and the previous data stays":
    check loadTimeZoneSlice(brusselsSlice)
    check not loadTimeZoneSlice("<html>")
    check not loadTimeZoneSlice("{\"timezones\":[]}")
    check posixTzRule("Europe/Brussels", 1755820800.0).len > 0
    check posixTzRule("Mars/Olympus", 1755820800.0) == ""
