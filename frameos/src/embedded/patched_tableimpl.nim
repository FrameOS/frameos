# The embedded build's copy of Nim 2.2's lib/pure/collections/tableimpl.nim
# (config.nims, patchFile, frameosEmbedded only). What is changed: a plain
# Table grows through fosEnlarge, one small generic around the non-generic
# fosTableRehash, instead of its own copy of the reinsertion loop per pair;
# one keyed by a string or a machine word finds where a key's value goes in
# fosTablePutString / fosTablePutWord (fosPutSlot), so `[]=`, `mgetOrPut` and
# `hasKeyOrPut` keep per pair only what depends on the pair: the hash, the
# stores of the key and the value, and the count; and an index that came
# from the probe, or from a loop over the slots, is not checked against the
# slots again. See docs/esp32-image-size.md.
when (NimMajor, NimMinor) != (2, 2):
  {.error: "re-derive src/embedded/patched_tableimpl.nim from this Nim's lib/pure/collections/tableimpl.nim".}

from ./fos_table_probe import fosTableRehash, fosTableBackShift,
  fosTablePutString, fosTablePutWord

#
#
#            Nim's Runtime Library
#        (c) Copyright 2015 Andreas Rumpf
#
#    See the file "copying.txt", included in this
#    distribution, for details about the copyright.
#

# An `include` file for the different table implementations.

include hashcommon

const
  defaultInitialSize* = 32

template rawGetDeepImpl() {.dirty.} =   # Search algo for unconditional add
  genHashImpl(key, hc)
  var h: Hash = hc and maxHash(t)
  while isFilled(t.data[h].hcode):
    h = nextTry(h, maxHash(t))
  result = h

template rawInsertImpl() {.dirty.} =
  data[h].key = key
  data[h].val = val
  data[h].hcode = hc

{.push boundChecks: off, overflowChecks: off.}

proc rawGetDeep[X, A](t: X, key: A, hc: var Hash): int {.inline, outParamsAt: [3], raises: [].} =
  rawGetDeepImpl()

proc rawInsert[X, A, B](t: var X, data: var KeyValuePairSeq[A, B],
                     key: A, val: sink B, hc: Hash, h: Hash) =
  rawInsertImpl()

const fosTablesPatched* = true ## what the test checks it was built against

const fosDefaultSlots = slotsNeeded(defaultInitialSize)

{.push rangeChecks: off.}

proc fosEnlarge[T](t: var T) =
  ## Twice the slots, or the first ones of a table that has none. (No range
  ## check on the new length: slots are two words or more each, so a seq of
  ## them that doubled past `high(int)` would not have fitted in memory.)
  var n: typeof(t.data)
  newSeq(n, if len(t.data) == 0: fosDefaultSlots else: len(t.data) * growthFactor)
  swap(t.data, n)
  {.push boundChecks: off.}
  fosTableRehash(unsafeAddr n[0], n.len, unsafeAddr t.data[0], t.data.len,
    sizeof(n[0]))
  {.pop.}

{.pop.}

template fosSharesPut(t: typed, A: typedesc): bool =
  # A plain Table (an OrderedTable threads its slots on `next`, a
  # SharedTable's are not a seq) with a key the shared probes compare.
  typeof(t.data) is seq and not compiles(t.first) and
    (distinctBase(A, true) is string or fosIsWordKey(A))

proc fosPutSlot[T, A](t: var T, key: A, hc: Hash): pointer {.inline.} =
  ## The slot the value of `key` goes into: the one that has the key, or an
  ## empty one (hcode 0) for the caller to fill and count. fos_table_probe.nim
  ## reads the table through its first words: its seq of slots, its counter.
  when offsetOf(T, data) != 0 or offsetOf(T, counter) != 2 * sizeof(int):
    {.error: "fos_table_probe.nim's RawTable is not how this table starts".}
  while true:
    when distinctBase(A, true) is string:
      result = fosTablePutString(addr t, unsafeAddr t.data[0], fosLayout(t),
        string(key), hc)
    else:
      result = fosTablePutWord(addr t, unsafeAddr t.data[0], fosLayout(t),
        cast[uint](key), hc)
    if result != nil:
      break
    fosEnlarge(t)

{.pop.}

template fosGrow(enlarge, t: untyped) =
  # An OrderedTable threads its slots on `next` and has to walk them in order;
  # a SharedTable's data is not a seq.
  when nimvm:
    enlarge(t)
  else:
    when typeof(t.data) is seq and not compiles(t.first):
      fosEnlarge(t)
    else:
      enlarge(t)

template checkIfInitialized() =
  if t.dataLen == 0:
    when typeof(t.data) is seq:
      # initImpl at a size known here: no range check, nothing to propagate.
      t.counter = 0
      newSeq(t.data, fosDefaultSlots)
      when compiles(t.first):
        t.first = -1
        t.last = -1
    else:
      initImpl(t, defaultInitialSize)

template addImpl(enlarge) {.dirty.} =
  checkIfInitialized()
  if mustRehash(t): fosGrow(enlarge, t)
  var hc: Hash
  var j = rawGetDeep(t, key, hc)
  rawInsert(t, t.data, key, val, hc, j)
  inc(t.counter)

template maybeRehashPutImpl(enlarge, val) {.dirty.} =
  # Every caller has done checkIfInitialized.
  {.push boundChecks: off, overflowChecks: off.}
  if mustRehash(t):
    fosGrow(enlarge, t)
    index = rawGetKnownHC(t, key, hc)
  index = -1 - index                  # important to transform for mgetOrPutImpl
  rawInsert(t, t.data, key, val, hc, index)
  inc(t.counter)
  {.pop.}

template putImplStock(enlarge) {.dirty.} =
  checkIfInitialized()
  var hc: Hash = default(Hash)
  var index = rawGet(t, key, hc)
  {.push boundChecks: off.}
  if index >= 0: t.data[index].val = val
  else: maybeRehashPutImpl(enlarge, val)
  {.pop.}

template putImpl(enlarge) {.dirty.} =
  when fosSharesPut(t, typeof(t.data[0].key)):
    when nimvm:
      putImplStock(enlarge)
    else:
      # The stores in rawInsert's order, the count after them as there. (A
      # `[]=` owns its value: it is moved in, and no copy can fail.)
      {.push overflowChecks: off.}
      let fosHc = genHash(key)
      let fosSlot = cast[ptr typeof(t.data[0])](fosPutSlot(t, key, fosHc))
      if fosSlot.hcode == 0:
        fosSlot.key = key
        fosSlot.val = val
        fosSlot.hcode = fosHc
        inc(t.counter)
      else:
        fosSlot.val = val
      {.pop.}
  else:
    putImplStock(enlarge)

template mgetOrPutImplStock(enlarge) {.dirty.} =
  checkIfInitialized()
  var hc: Hash = default(Hash)
  var index = rawGet(t, key, hc)
  if index < 0:
    # not present: insert (flipping index)
    when declared(val):
      maybeRehashPutImpl(enlarge, val)
    else:
      maybeRehashPutImpl(enlarge, default(B))
  # either way return modifiable val
  {.push boundChecks: off.} # the probe's slot, or the one just filled
  result = t.data[index].val
  {.pop.}

template mgetOrPutImpl(enlarge) {.dirty.} =
  when fosSharesPut(t, typeof(t.data[0].key)):
    when nimvm:
      mgetOrPutImplStock(enlarge)
    else:
      {.push overflowChecks: off.}
      let fosHc = genHash(key)
      let fosSlot = cast[ptr typeof(t.data[0])](fosPutSlot(t, key, fosHc))
      if fosSlot.hcode == 0:
        # The value is copied before anything is stored, as the one handed to
        # rawInsert was: a copy that raises leaves the slot as it found it.
        when declared(val):
          var fosVal = val
        else:
          var fosVal = default(B)
        fosSlot.key = key
        fosSlot.val = fosVal
        fosSlot.hcode = fosHc
        inc(t.counter)
      result = fosSlot.val
      {.pop.}
  else:
    mgetOrPutImplStock(enlarge)

# template mgetOrPutDefaultImpl(enlarge) {.dirty.} =
#   checkIfInitialized()
#   var hc: Hash = default(Hash)
#   var index = rawGet(t, key, hc)
#   if index < 0:
#     # not present: insert (flipping index)
#     maybeRehashPutImpl(enlarge, default(B))
#   # either way return modifiable val
#   result = t.data[index].val

template hasKeyOrPutImplStock(enlarge) {.dirty.} =
  checkIfInitialized()
  var hc: Hash = default(Hash)
  var index = rawGet(t, key, hc)
  if index < 0:
    result = false
    maybeRehashPutImpl(enlarge, val)
  else: result = true

template hasKeyOrPutImpl(enlarge) {.dirty.} =
  when fosSharesPut(t, typeof(t.data[0].key)):
    when nimvm:
      hasKeyOrPutImplStock(enlarge)
    else:
      {.push overflowChecks: off.}
      let fosHc = genHash(key)
      let fosSlot = cast[ptr typeof(t.data[0])](fosPutSlot(t, key, fosHc))
      result = fosSlot.hcode != 0
      if not result:
        var fosVal = val # (copied first, as in mgetOrPutImpl)
        fosSlot.key = key
        fosSlot.val = fosVal
        fosSlot.hcode = fosHc
        inc(t.counter)
      {.pop.}
  else:
    hasKeyOrPutImplStock(enlarge)

# delImplIdx is KnuthV3 Algo6.4R adapted to i=i+1 (from i=i-1) which has come to
# be called "back shift delete".  It shifts elements in the collision cluster of
# a victim backward to make things as-if the victim were never inserted in the
# first place.  This is desirable to keep things "ageless" after many deletes.
# It is trickier than you might guess since initial probe (aka "home") locations
# of keys in a cluster may collide and since table addresses wrap around.
#
# A before-after diagram might look like ('.' means empty):
#   slot:   0   1   2   3   4   5   6   7
# before(1)
#   hash1:  6   7   .   3   .   5   5   6  ; Really hash() and msk
#   data1:  E   F   .   A   .   B   C   D  ; About to delete C @index 6
# after(2)
#   hash2:  7   .   .   3   .   5   6   6  ; Really hash() and msk
#   data2:  F   .   .   A   .   B   D   E  ; After deletion of C
#
# This lowers total search depth over the whole table from 1+1+2+2+2+2=10 to 7.
# Had the victim been B@5, C would need back shifting to slot 5.  Total depth is
# always lowered by at least 1, e.g. victim A@3.  This is all quite fast when
# empty slots are frequent (also needed to keep insert/miss searches fast) and
# hash() is either fast or avoided (via `.hcode`).  It need not compare keys.
#
# delImplIdx realizes the above transformation, but only works for dense Linear
# Probing, nextTry(h)=h+1.  This is not an important limitation since that's the
# fastest sequence on any CPU made since the 1980s. { Performance analysis often
# overweights "key cmp" neglecting cache behavior, giving bad ideas how big/slow
# tables behave (when perf matters most!).  Comparing hcode first means usually
# only 1 key cmp is needed for *any* seq.  Timing only predictable activity,
# small tables, and/or integer keys often perpetuates such bad ideas. }

template delImplIdxStock(t, i, makeEmpty, cellEmpty, cellHash) =
  let msk = maxHash(t)
  if i >= 0:
    dec(t.counter)
    block outer:
      while true:         # KnuthV3 Algo6.4R adapted for i=i+1 instead of i=i-1
        var j = i         # The correctness of this depends on (h+1) in nextTry
        var r = j         # though may be adaptable to other simple sequences.
        makeEmpty(i)                     # mark current EMPTY
        {.push warning[UnsafeDefault]:off.}
        reset(t.data[i].key)
        reset(t.data[i].val)
        {.pop.}
        while true:
          i = (i + 1) and msk            # increment mod table size
          if cellEmpty(i):               # end of collision cluster; So all done
            break outer
          r = cellHash(i) and msk        # initial probe index for key@slot i
          if not ((i >= r and r > j) or (r > j and j > i) or (j > i and i >= r)):
            break
        when defined(js):
          t.data[j] = t.data[i]
        else:
          t.data[j] = move(t.data[i]) # data[j] will be marked EMPTY next loop

template delImplIdx(t, i, makeEmpty, cellEmpty, cellHash) =
  when compiles(t.data[0].hcode):
    when nimvm:
      delImplIdxStock(t, i, makeEmpty, cellEmpty, cellHash)
    else:
      # A Table's slots (hcode first, 0 is empty): the victim is emptied and
      # reset here, and the slots after it move back in fosTableBackShift,
      # one loop for every pair, each slot it leaves zeroed as `move` leaves
      # it. No check of `i` against the slots, which it is one of (the
      # probe's answer), nor of the count, which counted that slot.
      {.push boundChecks: off, overflowChecks: off.}
      if i >= 0:
        dec(t.counter)
        makeEmpty(i)
        {.push warning[UnsafeDefault]:off.}
        reset(t.data[i].key)
        reset(t.data[i].val)
        {.pop.}
        fosTableBackShift(unsafeAddr t.data[0], maxHash(t), i, sizeof(t.data[0]))
      {.pop.}
  else:
    delImplIdxStock(t, i, makeEmpty, cellEmpty, cellHash)

template delImpl(makeEmpty, cellEmpty, cellHash) {.dirty.} =
  var hc: Hash
  var i = rawGet(t, key, hc)
  delImplIdx(t, i, makeEmpty, cellEmpty, cellHash)

template delImplNoHCode(makeEmpty, cellEmpty, cellHash) {.dirty.} =
  if t.dataLen > 0:
    var i: Hash = hash(key) and maxHash(t)
    while not cellEmpty(i):
      if t.data[i].key == key:
        delImplIdx(t, i, makeEmpty, cellEmpty, cellHash)
        break
      i = nextTry(i, maxHash(t))

template clearImpl() {.dirty.} =
  {.push boundChecks: off.} # the loop's own bound
  for i in 0 ..< t.dataLen:
    when compiles(t.data[i].hcode): # CountTable records don't contain a hcode
      t.data[i].hcode = 0
    {.push warning[UnsafeDefault]:off.}
    reset(t.data[i].key)
    reset(t.data[i].val)
    {.pop.}
  {.pop.}
  t.counter = 0

template ctAnd(a, b): bool =
  when a:
    when b: true
    else: false
  else: false

proc fosSlotsFor(size: int): Natural {.noinline, used.} =
  ## slotsNeeded, with the two range checks a caller made around it (of the
  ## size asked for, of the length a seq gets), once for every table type.
  slotsNeeded(size)

template initImpl(result: typed, size: int) =
  when ctAnd(declared(SharedTable), typeof(result) is SharedTable):
    let correctSize = slotsNeeded(size)
    init(result, correctSize)
  else:
    let correctSize = fosSlotsFor(size)
    result.counter = 0
    newSeq(result.data, correctSize)
    when compiles(result.first):
      result.first = -1
      result.last = -1

template insertImpl() = # for CountTable
  if t.dataLen == 0: initImpl(t, defaultInitialSize)
  if mustRehash(t): enlarge(t)
  ctRawInsert(t, t.data, key, val)
  inc(t.counter)

# (`index` is the probe's answer: a slot there is.)
template getOrDefaultImpl(t, key): untyped =
  mixin rawGet
  var hc: Hash
  var index = rawGet(t, key, hc)
  {.push boundChecks: off.}
  if index >= 0: result = t.data[index].val
  {.pop.}

template getOrDefaultImpl(t, key, default: untyped): untyped =
  mixin rawGet
  var hc: Hash
  var index = rawGet(t, key, hc)
  {.push boundChecks: off.}
  result = if index >= 0: t.data[index].val else: default
  {.pop.}

template dollarImpl(): untyped {.dirty.} =
  if t.len == 0:
    result = "{:}"
  else:
    result = "{"
    for key, val in pairs(t):
      if result.len > 1: result.add(", ")
      result.addQuoted(key)
      result.add(": ")
      result.addQuoted(val)
    result.add("}")

template equalsImpl(s, t: typed) =
  if s.counter == t.counter:
    # different insertion orders mean different 'data' seqs, so we have
    # to use the slow route here:
    for key, val in s:
      if not t.hasKey(key): return false
      if t.getOrDefault(key) != val: return false
    return true
  else:
    return false
