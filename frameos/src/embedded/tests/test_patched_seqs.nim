## The embedded build's seqs (patched_seqs_v2.nim), which only frameosEmbedded
## compiles in. Built with the patch (tests/test_patched_seqs.nims): every
## seq in this binary goes through it, so the model each churn is checked
## against is a fixed array, never a seq.

import std/unittest

when not declared(fosSeqsPatched):
  {.error: "built without tests/test_patched_seqs.nims: this is testing system/seqs_v2".}

type
  Kind = enum kOne = 1, kTwo, kThree
  Small = range[3..9]
  Id = distinct int
  Box = ref object
    value: int
  Plain = object
    a: int
    b: float
  WithDefaults = object
    count: int = 7
    name: string = "seven"
    ratio: float = 0.5
  Base = object of RootObj
    tag: int
  Derived = object of Base
    extra: string
  Odd = object # size 16, alignment 8
    a: int8
    b: int64
  Tiny = object # size 3, alignment 1
    a, b, c: int8
  PlainDefaults = object # plain memory whose default is not zero
    a: int = 3
    b: float = 1.5
  Big = object # too big for setLen to hold a default of on its stack
    pad: array[40, int]
    mark: int = 5
    name: string = "big"
  BigPlain = object
    pad: array[40, int]
    mark: int = 5
  Tm {.importc: "struct tm", header: "<time.h>".} = object # a size only C knows
    tm_year: cint

proc `==`(a, b: Id): bool {.borrow.}

var freed = 0
type Tracked = object
  id: int
proc `=destroy`(x: Tracked) =
  if x.id != 0:
    inc freed

proc tag(x: Base): int = x.tag
method describe(x: ref Base): string {.base.} = "base"
method describe(x: ref Derived): string = "derived"

template checkNewSlotsAreDefault(T: typedesc) =
  block:
    var s: seq[T]
    s.setLen(5)
    check s.len == 5
    for x in s:
      check x == default(T)
    # Grown again after a shrink, the old slots must not come back.
    s.setLen(1)
    s.setLen(4)
    for x in s:
      check x == default(T)

suite "patched seqs":
  test "new slots hold each type's default":
    checkNewSlotsAreDefault(int)
    checkNewSlotsAreDefault(uint8)
    checkNewSlotsAreDefault(float)
    checkNewSlotsAreDefault(char)
    checkNewSlotsAreDefault(bool)
    checkNewSlotsAreDefault(string)
    checkNewSlotsAreDefault(seq[int])
    checkNewSlotsAreDefault(Kind)
    checkNewSlotsAreDefault(Small)
    checkNewSlotsAreDefault(Id)
    checkNewSlotsAreDefault(Box)
    checkNewSlotsAreDefault(Plain)
    checkNewSlotsAreDefault(WithDefaults)
    checkNewSlotsAreDefault((string, int))
    checkNewSlotsAreDefault((int, float))
    checkNewSlotsAreDefault(Odd)
    checkNewSlotsAreDefault(Tiny)
    checkNewSlotsAreDefault(PlainDefaults)
    checkNewSlotsAreDefault(Big)
    checkNewSlotsAreDefault(BigPlain)
    var times: seq[Tm]
    times.setLen(3)
    check times.len == 3 and times[2].tm_year == 0
    times.setLen(1)
    check times.len == 1
    # Nim 2.2's default for an enum or a range is zero, even outside it.
    var kinds: seq[Kind]
    kinds.setLen(3)
    check ord(kinds[2]) == ord(default(Kind))
    var withDefaults: seq[WithDefaults]
    withDefaults.add(WithDefaults(count: 1, name: "one"))
    withDefaults.setLen(3)
    check withDefaults[0].count == 1 and withDefaults[0].name == "one"
    check withDefaults[2].count == 7 and withDefaults[2].name == "seven" and withDefaults[2].ratio == 0.5

  test "objects with a type header keep it":
    var bases: seq[Base]
    bases.setLen(3)
    bases.add(Base(tag: 4))
    check bases[3].tag == 4
    check bases[0].tag == 0
    var refs: seq[ref Base]
    for i in 0 ..< 40:
      let d = new Derived
      d.extra = $i
      refs.add(d)
      refs.add(new Base)
    check refs[0].describe == "derived"
    check refs[1].describe == "base"
    check (ref Derived)(refs[78]).extra == "39"

  test "adds across growth, at every size and alignment":
    var odd: seq[Odd]
    var tiny: seq[Tiny]
    var bytes: seq[uint8]
    var strings: seq[string]
    for i in 0 ..< 1000:
      odd.add(Odd(a: int8(i mod 100), b: int64(i) * 1_000_000_007))
      tiny.add(Tiny(a: int8(i mod 7), b: int8(i mod 11), c: int8(i mod 13)))
      bytes.add(uint8(i and 0xff))
      strings.add("s" & $i)
    for i in 0 ..< 1000:
      check odd[i].a == int8(i mod 100) and odd[i].b == int64(i) * 1_000_000_007
      check tiny[i].a == int8(i mod 7) and tiny[i].b == int8(i mod 11) and tiny[i].c == int8(i mod 13)
      check bytes[i] == uint8(i and 0xff)
      check strings[i] == "s" & $i

  test "a literal seq is copied before it grows":
    const literal = @[1, 2, 3]
    var s = literal
    s.add(4)
    check s == @[1, 2, 3, 4]
    var t = literal
    t.setLen(5)
    check t == @[1, 2, 3, 0, 0]
    var u = literal
    u.grow(5, 9)
    check u == @[1, 2, 3, 9, 9]
    check literal == @[1, 2, 3]

  test "a churn matches a fixed-array model":
    var s: seq[string]
    var model: array[600, string]
    var modelLen = 0
    var seed = 12345
    for step in 0 ..< 20000:
      seed = (seed * 1103515245 + 12345) and 0x7fffffff
      case seed mod 4
      of 0, 1:
        if modelLen < model.len:
          s.add($step)
          model[modelLen] = $step
          inc modelLen
      of 2:
        let n = (seed div 4) mod 600
        s.setLen(n)
        for i in modelLen ..< n:
          model[i] = ""
        modelLen = n
      else:
        let n = (seed div 4) mod (modelLen + 1)
        s.shrink(n)
        modelLen = n
      check s.len == modelLen
      if s.len != modelLen:
        break
      for i in 0 ..< modelLen:
        if s[i] != model[i]:
          check s[i] == model[i]
          break

  test "dropped elements are destroyed once":
    freed = 0
    var s: seq[Tracked]
    for i in 1 .. 50:
      s.add(Tracked(id: i))
    check freed == 0
    s.setLen(20)
    check freed == 30
    s.shrink(5)
    check freed == 45
    s.setLen(10)
    check freed == 45
    for i in 5 ..< 10:
      check s[i].id == 0
    s = @[]
    check freed == 50

  test "delete, del, insert and a seq added match a fixed-array model":
    template churn(T: typedesc; make: untyped) =
      block:
        var s: seq[T]
        var model: array[300, T]
        var modelLen = 0
        var seed = 987654321
        for step {.inject.} in 0 ..< 20000:
          seed = (seed * 1103515245 + 12345) and 0x7fffffff
          let pick = seed shr 8
          case seed mod 8
          of 0, 1, 2:
            if modelLen < model.len:
              let at = pick mod (modelLen + 1)
              s.insert(make, at)
              for i in countdown(modelLen, at + 1):
                model[i] = model[i - 1]
              model[at] = make
              inc modelLen
          of 3:
            if modelLen + 3 <= model.len:
              let more = @[make, make, make]
              s.add(more)
              for i in 0 ..< 3:
                model[modelLen + i] = more[i]
              modelLen += 3
          of 4, 5:
            if modelLen > 0:
              let at = pick mod modelLen
              s.delete(at)
              for i in at ..< modelLen - 1:
                model[i] = model[i + 1]
              dec modelLen
          of 6:
            if modelLen > 0:
              let at = pick mod modelLen
              s.del(at)
              model[at] = model[modelLen - 1]
              dec modelLen
          else:
            let n = pick mod (modelLen + 1)
            s.setLen(n)
            modelLen = n
          check s.len == modelLen
          if s.len != modelLen:
            break
          for i in 0 ..< modelLen:
            if s[i] != model[i]:
              check s[i] == model[i]
              break
    churn(int, step)
    churn(string, "s" & $step)
    churn(Odd, Odd(a: int8(step mod 100), b: int64(step) * 1_000_000_007))
    churn(Tiny, Tiny(a: int8(step mod 7), b: int8(step mod 11), c: int8(step mod 13)))
    churn(seq[int], @[step, step + 1])
    churn((string, int), ($step, step))
    churn(WithDefaults, WithDefaults(count: step, name: $step))

  test "delete, del and insert destroy what they drop, once":
    freed = 0
    var s: seq[Tracked]
    for i in 1 .. 10:
      s.add(Tracked(id: i))
    s.delete(3) # 4 goes
    check freed == 1
    s.del(0) # 1 goes, 10 in its place
    check freed == 2
    check s[0].id == 10 and s.len == 8
    s.del(s.len - 1) # 9, the last one
    check freed == 3
    s.delete(s.len - 1) # 8, the last one
    check freed == 4
    s.insert(Tracked(id: 99), 2)
    s.insert(Tracked(id: 98), s.len)
    s.insert(Tracked(id: 97), 0)
    check freed == 4
    var ids: array[9, int]
    for i in 0 ..< s.len:
      ids[i] = s[i].id
    check ids == [97, 10, 2, 99, 3, 5, 6, 7, 98]
    # An insert that fails has grown the seq and, as system.nim's, never
    # lets its item go.
    expect IndexDefect:
      s.insert(Tracked(id: 50), 20)
    check freed == 4
    check s.len == 10 and s[9].id == 0
    s = @[]
    check freed == 13

  test "an index out of range raises what the stock procs raised":
    template raised(body: untyped): string =
      var said = "nothing"
      try:
        body
      except Defect as e:
        said = $e.name & ": " & e.msg
      said
    var s = @[1, 2, 3]
    var minus = -1
    let notNatural = "RangeDefect: value out of range: -1 notin 0 .. " & $high(int)
    check raised(s.delete(3)) == "IndexDefect: index out of bounds: '3' < '3' failed"
    check raised(s.delete(minus)) == notNatural
    check raised(s.del(3)) == "IndexDefect: index 3 not in 0 .. 2"
    check raised(s.del(minus)) == notNatural
    check raised(s.insert(9, minus)) == notNatural
    check s == @[1, 2, 3]
    # The stock insert has grown the seq by the time its store fails.
    check raised(s.insert(9, 5)) == "IndexDefect: index 5 not in 0 .. 3"
    check s == @[1, 2, 3, 0]
    var empty: seq[string]
    check raised(empty.delete(0)) == "IndexDefect: index out of bounds: '0' < '0' failed"
    check raised(empty.del(0)) == "IndexDefect: index out of bounds, the container is empty"
    check raised(empty.insert("x", 0)) == "nothing"
    check empty == @["x"]
    # An index that is a Natural already, and an insert that names none, are
    # still system.nim's own procs.
    let first: Natural = 0
    s.delete(first)
    s.del(first)
    s.insert(7)
    s.insert(8, first)
    check s == @[8, 7, 0, 3]

  test "a failure stops its caller where the stock procs' did":
    # `delete` is marked systemRaisesDefect in system.nim: its caller looks
    # when it returns. An index below 0 never reached `del` or `insert`: the
    # caller raised that one itself. (What `del` and `insert` raise for an
    # index past the end is seen at the caller's next check, there as here:
    # the differential run holds that, this does not.)
    var s = @[1, 2, 3]
    var past = 7
    var minus = -1
    var reached = 0
    try:
      s.delete(past)
      reached += 1
    except IndexDefect:
      discard
    try:
      s.delete(minus)
      reached += 10
    except RangeDefect:
      discard
    try:
      s.del(minus)
      reached += 100
    except RangeDefect:
      discard
    try:
      s.insert(4, minus)
      reached += 1000
    except RangeDefect:
      discard
    check reached == 0
    check s == @[1, 2, 3]

  test "a seq added to a seq":
    var a = @[1, 2, 3]
    a.add(@[4, 5])
    a.add(newSeq[int]())
    a.add(a) # itself: its block moves under the copy
    check a == @[1, 2, 3, 4, 5, 1, 2, 3, 4, 5]
    const literal = @[7, 8]
    var b: seq[int]
    b.add(literal)
    b.add(9)
    b.add([10, 11]) # an array: system.nim's own
    check b == @[7, 8, 9, 10, 11]
    var c = literal
    c.add(c)
    check c == @[7, 8, 7, 8]
    check literal == @[7, 8]
    var odd: seq[Odd]
    var oddModel: array[400, Odd]
    for round in 0 ..< 100:
      var more: seq[Odd]
      for i in 0 ..< 4:
        more.add(Odd(a: int8(round), b: int64(round * 4 + i)))
        oddModel[round * 4 + i] = more[i]
      odd.add(more)
    check odd.len == 400
    for i in 0 ..< 400:
      check odd[i] == oddModel[i]
    # Elements that own something are copied, each its own.
    var strings = @["a", "b"]
    let more = @["c", "d"]
    strings.add(more)
    strings[2].add("!")
    check strings == @["a", "b", "c!", "d"]
    check more == @["c", "d"]
    var nested = @[@[1], @[2]]
    let extra = @[@[3, 4]]
    nested.add(extra)
    nested[2].add(5)
    check nested == @[@[1], @[2], @[3, 4, 5]]
    check extra == @[@[3, 4]]
    freed = 0
    block:
      var tracked: seq[Tracked]
      tracked.add(Tracked(id: 1))
      let others = @[Tracked(id: 2), Tracked(id: 3)]
      tracked.add(others)
      check tracked.len == 3 and tracked[2].id == 3
      check freed == 0
    check freed == 5

  test "at compile time they are system.nim's own":
    const made = block:
      var s = @[1, 2, 3, 4, 5]
      var at = 1
      s.delete(at)
      s.del(0)
      s.insert(9, at)
      s.add(@[7, 8])
      var strings = @["a", "b", "c"]
      strings.delete(at)
      strings.insert("z", 0)
      strings.add(@["q"])
      strings.del(at)
      (s, strings)
    check made[0] == @[5, 9, 3, 4, 7, 8]
    check made[1] == @["z", "q", "c"]

  test "nested seqs and setLenUninit":
    var nested: seq[seq[int]]
    nested.setLen(3)
    nested[1].add(5)
    nested.add(@[7, 8])
    check nested == @[newSeq[int](), @[5], newSeq[int](), @[7, 8]]
    var raw: seq[int]
    raw.setLenUninit(4)
    check raw.len == 4
    raw.setLenUninit(2)
    check raw.len == 2
    var fresh = newSeq[string](3)
    check fresh == @["", "", ""]
