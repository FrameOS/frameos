import std/unittest
import std/math
import frameos/ui/glide

# A box let go: how fast it went, how far it goes on, how it slows
# (docs/jsx-ui.md "A box let go").

suite "a box let go":
  test "the speed is mostly the finger's last moves":
    # Up 10 px every 10 ms: soon a pixel a millisecond, up.
    var f = Finger(at: 1000)
    for i in 1 .. 4:
      f.follow([0'f32, -10], 1000 + 10 * i)
    check f.speed[0] == 0 and f.speed[1] < -0.95 and f.speed[1] > -1 and f.at == 1040
    # A slow start does not slow a quick end.
    var late = Finger(at: 1000)
    late.follow([0'f32, -10], 1200)
    for i in 1 .. 3:
      late.follow([0'f32, -20], 1200 + 20 * i)
    check late.speed[1] < -0.9

  test "moves close together are timed together":
    # Reports a few ms apart (or all at once) say nothing of a speed apart.
    var burst = Finger(at: 1000)
    burst.follow([0'f32, -10], 1000)
    burst.follow([0'f32, -10], 1003)
    check burst.speed == [0'f32, 0] and burst.at == 1000
    burst.follow([0'f32, -20], 1010)
    check abs(burst.speed[1] - -4 * 0.6) < 0.001 and burst.at == 1010

  test "it goes on as far as the finger would have, at most what the box shows":
    check flingDistance(0.1, 400) == 0 # too slow to throw
    check flingDistance(1, 400) == FlingMs
    check flingDistance(-1, 400) == -FlingMs
    check flingDistance(5, 400) == 400
    check flingDistance(-5, 400) == -400

  test "it leaves the finger at the finger's speed and slows evenly to the stop":
    # Twice as long as the way at the finger's speed: uncapped, 600 ms.
    check coastMs(FlingMs, 1) == 2 * FlingMs and coastMs(-FlingMs, -1) == 2 * FlingMs
    # A box that stops it sooner slows it harder, from the same speed.
    check coastMs(400, 5) == 160
    check coastMs(0, 3) == 0 and coastMs(10, 0) == 0
    for (way, speed) in [(FlingMs, 1'f32), (400'f32, 5'f32), (-60'f32, -0.2'f32)]:
      let coast = coastMs(way, speed)
      check coastShare(0, coast) == 0 and coastShare(coast, coast) == 1
      check coastShare(-10, coast) == 0 and coastShare(2 * coast, coast) == 1
      # Its first millisecond goes as far as the finger's last, no farther:
      # no jolt at the lift.
      let firstMs = way * coastShare(1, coast)
      checkpoint $way & " at " & $speed & ": " & $firstMs
      check abs(firstMs - speed) < abs(speed) * 0.01 and abs(firstMs) <= abs(speed)
      # Evenly slower: three quarters of the way in half the time.
      check abs(coastShare(coast / 2, coast) - 0.75) < 0.001
    check coastShare(10, 0) == 1 and coastShare(-10, 0) == 1 # no way: at rest

  test "its pictures are whole pixels apart, so what it draws is drawn from what was kept":
    # A box at a fraction stops on a whole pixel, unless an end stops it.
    check stopAt(735.9, -271.7, 1200) == 464
    check stopAt(735.9, 271.6, 1200) == 1008
    check stopAt(735.9, 600, 1000.6) == 1000.6'f32 # its end, as it is
    check stopAt(80.4, -100, 1000) == 0
    check stopAt(735.9, 0, 1200) == 735.9'f32 # not thrown that way: it stays
    # Every step on a whole pixel, none back past the start or on past the
    # stop, the stop itself at the end.
    for (start, stop) in [(735.9'f32, 464'f32), (200'f32, 621'f32), (0'f32, 1000.6'f32), (12.4'f32, 12'f32)]:
      for i in 0 .. 20:
        let at = glideAt(start, stop, i.float32 / 20)
        checkpoint $start & " to " & $stop & " at " & $i & ": " & $at
        check at >= min(start, stop) and at <= max(start, stop)
        if i == 20:
          check at == stop
        elif at != start:
          check at == round(at)
    check glideAt(0, 1000.6, 0.9999) == 1000 # not on past its end
