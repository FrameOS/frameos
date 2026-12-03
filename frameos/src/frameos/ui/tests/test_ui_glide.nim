import std/unittest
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

  test "it slows to the stop":
    check coastShare(0) == 0 and coastShare(CoastMs) == 1
    check coastShare(CoastMs div 2) > 0.5 # most of the way in half the time
    check coastShare(-10) == 0 and coastShare(2 * CoastMs) == 1
