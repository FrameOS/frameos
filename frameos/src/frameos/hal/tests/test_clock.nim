## hal/clock's differences of the monotonic clock against std/times'
## Duration, which they replaced in the firmware: the same whole
## milliseconds for a difference either way round, cut off toward zero.

import std/[monotimes, random, times, unittest]
import ../clock

suite "hal/clock: time between two readings of the monotonic clock":
  test "millisBetween is Duration.inMilliseconds":
    var rng = initRand(2026)
    let start = getMonoTime()
    var spans = @[0'i64, 1, -1, 999_999, 1_000_000, 1_000_001, -999_999, -1_000_000, -1_000_001,
      1_999_999_999, -1_999_999_999, 86_400_000_000_000, -86_400_000_000_000]
    for _ in 0 ..< 20_000:
      spans.add rng.rand(-5_000_000_000'i64 .. 5_000_000_000'i64)
    for span in spans:
      let later = start + initDuration(nanoseconds = span)
      check millisBetween(start, later) == (later - start).inMilliseconds
      check millisBetween(later, start) == (start - later).inMilliseconds
      check later.ticks - start.ticks == (later - start).inNanoseconds

  test "nanosSince and millisSince read the clock":
    let start = getMonoTime()
    let ns = nanosSince(start)
    let ms = millisSince(start)
    let after = (getMonoTime() - start).inNanoseconds
    check ns >= 0
    check ns <= after
    check ms >= ns div 1_000_000
    check ms <= after div 1_000_000
