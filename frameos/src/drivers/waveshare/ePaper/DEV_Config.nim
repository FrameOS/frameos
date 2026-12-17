import lib/lgpio

{.passC: "-Isrc/lib".}
{.compile: "DEV_Config.c".}
{.compile: "DEV_Debug.c".}
{.compile: "DEV_Sequence.c".}
# The experimental waveforms a few panels can run (docs/epaper-waveforms.md).
{.compile: "EPD_Waveform.c".}

## Nim binding for the Waveshare hardware layer (DEV_Config.c, lgpio backed).
## The panel drivers (EPD_*.c) are compiled through their own {.compile.}
## wrappers and only ever talk to the DEV_* functions declared here.

import json
from drivers/waveshare/types import logDriverDebug, driverDebugLogsEnabled

type
  UBYTE* = uint8
  UWORD* = uint16
  UDOUBLE* = uint32

var EPD_RST_PIN* {.importc: "EPD_RST_PIN".}: cint

var EPD_DC_PIN* {.importc: "EPD_DC_PIN".}: cint

var EPD_CS_PIN* {.importc: "EPD_CS_PIN".}: cint

var EPD_CS_M_PIN* {.importc: "EPD_CS_M_PIN".}: cint

var EPD_CS_S_PIN* {.importc: "EPD_CS_S_PIN".}: cint

var EPD_BUSY_PIN* {.importc: "EPD_BUSY_PIN".}: cint

var EPD_PWR_PIN* {.importc: "EPD_PWR_PIN".}: cint

var EPD_MOSI_PIN* {.importc: "EPD_MOSI_PIN".}: cint

var EPD_SCLK_PIN* {.importc: "EPD_SCLK_PIN".}: cint


proc DEV_Digital_Write*(Pin: UWORD; Value: UBYTE) {.importc: "DEV_Digital_Write".}
proc DEV_Digital_Read*(Pin: UWORD): UBYTE {.importc: "DEV_Digital_Read".}
proc DEV_SPI_WriteByte*(Value: UBYTE) {.importc: "DEV_SPI_WriteByte".}
proc DEV_SPI_Write_nByte*(pData: ptr uint8; Len: uint32) {.
    importc: "DEV_SPI_Write_nByte".}
proc DEV_Delay_ms*(xms: UDOUBLE) {.importc: "DEV_Delay_ms".}
proc DEV_SetPinConfig*(rst: cint; dc: cint; cs: cint; cs2: cint; busy: cint;
    sclk: cint; mosi: cint; pwr: cint) {.importc: "DEV_SetPinConfig".}
proc DEV_Module_Init*(): UBYTE {.importc: "DEV_Module_Init".}
proc DEV_Module_Exit*() {.importc: "DEV_Module_Exit".}
## The experimental waveform the panel runs (EPD_Waveform.h,
## docs/epaper-waveforms.md): an EPD_WAVEFORM_* code, before the init.
proc EPD_SetWaveform*(code: cint) {.importc: "EPD_SetWaveform".}
## Its options as the frame keeps them (`name=value` pairs), after the above.
proc EPD_SetWaveformOptions*(text: cstring) {.importc: "EPD_SetWaveformOptions".}
## The quiet, in ms, a stock refresh that is owed waits for (0: none is owed),
## and "the next refresh is stock": the driver's render runs the two.
proc EPD_Waveform_StockOwed*(): cint {.importc: "EPD_Waveform_StockOwed".}
proc EPD_Waveform_StockNow*() {.importc: "EPD_Waveform_StockNow".}
proc EPD_Waveform_SinceStock*(): cint {.importc: "EPD_Waveform_SinceStock".}

type
  DEV_DebugLogFn = proc (action: cstring; extraJson: cstring) {.cdecl.}

proc DEV_SetDebugLog(fn: DEV_DebugLogFn) {.importc: "DEV_SetDebugLog".}

proc driverDebugLogBridge(action: cstring; extraJson: cstring) {.cdecl.} =
  ## Turns a C-side DEV_Debug_Log call into one JSON driver debug event.
  if not driverDebugLogsEnabled():
    return
  var payload = %*{"event": "driver:waveshare:debug", "action": $action}
  if not extraJson.isNil and extraJson.len > 0:
    try:
      let extra = parseJson("{" & $extraJson & "}")
      if extra.kind == JObject:
        for key, value in extra.pairs:
          payload[key] = value
    except CatchableError:
      payload["extra"] = %*($extraJson)
  logDriverDebug(payload)

proc installDriverDebugLog*() =
  ## Point the C drivers' DEV_Debug_Log at the frame's driver debug log when
  ## debug logging is on; leave the hook empty (cheap no-op) otherwise.
  if driverDebugLogsEnabled():
    DEV_SetDebugLog(driverDebugLogBridge)
  else:
    DEV_SetDebugLog(nil)

## Per-render busy-wait budget (DEV_Config.h): arm it before a refresh and
## disarm it after, so a wedged panel fails the render within minutes
## instead of blocking the render thread past the systemd watchdog.
proc DEV_Busy_Budget_Begin*() {.importc: "DEV_Busy_Budget_Begin".}
proc DEV_Busy_Budget_End*() {.importc: "DEV_Busy_Budget_End".}

proc DEV_TakeError(buf: cstring; len: csize_t): cint {.importc: "DEV_TakeError".}

proc raiseIfDriverError*() =
  ## The C drivers cannot unwind; they park fatal problems (busy timeouts)
  ## in DEV_Error. Raise them here so the render is recorded as failed.
  var buf = newString(256)
  if DEV_TakeError(cstring(buf), csize_t(buf.len)) != 0:
    buf.setLen(buf.cstring.len)
    raise newException(Exception, "Waveshare driver: " & buf)
