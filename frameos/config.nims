# begin Nimble config (version 2)
--noNimblePath
when withDir(thisDir(), system.fileExists("nimble.paths")):
  include "nimble.paths"
# end Nimble config

import std/[json, os, strutils]

# pixie is FrameOS's own fork, in the tree at frameos/pixie since 2026-11-07
# (it was https://github.com/FrameOS/pixie, pinned by nimble.lock): the UI
# layer, the damage repaint, the 565 and Gray8 surfaces and the streaming
# decoders are written on both sides of that line, so it is one repository.
# FRAMEOS_PIXIE_PATH still points the build at another checkout of it.
let frameosPixiePath = block:
  let fromEnv = getEnv("FRAMEOS_PIXIE_PATH")
  if fromEnv.len > 0: fromEnv else: thisDir() / "pixie"
let frameosZippyPath = getEnv("FRAMEOS_ZIPPY_PATH")

# nimble.paths is what `nimble setup` made of nimble.lock the day it last ran:
# a checkout set up before a pixie bump compiled against the old pixie without
# a word (2026-10-29). A locked package missing from it at the lock's checksum
# stops the build here; tools/nimble_paths.py refreshes it, and the Makefile,
# build_wasm.sh and the ESP32's build_nim.sh run that first.
if fileExists(thisDir() / "nimble.paths") and fileExists(thisDir() / "nimble.lock"):
  let nimblePaths = readFile(thisDir() / "nimble.paths")
  var stalePackages: seq[string]
  for name, package in parseJson(readFile(thisDir() / "nimble.lock"))["packages"].pairs:
    if name == "zippy" and frameosZippyPath.len > 0:
      continue # a checkout of its own, below
    let packageDir = name & "-" & package["version"].getStr() & "-" & package["checksums"]["sha1"].getStr()
    if ("/" & packageDir & "\"") notin nimblePaths:
      stalePackages.add(name)
  if stalePackages.len > 0:
    quit("frameos/nimble.paths does not match nimble.lock (" & stalePackages.join(", ") &
      "): run `python3 tools/nimble_paths.py` in frameos/", QuitFailure)

block:
  let frameosPixieSrc = frameosPixiePath / "src"
  if not dirExists(frameosPixieSrc / "pixie"):
    quit("FRAMEOS_PIXIE_PATH must point to a pixie checkout with src/pixie/ (the tree's own is frameos/pixie)", QuitFailure)

  # Nim resolves later paths first, so this must come after nimble.paths.
  switch("path", frameosPixieSrc)

if frameosZippyPath.len > 0:
  let frameosZippySrc = frameosZippyPath / "src"
  if not dirExists(frameosZippySrc / "zippy"):
    quit("FRAMEOS_ZIPPY_PATH must point to a zippy checkout with src/zippy/", QuitFailure)
  switch("path", frameosZippySrc)

when defined(frameosWasm):
  # The browser preview can simulate a device's memory ceiling, which means
  # allocations have to be counted and refusable. See
  # tools/wasm/fos_wasm_mem.c and src/wasm/patched_malloc.nim.
  patchFile("stdlib", "malloc", "src/wasm/patched_malloc")
elif defined(frameosEmbedded):
  # On FreeRTOS, Nim's -d:useMalloc allocator returns nil on exhaustion
  # without raising, turning any out-of-memory render into a null-pointer
  # crash and a device reboot. The patched malloc releases an emergency
  # PSRAM reserve (frameos_nim_glue.c) and retries the allocation; the
  # render loop sheds memory and re-arms the reserve afterwards.
  patchFile("stdlib", "malloc", "src/embedded/patched_malloc")

  # crunchy and zippy each build their own 8 KB slicing-by-8 CRC-32 table, and
  # the ROM has the same CRC-32. Point crunchy's at zippy's, and zippy's at
  # the ROM's.
  patchFile("crunchy", "crc32", "src/embedded/patched_crc32")
  patchFile("zippy", "crc", "src/embedded/patched_zippy_crc")
  # The same for MD5 (checksums' 3.3 KB Nim copy; the ROM's esp_rom_md5_*).
  patchFile("checksums", "md5", "src/embedded/patched_md5")

  # chroma's 148 CSS color names are a 256-slot compile-time Table, 9.1 KB;
  # the same names packed into one string are about 2 KB.
  patchFile("chroma", "names", "src/embedded/patched_chroma_names")

  # std/tables copies its probe loop and rehash into the image once per
  # Table[K, V] pair (47 of them); these two share them, and where a put's
  # value goes (fos_table_probe.nim).
  patchFile("stdlib", "hashcommon", "src/embedded/patched_hashcommon")
  patchFile("stdlib", "tableimpl", "src/embedded/patched_tableimpl")

  # The same for seqs: `add`, `setLen` and `shrink` per element type (338 of
  # them) share one proc that grows the block, and `delete`, `del`, `insert`
  # and `add` of a seq the ones that move the elements.
  patchFile("stdlib", "seqs_v2", "src/embedded/patched_seqs_v2")

  # The error flag read after every call that can raise is a word, not a bool:
  # a byte less of code at each check (fos_nimbase.h has the C side).
  patchFile("stdlib", "excpt", "src/embedded/patched_excpt")

  # `$float` (Dragonbox) links a 9.9 KB table of powers of ten; QuickJS's
  # js_dtoa, linked anyway, finds the same shortest digits.
  patchFile("stdlib", "dragonbox", "src/embedded/patched_dragonbox")

  # `&"...{text}..."` adds a string as it is, not through alignString with a
  # width of 0: that proc, its UTF-8 validation and `repeat` leave the image.
  patchFile("stdlib", "strformat", "src/embedded/patched/strformat")

  # A failed assert says where it is, not what it checked: the condition's
  # source text was a literal per site and module (-20.2 KB).
  patchFile("stdlib", "assertions", "src/embedded/patched/assertions")

  # base64's decode builds its error message out of line, not at nine reads.
  # (The file keeps the module's name: callers write `base64.encode`.)
  patchFile("stdlib", "base64", "src/embedded/patched/base64")

  # `parseJson(text)` reads the text where it is, not through a StringStream,
  # std/lexbase's buffer and std/parsejson's procs: the same tree and the
  # same errors (src/embedded/tests/test_patched_json.nim).
  patchFile("stdlib", "json", "src/embedded/patched/json")

when defined(testing):
  # Test binaries (testament passes -d:testing) are built without C
  # optimisation. nim.cfg's -d:release means -O3, and for a test that pulls
  # in the server or the interpreter the C compile is ~30 s of CPU at -O3
  # against ~12 s at -O0, next to a 6 s Nim frontend — on a four-core CI
  # runner compiling four tests at once that was most of a cold shard. The
  # tests themselves run a little slower (the pixel-heavy ones go from
  # tens of milliseconds to under a second), the checks are the same (this
  # is still -d:release, not -d:danger), and the warm nimcache is unaffected.
  switch("opt", "none")
  # How many gcc processes one test's build runs at once. Nim's default is
  # one per core, and tools/run_test_shard.sh already runs one test per core:
  # on a 16-core CI slot with a cold nimcache that was 16 x 16 compilers
  # against a 24 GB cap. The shard runner sets it; unset is Nim's default.
  let testParallelBuild = getEnv("FRAMEOS_TEST_PARALLEL_BUILD")
  if testParallelBuild.len > 0:
    switch("parallelBuild", testParallelBuild)
