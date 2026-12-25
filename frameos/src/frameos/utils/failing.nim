## A failure as one call. A `raise newException(...)` written where it
## happens is the error object made and filled in at that place, about 30
## bytes of ESP32 flash a site more than a call (docs/esp32-image-size.md,
## "A failure is one call"). pixie's own is `failPixie`, a script's `failJs`.

proc failValue*(msg: string) {.noinline, noreturn, raises: [ValueError].} =
  raise newException(ValueError, msg)

proc failIo*(msg: string) {.noinline, noreturn, raises: [IOError].} =
  raise newException(IOError, msg)
