# The embedded build's copy of Nim 2.2's lib/system/seqs_v2.nim (config.nims,
# patchFile, frameosEmbedded only). Nim copies `add`, `setLen` and `shrink`
# into the image once per element type, each with its own capacity check,
# its own call to grow the block and its overflow checks: 338 copies, 29 KB
# of the ESP32 firmware (2026-11-14). Here the growing is one proc for every
# type (fosSeqGrow, fosSeqSlot), and what is left per type is the store:
# `add` moves its value into the slot it is given, `setLen` hands the new
# slots' `default(T)` to one proc (fosSeqSetLen: one zeroing where a zeroed
# element is the default, which is known when compiling for some types,
# fosZeroIsDefault, and looked at when it runs for the others), and `shrink`
# destroys what it drops. Same results, element by element.
# tests/test_patched_seqs.nim.
#
# system.nim's own `delete`, `del`, `insert` and `add` of a seq to a seq are
# in system.nim itself, which no patchFile reaches: 29 copies of the first
# three (6,090 bytes, 2026-12-26) and an `add` per element type, where each
# `delete` built its IndexDefect's message and each moved its elements one at
# a time through that type's hooks. The four at the end of this file take
# their place at a call that hands them an `int` index (system's take a
# Natural, so an `int` matches these exactly and those by a conversion) or a
# seq (system's `add` takes an openArray). What they keep per type is the
# element they let go; the moving is fosSeqCloseGap, fosSeqTakeLast,
# fosSeqOpenGap and fosSeqAppend, in bytes: a seq's elements may be moved as
# bytes, which is how the block they are in is grown. A failure is raised
# where system.nim's is, and seen by the caller when system.nim's is (see
# `del` below).
when NimMajor != 2 or NimMinor != 2: # no tuple `==` in system this early
  {.error: "re-derive src/embedded/patched_seqs_v2.nim from this Nim's lib/system/seqs_v2.nim".}

#
#
#            Nim's Runtime Library
#        (c) Copyright 2017 Nim contributors
#
#    See the file "copying.txt", included in this
#    distribution, for details about the copyright.
#


# import std/typetraits
# strs already imported allocateds for us.


# Some optimizations here may be not to empty-seq-initialize some symbols, then StrictNotNil complains.
{.push warning[StrictNotNil]: off.}  # See https://github.com/nim-lang/Nim/issues/21401


## Default seq implementation used by Nim's core.
type
  NimSeqPayloadBase = object
    cap: int

  NimSeqPayload[T] = object
    cap: int
    data: UncheckedArray[T]

  NimSeqV2*[T] = object # \
    # if you change this implementation, also change seqs_v2_reimpl.nim!
    len: int
    p: ptr NimSeqPayload[T]

  NimRawSeq = object
    len: int
    p: pointer

const nimSeqVersion {.core.} = 2

# XXX make code memory safe for overflows in '*'

proc newSeqPayload(cap, elemSize, elemAlign: int): pointer {.compilerRtl, raises: [].} =
  # we have to use type erasure here as Nim does not support generic
  # compilerProcs. Oh well, this will all be inlined anyway.
  if cap > 0:
    var p = cast[ptr NimSeqPayloadBase](alignedAlloc0(align(sizeof(NimSeqPayloadBase), elemAlign) + cap * elemSize, elemAlign))
    p.cap = cap
    result = p
  else:
    result = nil

proc newSeqPayloadUninit(cap, elemSize, elemAlign: int): pointer {.compilerRtl, raises: [].} =
  # Used in `newSeqOfCap()`.
  if cap > 0:
    var p = cast[ptr NimSeqPayloadBase](alignedAlloc(align(sizeof(NimSeqPayloadBase), elemAlign) + cap * elemSize, elemAlign))
    p.cap = cap
    result = p
  else:
    result = nil

template `+!`(p: pointer, s: int): pointer =
  cast[pointer](cast[int](p) +% s)

template `-!`(p: pointer, s: int): pointer =
  cast[pointer](cast[int](p) -% s)

proc prepareSeqAdd(len: int; p: pointer; addlen, elemSize, elemAlign: int): pointer {.
    noSideEffect, tags: [], raises: [], compilerRtl.} =
  {.noSideEffect.}:
    let headerSize = align(sizeof(NimSeqPayloadBase), elemAlign)
    if addlen <= 0:
      result = p
    elif p == nil:
      result = newSeqPayload(len+addlen, elemSize, elemAlign)
    else:
      # Note: this means we cannot support things that have internal pointers as
      # they get reallocated here. This needs to be documented clearly.
      var p = cast[ptr NimSeqPayloadBase](p)
      let oldCap = p.cap and not strlitFlag
      let newCap = max(resize(oldCap), len+addlen)
      var q: ptr NimSeqPayloadBase
      if (p.cap and strlitFlag) == strlitFlag:
        q = cast[ptr NimSeqPayloadBase](alignedAlloc(headerSize + elemSize * newCap, elemAlign))
        copyMem(q +! headerSize, p +! headerSize, len * elemSize)
      else:
        let oldSize = headerSize + elemSize * oldCap
        let newSize = headerSize + elemSize * newCap
        q = cast[ptr NimSeqPayloadBase](alignedRealloc(p, oldSize, newSize, elemAlign))

      zeroMem(q +! headerSize +! len * elemSize, addlen * elemSize)
      q.cap = newCap
      result = q

proc zeroNewElements(len: int; q: pointer; addlen, elemSize, elemAlign: int) {.
    noSideEffect, tags: [], raises: [], compilerRtl.} =
  {.noSideEffect.}:
    let headerSize = align(sizeof(NimSeqPayloadBase), elemAlign)
    zeroMem(q +! headerSize +! len * elemSize, addlen * elemSize)

proc prepareSeqAddUninit(len: int; p: pointer; addlen, elemSize, elemAlign: int): pointer {.
    noSideEffect, tags: [], raises: [], compilerRtl.} =
  {.noSideEffect.}:
    let headerSize = align(sizeof(NimSeqPayloadBase), elemAlign)
    if addlen <= 0:
      result = p
    elif p == nil:
      result = newSeqPayloadUninit(len+addlen, elemSize, elemAlign)
    else:
      # Note: this means we cannot support things that have internal pointers as
      # they get reallocated here. This needs to be documented clearly.
      var p = cast[ptr NimSeqPayloadBase](p)
      let oldCap = p.cap and not strlitFlag
      let newCap = max(resize(oldCap), len+addlen)
      if (p.cap and strlitFlag) == strlitFlag:
        var q = cast[ptr NimSeqPayloadBase](alignedAlloc(headerSize + elemSize * newCap, elemAlign))
        copyMem(q +! headerSize, p +! headerSize, len * elemSize)
        q.cap = newCap
        result = q
      else:
        let oldSize = headerSize + elemSize * oldCap
        let newSize = headerSize + elemSize * newCap
        var q = cast[ptr NimSeqPayloadBase](alignedRealloc(p, oldSize, newSize, elemAlign))
        q.cap = newCap
        result = q

const fosSeqsPatched* = true ## what tests/test_patched_seqs.nim checks it was built against

const fosFillLimit = 128 ## the biggest default `setLen` holds on its stack to hand to fosSeqSetLen

# The indices below are in range by construction and the sizes those of
# blocks that exist: no bounds or overflow checks.
{.push boundChecks: off, overflowChecks: off, rangeChecks: off.}

proc fosSeqGrow(s: pointer; newLen, elemSize, elemAlign: int) {.
    noSideEffect, tags: [], raises: [].} =
  ## Grows the seq at `s`, of any element type, to `newLen` (more than it
  ## holds): the stock `setLen`'s capacity check and `prepareSeqAddUninit`.
  ## The new slots are left as they are.
  {.noSideEffect.}:
    let xu = cast[ptr NimRawSeq](s)
    let oldLen = xu.len
    if xu.p == nil or (cast[ptr NimSeqPayloadBase](xu.p).cap and not strlitFlag) < newLen:
      xu.p = prepareSeqAddUninit(oldLen, xu.p, newLen - oldLen, elemSize, elemAlign)
    xu.len = newLen

proc fosSeqSetLen(s: pointer; newLen, elemSize, elemAlign: int; value: pointer) {.
    noSideEffect, tags: [], raises: [].} =
  ## `setLen` of the seq at `s`, of any element type. Shorter is its length
  ## alone: the caller has let go of what the dropped elements owned (the
  ## stock `shrink`). Longer, each new slot gets the `elemSize` bytes at
  ## `value`, a `default(T)`: the stock `setLen`'s loop. A default owns
  ## nothing, so its bytes are the value, and where they are all zero (most
  ## types; `value` is nil where that is known when compiling) the new slots
  ## are zeroed in one go.
  {.noSideEffect.}:
    let xu = cast[ptr NimRawSeq](s)
    let oldLen = xu.len
    if newLen <= oldLen:
      xu.len = newLen
      return
    fosSeqGrow(s, newLen, elemSize, elemAlign)
    var slot = xu.p +! (align(sizeof(NimSeqPayloadBase), elemAlign) + oldLen * elemSize)
    let fresh = (newLen - oldLen) * elemSize
    var zero = true
    if value != nil:
      for i in 0 ..< elemSize:
        if cast[ptr UncheckedArray[byte]](value)[i] != 0:
          zero = false
          break
    if zero:
      zeroMem(slot, fresh)
    else:
      let stop = slot +! fresh
      while slot != stop:
        copyMem(slot, value, elemSize)
        slot = slot +! elemSize

proc fosSeqSlot(s: pointer; elemSize, elemAlign: int): pointer {.
    noSideEffect, tags: [], raises: [].} =
  ## One slot more at the end of the seq at `s`, as the stock `add` makes
  ## it: the slot's address, its bytes left as they are.
  let oldLen = cast[ptr NimRawSeq](s).len
  fosSeqGrow(s, oldLen + 1, elemSize, elemAlign)
  result = cast[ptr NimRawSeq](s).p +! (align(sizeof(NimSeqPayloadBase), elemAlign) + oldLen * elemSize)

proc fosZeroIsDefault(T: typedesc): bool {.compileTime.} =
  ## Whether a slot of zero bytes is `default(T)`. True only for types whose
  ## default cannot be anything else: never an object or a tuple (field
  ## defaults, a type header), whose default `setLen` looks at when it runs
  ## (fosSeqSetLen). Nim 2.2 gives an enum or a range zero too, even one that
  ## starts above it; the `ord` asks, in case that changes.
  ## (A tuple of such types could say true here, and 2026-12-26 that made the
  ## image 416 bytes bigger: the `setLen` of two tuples of one size is the
  ## same code while both hand over a default, and so is every table's
  ## `initTable` and `fosEnlarge` that calls it, which the fold then keeps
  ## once.)
  when T is (ref | ptr | pointer | cstring | string | seq | SomeFloat):
    true
  elif T is (SomeInteger | char | bool | enum):
    ord(default(T)) == 0
  else:
    false

proc shrink*[T](x: var seq[T]; newLen: Natural) {.tags: [], raises: [].} =
  when nimvm:
    {.cast(tags: []).}:
      setLen(x, newLen)
  else:
    #sysAssert newLen <= x.len, "invalid newLen parameter for 'shrink'"
    when not supportsCopyMem(T):
      for i in countdown(x.len - 1, newLen):
        # `reset x[i]`, without a copy of `reset` per element type.
        {.cast(noSideEffect), cast(raises: []), cast(tags: []).}:
          `=destroy`(x[i])
          `=wasMoved`(x[i])
    # XXX This is wrong for const seqs that were moved into 'x'!
    {.noSideEffect.}:
      cast[ptr NimSeqV2[T]](addr x).len = newLen

proc grow*[T](x: var seq[T]; newLen: Natural; value: T) {.nodestroy.} =
  let oldLen = x.len
  #sysAssert newLen >= x.len, "invalid newLen parameter for 'grow'"
  if newLen <= oldLen: return
  fosSeqGrow(addr x, newLen, sizeof(T), alignof(T))
  var xu = cast[ptr NimSeqV2[T]](addr x)
  for i in oldLen .. newLen-1:
    when (NimMajor, NimMinor, NimPatch) >= (2, 3, 1):
      xu.p.data[i] = `=dup`(value)
    else:
      wasMoved(xu.p.data[i])
      `=copy`(xu.p.data[i], value)

proc add*[T](x: var seq[T]; y: sink T) {.magic: "AppendSeqElem", noSideEffect, nodestroy.} =
  ## Generic proc for adding a data item `y` to a container `x`.
  ##
  ## For containers that have an order, `add` means *append*. New generic
  ## containers should also call their adding proc `add` for consistency.
  ## Generic code becomes much easier to write if the Nim naming scheme is
  ## respected.
  {.cast(noSideEffect).}:
    # .nodestroy means this assignment is compiled into a copyMem(). This is
    # fine as we know by construction that in the new slot there is nothing
    # to destroy. We also save the `wasMoved + destroy` pair for the sink
    # parameter.
    cast[ptr T](fosSeqSlot(addr x, sizeof(T), alignof(T)))[] = y

proc setLen[T](s: var seq[T], newlen: Natural) {.nodestroy.} =
  {.noSideEffect.}:
    when not supportsCopyMem(T):
      if newlen < s.len:
        shrink(s, newlen)
        return
    # Longer, or shorter with nothing to let go of.
    when fosZeroIsDefault(T):
      fosSeqSetLen(addr s, newlen, sizeof(T), alignof(T), nil)
    else:
      # (An `if`: only C knows the size of a type imported from it.)
      if sizeof(T) <= fosFillLimit:
        var value = default(T)
        fosSeqSetLen(addr s, newlen, sizeof(T), alignof(T), addr value)
      elif newlen < s.len:
        shrink(s, newlen)
      elif newlen > s.len:
        let oldLen = s.len
        fosSeqGrow(addr s, newlen, sizeof(T), alignof(T))
        var xu = cast[ptr NimSeqV2[T]](addr s)
        for i in oldLen..<newlen:
          xu.p.data[i] = default(T)

proc fosSeqCloseGap(s: pointer; i, elemSize, elemAlign: int) {.
    noSideEffect, tags: [], raises: [].} =
  ## Element `i` of the seq at `s` was let go: the ones after it move down by
  ## one and the seq is one shorter, the slot past its end zeroed. What the
  ## stock `delete`'s moves and its `setLen` leave.
  {.noSideEffect.}:
    let xu = cast[ptr NimRawSeq](s)
    let last = xu.len - 1
    let slot = xu.p +! (align(sizeof(NimSeqPayloadBase), elemAlign) + i * elemSize)
    let after = (last - i) * elemSize
    moveMem(slot, slot +! elemSize, after)
    zeroMem(slot +! after, elemSize)
    xu.len = last

proc fosSeqTakeLast(s: pointer; i, elemSize, elemAlign: int) {.
    noSideEffect, tags: [], raises: [].} =
  ## Element `i` of the seq at `s` was let go: the last one takes its place
  ## and the seq is one shorter, the slot past its end zeroed. The stock
  ## `del`.
  {.noSideEffect.}:
    let xu = cast[ptr NimRawSeq](s)
    let last = xu.len - 1
    let data = xu.p +! align(sizeof(NimSeqPayloadBase), elemAlign)
    if i != last:
      copyMem(data +! i * elemSize, data +! last * elemSize, elemSize)
    zeroMem(data +! last * elemSize, elemSize)
    xu.len = last

proc fosSeqOpenGap(s: pointer; i, elemSize, elemAlign: int): pointer {.
    noSideEffect, tags: [], raises: [].} =
  ## One slot more in the seq at `s`, the elements from `i` on moved up by
  ## one: slot `i`'s address, its bytes for the caller to write. The stock
  ## `insert`'s `setLen` and moves.
  {.noSideEffect.}:
    let xu = cast[ptr NimRawSeq](s)
    let oldLen = xu.len
    fosSeqGrow(s, oldLen + 1, elemSize, elemAlign)
    result = xu.p +! (align(sizeof(NimSeqPayloadBase), elemAlign) + i * elemSize)
    moveMem(result +! elemSize, result, (oldLen - i) * elemSize)

proc fosSeqAppend(s, payload: pointer; count, elemSize, elemAlign: int) {.
    noSideEffect, tags: [], raises: [].} =
  ## The `count` elements of the seq block at `payload`, plain memory, copied
  ## to the end of the seq at `s` (which may be that seq itself).
  {.noSideEffect.}:
    if count > 0:
      let xu = cast[ptr NimRawSeq](s)
      let oldLen = xu.len
      let header = align(sizeof(NimSeqPayloadBase), elemAlign)
      let itself = payload == xu.p
      fosSeqGrow(s, oldLen + count, elemSize, elemAlign)
      copyMem(xu.p +! (header + oldLen * elemSize),
        (if itself: xu.p else: payload) +! header, count * elemSize)

{.pop.}

# `delete` has a message of its own. The proc is generic only to be read where
# a seq is used: `$` comes later in system.nim than this file does.
proc fosSeqDeleteFail[I](i, len: I) {.noinline.} =
  ## What the stock `delete` raised for index `i` of `len` elements.
  mixin `$`
  let asNatural {.used.} = Natural(i) # RangeDefect: the call's own conversion
  raise (ref IndexDefect)(msg: "index out of bounds: '" & $i & "' < '" & $len & "' failed")

{.push boundChecks: on.}

proc fosSeqIndexFail(i: Natural; len: int) {.noinline.} =
  ## What `del` and `insert` raised for index `i` of `len` elements: the
  ## compiler's own check of an element's index, and so in its words. No
  ## element is read: the callers come here with no such index, and the seq
  ## the check looks at has a length and nothing else.
  if i >= len:
    var none = NimRawSeq(len: len, p: nil)
    discard cast[ptr seq[byte]](addr none)[][i]

{.pop.}

{.push boundChecks: off, overflowChecks: off, rangeChecks: off.}

proc delete*[T](x: var seq[T]; i: int) {.noSideEffect, systemRaisesDefect.} =
  ## system.nim's `delete(x, i: Natural)`: element `i` let go, the order kept.
  ## Marked as that one is: a caller looks for its Defect when it returns
  ## (which is when it would have seen the RangeDefect of an index below 0,
  ## raised in the caller there and in fosSeqDeleteFail here).
  mixin delete
  when nimvm:
    delete(x, Natural(i)) # system.nim's own
  else:
    if cast[uint](i) >= cast[uint](x.len):
      fosSeqDeleteFail(i, x.len)
    else:
      when not supportsCopyMem(T):
        {.cast(noSideEffect), cast(raises: []), cast(tags: []).}:
          `=destroy`(x[i])
      fosSeqCloseGap(addr x, i, sizeof(T), alignof(T))

# system.nim's `del` and `insert` are not marked: a caller does not look for
# the IndexDefect they raise until its next check, and does raise the
# RangeDefect of an index below 0 itself, before the call. So the two below
# are templates over procs that are not marked either: the index becomes a
# Natural in the caller, and the proc's Defect is seen as late as it was.

proc fosSeqDel[T](x: var seq[T]; i: Natural) {.noSideEffect.} =
  mixin del
  when nimvm:
    del(x, i) # system.nim's own
  else:
    if i >= x.len:
      fosSeqIndexFail(i, x.len)
    else:
      when not supportsCopyMem(T):
        {.cast(noSideEffect), cast(raises: []), cast(tags: []).}:
          `=destroy`(x[i])
      fosSeqTakeLast(addr x, i, sizeof(T), alignof(T))

template del*[T](x: var seq[T]; i: int) =
  ## system.nim's `del(x, i: Natural)`: element `i` let go, the last one in
  ## its place.
  fosSeqDel(x, Natural(i))

proc fosSeqInsert[T](x: var seq[T]; item: sink T; i: Natural) {.noSideEffect, nodestroy.} =
  ## `.nodestroy` as in `add`: the item's bytes go into a slot that holds
  ## nothing.
  mixin insert
  when nimvm:
    insert(x, item, i) # system.nim's own
  else:
    {.cast(noSideEffect).}:
      let oldLen = x.len
      if i > oldLen:
        # The stock one has grown the seq by the time its `x[i] = item` fails,
        # and never lets the item go: its store counted as the item's move.
        setLen(x, oldLen + 1)
        fosSeqIndexFail(i, oldLen + 1)
      else:
        cast[ptr T](fosSeqOpenGap(addr x, i, sizeof(T), alignof(T)))[] = item

template insert*[T](x: var seq[T]; item: T; i: int) =
  ## system.nim's `insert(x, item, i: Natural)`, which keeps the calls that
  ## name no index.
  fosSeqInsert(x, item, Natural(i))

proc add*[T](x: var seq[T]; y: seq[T]) {.noSideEffect.} =
  ## system.nim's `add(x, y: openArray[T])` for a seq, which is what most
  ## calls hand it: plain elements are one copy.
  {.cast(noSideEffect).}:
    when nimvm:
      let xl = x.len
      setLen(x, xl + y.len)
      for i in 0 .. high(y):
        x[xl + i] = y[i]
    else:
      when supportsCopyMem(T):
        fosSeqAppend(addr x, cast[ptr NimRawSeq](unsafeAddr y).p, y.len, sizeof(T), alignof(T))
      else:
        let oldLen = x.len
        let count = y.len
        setLen(x, oldLen + count)
        let xu = cast[ptr NimSeqV2[T]](addr x)
        let yu = cast[ptr NimSeqV2[T]](unsafeAddr y)
        for i in 0 ..< count:
          xu.p.data[oldLen + i] = yu.p.data[i]

{.pop.}

proc newSeq[T](s: var seq[T], len: Natural) =
  shrink(s, 0)
  setLen(s, len)

proc sameSeqPayload(x: pointer, y: pointer): bool {.compilerRtl, inl.} =
  result = cast[ptr NimRawSeq](x)[].p == cast[ptr NimRawSeq](y)[].p


func capacity*[T](self: seq[T]): int {.inline.} =
  ## Returns the current capacity of the seq.
  # See https://github.com/nim-lang/RFCs/issues/460
  runnableExamples:
    var lst = newSeqOfCap[string](cap = 42)
    lst.add "Nim"
    assert lst.capacity == 42

  let sek = cast[ptr NimSeqV2[T]](unsafeAddr self)
  result = if sek.p != nil: sek.p.cap and not strlitFlag else: 0

func setLenUninit*[T](s: var seq[T], newlen: Natural) {.nodestroy.} =
  ## Sets the length of seq `s` to `newlen`. `T` may be any sequence type.
  ## New slots will not be initialized.
  ##
  ## If the current length is greater than the new length,
  ## `s` will be truncated.
  ##   ```nim
  ##   var x = @[10, 20]
  ##   x.setLenUninit(5)
  ##   x[4] = 50
  ##   assert x[4] == 50
  ##   x.setLenUninit(1)
  ##   assert x == @[10]
  ##   ```
  {.noSideEffect.}:
    if newlen < s.len:
      shrink(s, newlen)
    elif newlen > s.len:
      fosSeqGrow(addr s, newlen, sizeof(T), alignof(T))

{.pop.}  # See https://github.com/nim-lang/Nim/issues/21401
