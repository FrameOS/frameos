import json
import times
import strutils
import locks
import deques
import mummy
import assets/frame_web as frameWebAssets
import frameos/types
from frameos/config import withLiveConfigLock
from frameos/runtime_diagnostics import noteRecentLogBytes

type
  UiLogEntry* = object
    ## One of the recent logs the admin page and the hub client read.
    id*: int
    timestamp*: string
    event*: string
    line*: string

var globalFrameOS*: FrameOS
var globalFrameConfig*: FrameConfig
var globalRunner*: RunnerControl
var globalAdminSessionSalt*: cstring
var globalAdminConnectionsState*: ConnectionsState
var globalRecentLogs*: Deque[UiLogEntry]
var globalRecentLogBytes*: int
var globalRecentMetrics*: Deque[JsonNode]
var globalRecentLogsLock*: Lock
var globalRecentLogId* = 0

let frameWebIndexHtml* =
  when compiles(frameWebAssets.getAssetToStr("assets/compiled/frame_web/index.html")):
    frameWebAssets.getAssetToStr("assets/compiled/frame_web/index.html")
  else:
    frameWebAssets.getAsset("assets/compiled/frame_web/index.html")

const MAX_RECENT_LOGS* = 5000
# The text the recent logs may hold, every entry's line, event and time
# together: a few scenes that log long lines (a stack, a payload) would
# otherwise fill 5000 entries with megabytes.
const MAX_RECENT_LOG_BYTES* = 2 * 1024 * 1024
# Metrics are sampled about once a minute and only feed the admin UI charts;
# parsed JsonNodes are kept in RAM for the life of the process, so keep this
# small (500 entries covers ~8 hours).
const MAX_RECENT_METRICS* = 500
const FRAME_API_ID* = 1

proc liveConfigHandle*(): pointer =
  ## `globalFrameConfig` uncounted: reading it through this takes no
  ## reference, so no refcount of the runtime's config moves on this thread.
  {.gcsafe.}:
    cast[pointer](globalFrameConfig)

template liveConfigValue*(field: untyped): untyped =
  ## One value field (a string, a number) of the runtime's config, copied for
  ## this thread under the lock a reload swaps the config with. Read straight
  ## off `globalFrameConfig` on a worker, a string can tear across a reload.
  ## Never a ref field: a copy of one shares the runner's refcounts.
  block:
    var value: typeof(FrameConfig().field)
    withLiveConfigLock:
      let live {.cursor.} = cast[FrameConfig](liveConfigHandle())
      if live != nil:
        value = live.field
    value

proc initConnectionsState*(): ConnectionsState =
  new(result)
  initLock(result.lock)
  result.items = @[]

proc sendToAll*(state: ConnectionsState, message: string) {.gcsafe.} =
  withLock state.lock:
    for connection in state.items:
      connection.send(message)

proc addConnection*(state: ConnectionsState, websocket: WebSocket) {.gcsafe.} =
  withLock state.lock:
    state.items.add(websocket)

proc removeConnection*(state: ConnectionsState, websocket: WebSocket) {.gcsafe.} =
  withLock state.lock:
    let index = state.items.find(websocket)
    if index >= 0:
      state.items.delete(index)

proc hasConnections*(state: ConnectionsState): bool {.gcsafe.} =
  withLock state.lock:
    result = state.items.len > 0

proc frameApiId*(): int =
  FRAME_API_ID

proc setGlobalAdminSessionSalt*(salt: string) =
  let saltBuffer = cast[cstring](allocShared0(salt.len + 1))
  if salt.len > 0:
    copyMem(saltBuffer, unsafeAddr salt[0], salt.len)
  globalAdminSessionSalt = saltBuffer

proc adminSessionSalt*(): string {.gcsafe.} =
  if globalAdminSessionSalt == nil:
    return ""
  $globalAdminSessionSalt

proc parseFrameApiId*(rawId: string): int =
  try:
    return parseInt(rawId)
  except CatchableError:
    return -1

proc toUiLogEntry*(payload: SerializedLog): UiLogEntry =
  ## A log line as the recent logs keep it: values, numbered here. Kept as a
  ## JsonNode each, an entry was ten allocations and ~1.1 KB beside its text,
  ## so the 5000 the admin page shows grew a Pi's heap by 1.5 MB a round of
  ## its scenes for a dozen rounds, and the bench read that as a leak
  ## (Cloud-5, 2026-12-11). The JSON is built when somebody reads them.
  globalRecentLogId += 1
  UiLogEntry(
    id: globalRecentLogId,
    timestamp: format(fromUnix(int64(payload.timestamp)), "yyyy-MM-dd'T'HH:mm:ss'Z'", utc()),
    event: payload.event,
    line: payload.line,
  )

proc toJson*(entry: UiLogEntry): JsonNode =
  %*{
    "id": entry.id,
    "timestamp": entry.timestamp,
    "ip": "",
    "type": "webhook",
    "event": entry.event,
    "line": entry.line,
    "frame_id": FRAME_API_ID,
  }

proc toUiLog*(payload: SerializedLog): JsonNode =
  toJson(toUiLogEntry(payload))

proc metricsEntryFromLog(entry: UiLogEntry): JsonNode =
  if entry.event != "metrics" or entry.line.len == 0:
    return nil

  try:
    let payload = parseJson(entry.line)
    if payload.kind != JObject:
      return nil

    var metricsPayload = newJObject()
    for key, value in payload:
      if key != "event":
        metricsPayload[key] = value

    return %*{
      "id": $entry.id,
      "timestamp": entry.timestamp,
      "frame_id": FRAME_API_ID,
      "metrics": metricsPayload,
    }
  except CatchableError:
    return nil

proc entryBytes(entry: UiLogEntry): int =
  entry.line.len + entry.event.len + entry.timestamp.len

proc resetUiLogs*() =
  ## Empty recent logs and metrics, numbering from 1 again (the server's
  ## start, a test's).
  globalRecentLogs = initDeque[UiLogEntry]()
  globalRecentLogBytes = 0
  noteRecentLogBytes(0)
  globalRecentMetrics = initDeque[JsonNode]()
  globalRecentLogId = 0

proc storeUiLog*(entry: sink UiLogEntry) =
  ## Keeps the newest MAX_RECENT_LOGS entries, and fewer when their text is
  ## over MAX_RECENT_LOG_BYTES. Values only: the workers and the hub client
  ## read them under the lock into JsonNodes of their own (getUiLogs).
  var metricEntry = metricsEntryFromLog(entry)
  let bytes = entryBytes(entry)
  {.gcsafe.}:
    withLock globalRecentLogsLock:
      globalRecentLogs.addLast(entry)
      globalRecentLogBytes += bytes
      while globalRecentLogs.len > MAX_RECENT_LOGS or
          (globalRecentLogBytes > MAX_RECENT_LOG_BYTES and globalRecentLogs.len > 1):
        globalRecentLogBytes -= entryBytes(globalRecentLogs.popFirst())
      noteRecentLogBytes(globalRecentLogBytes)
      if metricEntry != nil:
        globalRecentMetrics.addLast(move(metricEntry))
        while globalRecentMetrics.len > MAX_RECENT_METRICS:
          discard globalRecentMetrics.popFirst()

proc storeUiLog*(logEntry: sink JsonNode) =
  ## A log entry in its JSON form (toUiLog's, a test's): kept as values.
  storeUiLog(UiLogEntry(
    id: logEntry{"id"}.getInt(0),
    timestamp: logEntry{"timestamp"}.getStr(""),
    event: logEntry{"event"}.getStr(""),
    line: logEntry{"line"}.getStr(""),
  ))
  logEntry = nil

# Both readers hand back COPIES. The array used to be built from the very
# refs still sitting in the deque, then serialised — outside the lock, on a
# mummy worker or the hub-client thread — while storeUiLog popped and freed
# the oldest of them under ORC: the same use-after-free class that took the
# auth cache down (docs/todo.md "never return a node").
proc getUiLogs*(): JsonNode =
  {.gcsafe.}:
    withLock globalRecentLogsLock:
      result = newJArray()
      for entry in globalRecentLogs:
        result.add(toJson(entry))

proc getUiMetrics*(): JsonNode =
  {.gcsafe.}:
    withLock globalRecentLogsLock:
      result = newJArray()
      for entry in globalRecentMetrics:
        result.add(copy(entry))
