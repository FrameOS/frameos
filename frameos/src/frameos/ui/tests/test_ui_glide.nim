import std/unittest
import frameos/ui/glide

# A box let go: its speed, how far it goes on, a slow panel's steps
# (docs/jsx-ui.md "A box let go").

proc moves(points: varargs[(int64, float32)]): seq[GlideSample] =
  for (at, y) in points:
    result.add GlideSample(at: at, p: [0'f32, y])

suite "a box let go":
  test "the speed is the finger's over its last moves":
    # Up 10 px every 10 ms: a whole pixel a millisecond, up.
    let m = moves((1000'i64, 100'f32), (1010'i64, 90'f32), (1020'i64, 80'f32), (1030'i64, 70'f32))
    let v = releaseVelocity(m, m.len, 1040, [0'f32, 60])
    check v[0] == 0 and abs(v[1] + 1) < 0.001
    # Only the last 100 ms count: a slow start does not slow a quick end.
    let late = moves((800'i64, 200'f32), (1000'i64, 190'f32), (1020'i64, 170'f32))
    check abs(releaseVelocity(late, late.len, 1040, [0'f32, 150])[1] + 1) < 0.001

  test "a finger that stopped before it lifted throws nothing":
    let m = moves((1000'i64, 100'f32), (1010'i64, 50'f32))
    check releaseVelocity(m, m.len, 1200, [0'f32, 50]) == [0'f32, 0]
    # Moves all in one instant (coalesced, or a test's) say no speed.
    let burst = moves((1000'i64, 100'f32), (1000'i64, 50'f32))
    check releaseVelocity(burst, burst.len, 1002, [0'f32, 40]) == [0'f32, 0]
    check releaseVelocity(burst, 0, 1002, [0'f32, 40]) == [0'f32, 0]

  test "it goes on as far as the finger would have, at most what the box shows":
    check flingDistance(0.1, 400) == 0 # too slow to throw
    check flingDistance(1, 400) == FlingMs
    check flingDistance(-1, 400) == -FlingMs
    check flingDistance(5, 400) == 400
    check flingDistance(-5, 400) == -400

  test "a slow panel's way is a few steps, each shorter than the last":
    check glideSteps(20) == 1 # a short drag is one jump
    check glideSteps(-100) == 2
    check glideSteps(600) == 3
    let shares = [easeOut(1 / 3), easeOut(2 / 3), easeOut(1)]
    check shares[2] == 1
    check shares[0] > shares[1] - shares[0] and shares[1] - shares[0] > shares[2] - shares[1]
    check easeOut(-1) == 0 and easeOut(2) == 1
