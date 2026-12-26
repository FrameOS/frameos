## The non-generic halves of the embedded build's hash tables
## (patched_hashcommon.nim, patched_tableimpl.nim).
##
## std/tables copies its probe loop and its rehash into the image once per
## `Table[K, V]` pair, and the firmware has 47 pairs. Neither depends on what
## the value is: a slot is `hcode` at offset 0, then the key, then the value,
## and the only thing the loops ask of a slot's type is its size. So the slot
## size and the key's offset become arguments, and each key shape has one loop.

import std/hashes

{.push boundChecks: off, overflowChecks: off, nimcall.}

template slotAt(data: pointer, index, slotSize: int): pointer =
  cast[pointer](cast[uint](data) + cast[uint](index * slotSize))

template hcodeAt(slot: pointer): Hash =
  cast[ptr Hash](slot)[]

template layoutOf*(slotSize, keyOffset: int): int =
  ## A table's slot shape as one word: six words is what a call passes in
  ## registers on the Xtensa, and a string key already takes two of them.
  (slotSize shl 8) or keyOffset

template fosFilledHash*(hash: Hash): Hash =
  ## The hash a slot keeps for a key: 0 marks an empty slot, so std/tables
  ## keeps a key that hashes to 0 under this value (hashcommon's genHashImpl).
  when sizeof(int) < 4:
    (if hash == 0: Hash(31415) else: hash)
  else:
    (if hash == 0: Hash(314159265) else: hash)

proc fosTableProbeString*(data: pointer, slots, layout: int,
                          key: string, hash: Hash): int {.noinline, raises: [].} =
  ## The slot of `key` among `slots` of them (a power of two, or none), or
  ## `-1 - slot` for the empty slot where it would go: -1 where there are none.
  ## `hash` is the key's own, or what fosFilledHash made of it.
  if slots == 0:
    return -1
  let hc = fosFilledHash(hash)
  let mask = slots - 1
  let slotSize = layout shr 8
  let keyOffset = layout and 0xff
  var h = hc and mask
  while true:
    let slot = slotAt(data, h, slotSize)
    let filled = hcodeAt(slot)
    if filled == 0:
      return -1 - h
    if filled == hc and
        cast[ptr string](cast[uint](slot) + cast[uint](keyOffset))[] == key:
      return h
    h = (h + 1) and mask

proc fosTableProbeWord*(data: pointer, slots, layout: int,
                        key: uint, hash: Hash): int {.noinline, raises: [].} =
  ## The same for a key that is one machine word compared by value.
  if slots == 0:
    return -1
  let hc = fosFilledHash(hash)
  let mask = slots - 1
  let slotSize = layout shr 8
  let keyOffset = layout and 0xff
  var h = hc and mask
  while true:
    let slot = slotAt(data, h, slotSize)
    let filled = hcodeAt(slot)
    if filled == 0:
      return -1 - h
    if filled == hc and
        cast[ptr uint](cast[uint](slot) + cast[uint](keyOffset))[] == key:
      return h
    h = (h + 1) and mask

proc fosTableMustRehash*(dataLen, counter: int): bool {.noinline, raises: [].} =
  ## std/tables' load factor. slotsNeeded in patched_hashcommon.nim is its
  ## other half.
  (dataLen < counter + counter div 2) or (dataLen - counter < 4)

type RawTable = object
  ## How a Table starts: its seq of slots, then how many are filled.
  slots: int
  payload: pointer
  counter: int

template putSlot(probe: untyped) {.dirty.} =
  let table = cast[ptr RawTable](t)
  if table.slots == 0:
    table.counter = 0 # as std/tables sets it with the first slots
    return nil
  let index = probe(data, table.slots, layout, key, hc)
  if index >= 0:
    return slotAt(data, index, layout shr 8)
  if fosTableMustRehash(table.slots, table.counter):
    return nil
  result = slotAt(data, -1 - index, layout shr 8)

proc fosTablePutString*(t, data: pointer, layout: int,
                        key: string, hc: Hash): pointer {.noinline, raises: [].} =
  ## Where the value of `key` goes in the Table at `t`, whose slots are at
  ## `data`: the slot that holds the key, or the empty one (hcode 0) the
  ## caller is to fill, or nil when the table has to grow first: it has no
  ## slots, or one more key is past std/tables' load factor. The caller grows
  ## it and asks again, which is the order std/tables goes in: a key the
  ## table has never grows it.
  putSlot(fosTableProbeString)

proc fosTablePutWord*(t, data: pointer, layout: int,
                      key: uint, hc: Hash): pointer {.noinline, raises: [].} =
  ## The same for a key that is one machine word compared by value.
  putSlot(fosTableProbeWord)

proc fosTableRehash*(old: pointer, oldLen: int, fresh: pointer, freshLen,
                     slotSize: int) {.noinline, raises: [].} =
  ## Moves every filled slot of `old` into the empty `fresh`, then zeroes
  ## `old`: a zeroed slot is what `wasMoved` leaves, so destroying the old seq
  ## afterwards frees its block and nothing else. (A table's first slots have
  ## no old ones: `old` points at nothing then.)
  if oldLen == 0:
    return
  let mask = freshLen - 1
  for i in 0 ..< oldLen:
    let source = slotAt(old, i, slotSize)
    let hc = hcodeAt(source)
    if hc != 0:
      var h = hc and mask
      while hcodeAt(slotAt(fresh, h, slotSize)) != 0:
        h = (h + 1) and mask
      copyMem(slotAt(fresh, h, slotSize), source, slotSize)
  zeroMem(old, oldLen * slotSize)

proc fosTableBackShift*(data: pointer, mask, victim, slotSize: int) {.noinline, raises: [].} =
  ## std/tables' back-shift delete (tableimpl's delImplIdx), once the slot
  ## `victim` was emptied: each slot of the cluster after it whose home is not
  ## between the hole and itself moves into the hole, as a copy, and the slot
  ## it leaves is zeroed, which is what `move` leaves (an empty slot's key
  ## and value are never read, and destroying zeroes frees nothing).
  var
    hole = victim
    i = victim
  while true:
    i = (i + 1) and mask
    let hc = hcodeAt(slotAt(data, i, slotSize))
    if hc == 0:
      return
    let home = hc and mask
    if (i >= home and home > hole) or (home > hole and hole > i) or (hole > i and i >= home):
      continue
    copyMem(slotAt(data, hole, slotSize), slotAt(data, i, slotSize), slotSize)
    zeroMem(slotAt(data, i, slotSize), slotSize)
    hole = i

{.pop.}
