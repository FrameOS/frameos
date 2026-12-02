## The temp directory a frame may actually write to.
##
## Nim's `getTempDir` answers "/data/local/tmp" when compiled for Android,
## whatever TMPDIR says — and an app without root may not write there, so a
## chunked upload (and every spool) failed with EACCES. The Android app hands
## its own directory in TMPDIR; honour it. Every other host keeps stdlib's
## answer, which already reads TMPDIR.

import std/os

proc frameosTempDir*(): string =
  ## Nim's `getTempDir` answers /data/local/tmp on Android whatever TMPDIR
  ## says, and an app without root may not write there; the app hands its own
  ## directory in TMPDIR. Elsewhere this matches what stdlib picks anyway.
  let fromEnv = getEnv("TMPDIR")
  if fromEnv.len > 0: fromEnv else: getTempDir()
