// The graph interpreter's part for the time helpers of a scene's own code:
// format(ts, pattern) and parseTs(pattern, text), globals of the scene's
// context as they always were, read for a scene whose code names one (core.js
// `compiled`). now() is core.js's.
//
// Both are chrono 0.3.1's, the Nim package the runtime had them from, rule
// for rule: its curly tokens, its errors, and what it does that nobody would
// write again where a scene may lean on it (a parsed "{secondFraction}" of 1
// or 10 is a whole second and one of 05 a half; after a "-" for
// "{offsetDir}" the offset's sign turns at every step of the pattern that
// follows). test_js_runtime_helpers.nim holds the two to chrono itself. They
// differ where chrono had no answer: a time before 1970 is its date here
// (there it came out in the year 0), and what chrono read past the end of is
// an answer or an error in words (a "{" never closed, six digits asked of a
// fraction that has fewer).
"use strict";
(K, S) => {
var MONTHS = "January February March April May June July August September October November December".split(" ")
var DAYS = "Monday Tuesday Wednesday Thursday Friday Saturday Sunday".split(" ")
var fail = (name, why) => {
  throw new TypeError(name + " failed: " + why)
}
// The token that starts at pattern[i]: its name and where it ends.
var tokenAt = (name, pattern, i) => {
  var end = pattern.indexOf("}", i)
  if (end < 0) fail(name, "A { is not closed")
  return [pattern.slice(i + 1, end), end]
}
var pad = (n) => String(n).padStart(2, "0")

globalThis.format = (ts, pattern) => {
  ts = +ts
  pattern = String(pattern)
  var whole = Math.floor(ts)
  // (The frame's zone then, in seconds east of UTC.)
  var d = new Date((whole + (jsGraph(15, ts) || 0)) * 1000)
  var year = d.getUTCFullYear(), month = d.getUTCMonth(), hour = d.getUTCHours()
  if (year !== year) fail("format", "Not a time: " + ts)
  // The fraction's digits, up to so many, as Nim writes a float: 0.0 for
  // none, and no exponent however small it is.
  var digits = (to) => {
    var text = ts == whole ? "0.0" : String(ts - whole)
    var tiny = text.split("e-")
    if (tiny[1]) text = "0." + "0".repeat(tiny[1] - 1) + tiny[0].replace(".", "")
    return text.slice(2, to)
  }
  var day = (letters) => DAYS[(d.getUTCDay() + 6) % 7].slice(0, letters)
  var out = ""
  for (var i = 0; i < pattern.length; i++) {
    if (pattern[i] != "{") {
      out += pattern[i]
      continue
    }
    var [token, end] = tokenAt("format", pattern, i)
    i = end
    out +=
      token == "year" ? year
      : token == "year/2" ? (year < 1930 || year > 2030 ? fail("format", "Can't format year as two digits") : pad(year % 100))
      : token == "year/4" ? (year < 0 || year > 9999 ? fail("format", "Can't format year as 4 digits") : String(year).padStart(4, "0"))
      : token == "month" ? month + 1
      : token == "month/2" ? pad(month + 1)
      : token == "month/n" ? MONTHS[month]
      : token == "month/n/3" ? MONTHS[month].slice(0, 3)
      : token == "day" ? d.getUTCDate()
      : token == "day/2" ? pad(d.getUTCDate())
      : token == "hour" ? hour
      : token == "hour/2" ? pad(hour)
      : token == "hour/ap" ? hour % 12 || 12
      : token == "hour/2/ap" ? pad(hour % 12 || 12)
      : token == "am/pm" ? (hour < 12 ? "am" : "pm")
      : token == "minute" ? d.getUTCMinutes()
      : token == "minute/2" ? pad(d.getUTCMinutes())
      : token == "second" ? d.getUTCSeconds()
      : token == "second/2" ? pad(d.getUTCSeconds())
      : token == "secondFraction" ? digits()
      : token == "secondFraction/2" ? digits(3)
      : token == "secondFraction/7" ? digits(8)
      : token == "weekday" ? day()
      : token == "weekday/3" ? day(3)
      : token == "weekday/2" ? day(2)
      : token == "tzName" ? jsGraph(15, ts, 1) || ""
      : token == "dstName" ? jsGraph(15, ts, 2) || ""
      : fail("format", "Invalid format token: " + token)
  }
  return out
}

globalThis.parseTs = (pattern, text) => {
  pattern = String(pattern)
  text = String(text)
  var year = 1970, month = 1, day = 1, hour = 0, minute = 0, second = 0, fraction = 0, offset = 0, dir = ""
  var i = 0, j = 0
  var stop = (why) => fail("parseTs", why)
  var digit = () => text[j] >= "0" && text[j] <= "9"
  // A number: of exactly so many digits, or after spaces as many as there are.
  var number = (digits) => {
    var from = j
    if (digits) {
      for (; j < from + digits; j++) if (!digit()) stop("Not a digit")
    } else {
      while (text[j] == " ") j++
      from = j
      while (digit()) j++
      if (j == from) stop("Number not found")
    }
    return +text.slice(from, j)
  }
  var match = (word) => text.slice(j, j + word.length).toLowerCase() == word.toLowerCase() && ((j += word.length), true)
  // Which of the names is next, 0 for none, by their first `letters`. (After a
  // name it found chrono reads on for another, but for a month's short name.)
  var named = (list, letters, once) => {
    var found = 0
    for (var k = 0; k < list.length && !(once && found); k++) if (match(list[k].slice(0, letters))) found = k + 1
    return found
  }
  for (;;) {
    var done = i == pattern.length, read = j == text.length
    if (done && read) break
    if (done || read) stop("Format and value string length did not match")
    if (pattern[i] == "{") {
      var [token, end] = tokenAt("parseTs", pattern, i)
      i = end + 1
      switch (token) {
        case "year": year = number(); break
        case "year/2":
          year = number(2)
          year += year > 30 ? 1900 : 2000
          break
        case "year/4": year = number(4); break
        case "month": month = number(); break
        case "month/2": month = number(2); break
        case "month/n": month = named(MONTHS) || month; break
        case "month/n/3": month = named(MONTHS, 3, 1) || month; break
        case "day": day = number(); break
        case "day/2": day = number(2); break
        case "hour":
        case "hour/ap": hour = number(); break
        case "hour/2":
        case "hour/2/ap": hour = number(2); break
        case "am/pm":
          if (hour == 12) hour = 0
          if (!match("am")) {
            if (!match("pm")) stop("Can't parse am/pm")
            hour += 12
          }
          break
        case "minute": minute = number(); break
        case "minute/2": minute = number(2); break
        case "second": second = number(); break
        case "second/2": second = number(2); break
        case "secondFraction":
        case "secondFraction/2":
        case "secondFraction/7":
          fraction = number()
          fraction /= Math.pow(10, Math.ceil(Math.log10(fraction)))
          break
        case "weekday": named(DAYS); break
        case "weekday/3": named(DAYS, 3); break
        case "weekday/2": named(DAYS, 2); break
        case "offsetDir": dir = text[j++]; break
        case "offsetHour/2": offset += number(2) * 3600; break
        case "offsetMinute/2": offset += number(2) * 60; break
        case "offsetSecond/2": offset += number(2); break
        default: stop("Invalid parse token: " + token)
      }
    } else if (pattern[i] == text[j]) {
      i++
      j++
    } else stop("Calendar format does not match at " + j)
    if (dir == "-") offset = -offset
  }
  // The date as seconds, by chrono's arithmetic: a month past twelve or a day
  // past its month's end counts on as it did there.
  var div = (a, b) => Math.trunc(a / b)
  if (month <= 2) {
    year--
    month += 12
  }
  var days = 365 * year + div(year, 4) - div(year, 100) + div(year, 400) + div(3 * (month + 1), 5) + 30 * month + day
  return (days - 719561) * 86400 + 3600 * hour + 60 * minute + second + fraction - offset
}
return {}
}
