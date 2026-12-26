## The embedded build's shared table probe and rehash (patched_hashcommon.nim,
## patched_tableimpl.nim), which only frameosEmbedded compiles in. Built with
## those two patched in (tests/patched_tables.nims) and run against a model
## table, so a churn of inserts, deletes and growth has to stay identical.

import std/[hashes, sets, strutils, tables]

when not declared(fosTablesPatched):
  {.error: "built without tests/test_patched_tables.nims: this is testing std/tables".}

type
  Id = distinct int
  Name = distinct string
  Box = ref object
    value: int

proc `==`(a, b: Id): bool {.borrow.}
proc `==`(a, b: Name): bool {.borrow.}
proc hash(a: Id): Hash = hash(int(a))
proc hash(a: Name): Hash = hash(string(a))

var freed = 0
type Tracked = object
  id: int
proc `=destroy`(x: Tracked) =
  if x.id != 0:
    inc freed

var failing = false
type Fragile = object
  id: int
proc `=copy`(dest: var Fragile; source: Fragile) =
  if failing:
    raise newException(ValueError, "no copy")
  dest.id = source.id

proc churn[K](makeKey: proc (i: int): K) =
  var table = initTable[K, int]()
  var model: seq[(int, int)]
  var seed = 12345
  for step in 0 ..< 4000:
    seed = int((int64(seed) * 1103515245 + 12345) and 0x7fffffff) # (int64: the test runs as a 32-bit program too)
    let i = seed mod 700
    let key = makeKey(i)
    if seed mod 5 == 0:
      table.del(key)
      for at, entry in model:
        if entry[0] == i:
          model.delete(at)
          break
    else:
      table[key] = step
      var found = false
      for at in 0 ..< model.len:
        if model[at][0] == i:
          model[at][1] = step
          found = true
      if not found:
        model.add((i, step))
    doAssert table.len == model.len
  for entry in model:
    doAssert table.hasKey(makeKey(entry[0]))
    doAssert table[makeKey(entry[0])] == entry[1]
  doAssert not table.hasKey(makeKey(100000))
  doAssert table.getOrDefault(makeKey(100000), -7) == -7

churn[string](proc (i: int): string = "key" & $i)
churn[int](proc (i: int): int = i * 31)
churn[Id](proc (i: int): Id = Id(i))
churn[Name](proc (i: int): Name = Name("n" & $i))
churn[uint16](proc (i: int): uint16 = uint16(i))

# A pointer key, by identity.
block:
  var cells: array[64, int]
  var table: Table[ptr int, int]
  for i in 0 ..< cells.len:
    table[addr cells[i]] = i
  for i in 0 ..< cells.len:
    doAssert table[addr cells[i]] == i

# Growth moves managed values: nothing freed early, nothing leaked.
block:
  var table = initTable[string, Tracked](4)
  for i in 1 .. 500:
    table["k" & $i] = Tracked(id: i)
  doAssert freed == 0, "growth destroyed a live value: " & $freed
  for i in 1 .. 500:
    doAssert table["k" & $i].id == i
  table.clear()
  doAssert freed == 500, "after clear: " & $freed

block:
  var table: Table[string, Box]
  for i in 0 .. 400:
    table[$i] = Box(value: i)
  for i in 0 .. 400:
    doAssert table[$i].value == i

# The other users of the two files.
block:
  var ordered = initOrderedTable[string, int]()
  for i in 0 .. 300:
    ordered["o" & $i] = i
  var at = 0
  for key, value in ordered:
    doAssert key == "o" & $at and value == at
    inc at
  ordered.del("o5")
  doAssert not ordered.hasKey("o5") and ordered["o6"] == 6

block:
  var seen = initHashSet[string]()
  for i in 0 .. 300:
    seen.incl("s" & $i)
  seen.excl("s3")
  doAssert seen.len == 300 and "s4" in seen and "s3" notin seen

block:
  var counts = initCountTable[string]()
  for i in 0 .. 300:
    counts.inc("c" & $(i mod 40))
  doAssert counts["c1"] == 8

try:
  discard initTable[string, int]()["missing"]
  doAssert false
except KeyError as error:
  doAssert "missing" in error.msg

# Where a value goes (fosTablePutString / fosTablePutWord): into a table
# that was never set up, one that was moved out of, one that was cleared.
block:
  var table: Table[string, int]
  doAssert table.mgetOrPut("a", 5) == 5
  table.mgetOrPut("a", 9) += 1
  doAssert table["a"] == 6 and table.len == 1
  doAssert not table.hasKeyOrPut("b", 2)
  doAssert table.hasKeyOrPut("b", 3) and table["b"] == 2
  doAssert table.mgetOrPut("c") == 0 and table.len == 3
  var taken = move(table)
  doAssert table.len == 0 and taken.len == 3
  table["again"] = 1
  doAssert table.len == 1 and table["again"] == 1 and "a" notin table
  taken.clear()
  doAssert taken.len == 0
  taken["a"] = 7
  doAssert taken.len == 1 and taken["a"] == 7

  var byNumber: Table[int, string]
  doAssert byNumber.mgetOrPut(0, "zero") == "zero"
  byNumber[0] = "none"
  byNumber[-1] = "minus"
  doAssert not byNumber.hasKeyOrPut(high(int), "most")
  doAssert byNumber.len == 3 and byNumber[0] == "none" and byNumber[high(int)] == "most"

# Writing over a key never grows the table, however full: its keys stay in
# the order they were in.
block:
  for count in [1, 2, 3, 41, 42, 43, 44, 45, 84, 85, 86, 87, 88, 300]:
    var table: Table[string, int]
    for i in 0 ..< count:
      table["k" & $i] = i
    var order: seq[string]
    for key in table.keys:
      order.add key
    for round in 0 ..< 3:
      for i in 0 ..< count:
        table["k" & $i] = -i
      for i in 0 ..< count:
        doAssert table.mgetOrPut("k" & $i, 5) == -i
      for i in 0 ..< count:
        doAssert table.hasKeyOrPut("k" & $i, 5)
    var after: seq[string]
    for key in table.keys:
      after.add key
    doAssert after == order and table.len == count

# A value written over is let go once, one put in is kept.
block:
  freed = 0
  block:
    var table: Table[string, Tracked]
    for round in 1 .. 3:
      for i in 1 .. 200:
        table["k" & $i] = Tracked(id: round * 1000 + i)
    doAssert freed == 400, "written over: " & $freed
    doAssert table.mgetOrPut("k7", Tracked(id: 5)).id == 3007
    doAssert table.hasKeyOrPut("k8", Tracked(id: 6))
    let before = freed
    table.del("k9")
    doAssert freed == before + 1 and table.len == 199
  # The two values that were not put in are let go with the rest.
  doAssert freed == 602, "at the end: " & $freed

# A value whose copy raises leaves the table as std/tables does: without it.
block:
  var table: Table[string, Fragile]
  for i in 0 ..< 40:
    table["k" & $i] = Fragile(id: i)
  let value = Fragile(id: 99)
  failing = true
  for way in 0 .. 1:
    # (A key on the heap: left in its slot by a put that failed, the rehash
    # below would lose it, which AddressSanitizer reports.)
    let key = "new" & $way
    try:
      if way == 0: discard table.mgetOrPut(key, value)
      else: discard table.hasKeyOrPut(key, value)
      doAssert false
    except ValueError:
      discard
    doAssert table.len == 40 and key notin table
  failing = false
  table["new"] = value
  doAssert table.len == 41 and table["new"].id == 99
  for i in 0 ..< 500:
    table["more" & $i] = Fragile(id: i)
  doAssert table.len == 541 and "new0" notin table and "new1" notin table

# No size is a size below none.
block:
  var raised = false
  try:
    discard initTable[string, int](-1)
  except RangeDefect:
    raised = true
  doAssert raised
  doAssert initTable[string, int](0).len == 0

# A key whose hash is 0, which marks an empty slot: std/tables keeps it under
# a hash of its own choosing, and the shared probes look for it under that.
type
  Nought = distinct int
  Blank = distinct string
proc `==`(a, b: Nought): bool {.borrow.}
proc `==`(a, b: Blank): bool {.borrow.}
proc hash(a: Nought): Hash = (if int(a) mod 3 == 0: Hash(0) else: hash(int(a)))
proc hash(a: Blank): Hash = (if string(a).len mod 3 == 0: Hash(0) else: hash(string(a)))
block:
  var byNumber: Table[Nought, int]
  var byText: Table[Blank, int]
  var ordered: OrderedTable[Blank, int]
  template text(i: int): Blank = Blank("b" & $i)
  for i in 0 ..< 300:
    byNumber[Nought(i)] = i
    byText[text(i)] = i
    ordered[text(i)] = i
  doAssert byNumber.len == 300 and byText.len == 300 and ordered.len == 300
  for i in 0 ..< 300:
    doAssert byNumber[Nought(i)] == i and Nought(i) in byNumber
    doAssert byText[text(i)] == i and byText.getOrDefault(text(i), -1) == i
    doAssert ordered[text(i)] == i
    doAssert byNumber.hasKeyOrPut(Nought(i), -1)
    doAssert byText.mgetOrPut(text(i), -1) == i
  doAssert Nought(300) notin byNumber and text(300) notin byText and text(300) notin ordered
  for i in countup(0, 299, 2):
    byNumber.del(Nought(i))
    byText.del(text(i))
    ordered.del(text(i))
  doAssert byNumber.len == 150 and byText.len == 150 and ordered.len == 150
  for i in 0 ..< 300:
    doAssert (Nought(i) in byNumber) == (i mod 2 == 1), $i
    doAssert byText.getOrDefault(text(i), -1) == (if i mod 2 == 1: i else: -1), $i
    doAssert ordered.getOrDefault(text(i), -1) == (if i mod 2 == 1: i else: -1), $i
  var sum = 0
  for key, value in byNumber:
    doAssert int(key) == value
    sum += value
  doAssert sum == 150 * 150

# At compile time std/tables' own code runs, `del` too.
const made = static:
  var table: Table[string, int]
  for i in 0 ..< 100:
    table["k" & $i] = i
  table.mgetOrPut("k3", 0) += 100
  discard table.hasKeyOrPut("new", 1)
  table.del("k50")
  var byNumber = initTable[int, string](2)
  for i in 0 ..< 40:
    byNumber[i] = $i
  byNumber.del(7)
  (table.len, table["k3"], table.getOrDefault("k50", -1), byNumber.len, byNumber[39])
doAssert made == (100, 103, -1, 39, "39")

echo "ok"
