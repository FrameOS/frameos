## Management hub client for cloud-managed frames (docs/cloud-frames.md).
##
## When ./state/cloud_link.json says `"mode": "managed"`, a background thread
## dials `wss://{provider}{ws_path}` (or the enrollment's `ws_url`, where it
## gave one that holds: `managementSocketUrl`) with the link Bearer token, proves
## possession of the device Ed25519 key (hello → challenge → auth → ready) and
## then serves the restricted verb set.
##
## The restricted profile is structural: this module implements the complete
## verb list from the wire spec and nothing else. There is no shell verb, no
## arbitrary file read/write verb, no SSH anything, no compiled-scene deploy —
## the code for those capabilities simply does not exist here, so no
## provider-side compromise or configuration flag can reach them. The only
## file access is the asset verb family (`assets_list`/`asset_get` plus the
## write verbs `asset_put`/`asset_put_chunk`/`asset_mkdir`/`asset_delete`/
## `asset_rename`):
## resolved and bounded on-device inside the assets directory
## (admin_api_assets_routes' resolveAssetPath — the same guard the local
## Assets panel uses), with writes additionally refused for dot-directories
## (`.frameos`, `.thumbs` — the device's own plumbing). `scenes_get` reads one
## more thing, the frame's own interpreted scenes (server/api.nim
## deviceScenesPayload) — what the local admin's scene export hands over, and
## nothing a path in the message could widen. Anything outside the
## verb table is answered with `unknown_verb` and audit-logged through the
## normal log pipeline (`cloud:audit`).
##
## Service API keys are the one thing this socket never carries. A frame
## holding `settings:services` FETCHES them over its own bounded HTTPS request
## (cloud/service_settings.nim) at every `ready`, on the zero-payload
## `refresh_service_settings` nudge, and on a slow staleness timer; the
## provider's `403 insufficient_scope` on that fetch — not the local scope
## list, which is additive and never forgets — is what a revocation means, and
## it deletes all six cloud-owned settings groups from frame.json.
##
## Frames keep working when the provider is down: this thread only ever pushes
## data out and reacts to messages; rendering, schedules and the local admin
## never wait on it. A demoted or unreachable link leaves the last pushed
## scenes rendering. After `HubAuthFailureLimit` consecutive 401/authentication
## rejections the link is reset to disconnected (the provider revoked us) and
## the device returns to standalone — scenes untouched, loud log line emitted.

import base64
import checksums/sha1
import json
import locks
import options
import os
import strutils
import times
import std/atomics
import std/math
import std/random
import std/asyncdispatch
import frameos/scene_app
import std/asyncnet
import std/httpclient
import std/net as std_net
when defined(ssl):
  import std/openssl
import std/uri
import ws

import frameos/channels
from frameos/config import currentFrameConfigGeneration, withLiveConfigLock
import frameos/device_setup
import frameos/events
import frameos/interpreter
import frameos/js_runtime/app_runtime
import frameos/local_access
import frameos/scene_image_store
import frameos/scenes
from frameos/utils/tls_client import clientTlsContext
import frameos/server/api
import frameos/server/settings_apply
import frameos/setup as frameSetup
import frameos/server/routes/admin_api_assets_routes
import frameos/server/state
import frameos/types
import frameos/upgrade
import frameos/utils/http_client
import ./device_flow
import ./enrollment
from frameos/sound import soundLooks
import ./identity
import ./link_rules
import ./link_state
import ./contract
import ./scene_guard
import ./service_settings

# Tests and other importers keep reaching CLOUD_REFUSED_APP_KEYWORDS /
# refusedCloudAppKeyword through this module.
export scene_guard

const
  # The redial window's ends on this host. The rule (the doubling, the delay
  # drawn from its upper half, what a rejection is and the three in a row that
  # demote) is the one every host has: cloud/fos_cloud_link.h, link_rules.nim.
  HubBackoffMinSeconds = 3.0
  HubBackoffMaxSeconds = 60.0
  HubHandshakeTimeoutMs = 20_000
  HubRecvTickMs = 500
  HubAuthFailureLimit = CloudRejectionsMax
  HubLogBatchMaxLines = 100
  HubLogBatchMaxSeconds = 2.0
  HubStateCheckSeconds = 2.0
  HubEnrollBackoffMinSeconds = 30.0
  HubEnrollBackoffMaxSeconds = 600.0
  HubGetLogsDefaultLimit = 200
  HubGetLogsMaxLimit = 1000
  # The hub pings every 30s and drops sockets that miss a pong
  # (cloud/apps/frame-hub/src/hub.ts). A link that has delivered nothing at all
  # — not even a pong — for three heartbeat windows is dead in a way TCP has
  # not noticed yet (NAT rebind, silent middlebox, sleeping provider), so the
  # device gives up on it and reconnects instead of waiting for the kernel.
  HubIdleTimeoutSeconds = 90.0
  HubPingIntervalSeconds = 30.0
  # Largest inbound message we will assemble. A real `set_scenes` push carries
  # the node graphs of at most a handful of scenes (assets live in the store,
  # not in the payload), so 4 MiB is orders of magnitude more than the wire
  # contract needs while still fitting on the smallest supported device.
  HubMaxInboundBytes = 4 * 1024 * 1024
  # Ed25519 challenge: the hub mints 32 raw random bytes (link_rules.nonceOk).
  HubMinNonceBytes = CloudNonceMinBytes
  # Asset verbs (docs/cloud-frames.md): the reference provider stores at most
  # this much per file, so reading more would only be thrown away — refuse
  # with `too_large` instead. Chunks stay comfortably inside the hub's 4 MiB
  # frame cap even after the ~4/3 base64 inflation.
  HubMaxAssetFileBytes* = 8 * 1024 * 1024
  HubAssetChunkRawBytes = 1024 * 1024
  # Listing bound. The provider caps the stored listing JSON at 256 KiB; 5000
  # entries of typical paths sit under that while covering any sane assets
  # folder. Over the cap the listing says `truncated: true` — never a silent
  # stop (a partial listing that looks complete is worse than none).
  HubMaxAssetListEntries* = 5000
  # `asset_put` rides a single inbound frame, so the raw payload must survive
  # base64 inflation plus envelope inside HubMaxInboundBytes. 2.5 MiB raw ≈
  # 3.4 MiB encoded. Bigger files ride `asset_put_chunk` (below), one chunk of
  # at most this size per frame.
  HubMaxAssetUploadBytes* = 2_621_440
  # `asset_put_chunk` assembles a file across frames, so its ceiling is a disk
  # question, not a frame-size one. 64 MiB covers the biggest bundled font
  # (NotoColorEmoji, 10.7 MB) several times over and any photo a scene would
  # want; a video that needs more belongs on the card, not on the socket.
  HubMaxChunkedUploadBytes* = 64 * 1024 * 1024
  # upload_id is a filename component on the device: [A-Za-z0-9_-], bounded.
  HubMaxUploadIdLen* = 64
  # Service settings (docs/cloud-frames.md): the contract's own triggers are a
  # pull at every `ready` and a pull per `refresh_service_settings` nudge. This
  # slow timer is the "whenever the device decides its copy may be stale" leg —
  # it only matters for a frame that stays connected for days and missed a
  # nudge, and each pull is conditional, so a no-op costs one 304.
  HubServiceSettingsIntervalSeconds = 6 * 60 * 60.0
  # A pull that failed for a reason that says nothing about this device (429,
  # 5xx, DNS/TLS hiccup, a full disk) comes back long before the staleness
  # timer would: the frame is otherwise happily connected and may be rendering
  # with a key the owner already replaced.
  HubServiceSettingsRetrySeconds = 300.0

# Declarative settings a provider may push, straight from the contract
# (docs/cloud-frames-contract.json → contract_gen.nim): every key maps onto
# an existing frame.json field through the same persist path the local admin
# uses. The cloud, the SPA and the ESP32 firmware read the same document, so
# "which keys, which ranges, from which firmware version" is declared once.
# A provider gates each key on the frame's reported `frameos_version`
# (`since` in the contract), because a frame on older firmware refuses the
# WHOLE verb on a key it does not know (see handleSetSettings): one new key
# in the push would take `name` and `interval` down with it.
const CLOUD_SETTINGS_ALLOWLIST* = profileAllowlist(LinuxProfile)

# The display drivers copy these into their own context at init
# (drivers/drivers.nim): a palette, a partial-refresh policy or a button map
# only takes effect on the next start. A push carrying one of them restarts
# the runtime after persisting instead of reloading it — the process comes
# straight back (systemd), the panel re-inits with the new values.
const CLOUD_SETTINGS_RESTART_KEYS* = profileRestartKeys(LinuxProfile)

# maxHttpResponseBytes is a per-request memory bound on a Pi Zero as much as
# a policy knob, so the provider cannot lift it past what the platform's
# default already allows — the contract's ceiling must stay that default.
const CloudMaxHttpResponseBytesCeiling* = DefaultMaxHttpResponseBytes
static:
  doAssert CLOUD_SETTINGS_ALLOWLIST.len > 0
  doAssert "max_http_response_bytes" in CLOUD_SETTINGS_ALLOWLIST

# CLOUD_REFUSED_APP_KEYWORDS / refusedCloudAppKeyword moved to
# cloud/scene_guard.nim (re-exported below): the scene registry now re-checks
# persisted cloud-origin payloads at load time, and scenes.nim cannot import
# this module.

type
  CloudHubAuthError* = object of CatchableError

  AssetReadResult* = object
    ## One asset read for `asset_get`. `error` is empty on success and one of
    ## the wire contract's per-verb errors otherwise (invalid_path, not_found,
    ## is_directory, too_large, read_failed). `data` holds the raw bytes —
    ## base64 happens at chunking time, never here. `detail` never reaches the
    ## provider: the wire carries the fixed code, the frame's own log carries
    ## why — without it a failed thumbnail and an unreadable file are the same
    ## word, `read_failed`, and neither says which.
    error*: string
    detail*: string
    data*: string
    contentType*: string
    mtime*: BiggestInt

  CloudVerbContext* = ref object
    ## Everything handleCloudVerb needs, injected so tests can stub the side
    ## effects and assert on them.
    frameConfig*: FrameConfig
    scopes*: seq[string]
    scenesChecksum*: string
    ## Returns false when the runtime event queue was full and the event was
    ## dropped, so verbs that must not be acked optimistically can say so.
    sendEventFn*: proc(event: string, payload: JsonNode, origin: EventOrigin): bool {.gcsafe.}
    persistSettingsFn*: proc(payload: JsonNode) {.gcsafe.}
    # "Would persisting this payload change anything?" — the guard that lets
    # an idempotent set_settings redelivery be acked without a config reload
    # (which re-inits the scene and re-renders the panel). nil means "assume
    # yes", i.e. the old always-reload behaviour.
    settingsChangedFn*: proc(payload: JsonNode): bool {.gcsafe.}
    # A push that switches the display driver needs driver setup (overlays,
    # /boot/config.txt, maybe a reboot) before the runtime comes back, not
    # just a restart. The plan runs BEFORE the persist and returns the merged
    # frame.json the job applies, as text; "" when the push leaves the driver
    # alone or the platform has no driver setup. nil = never plan one.
    driverSetupPlanFn*: proc(payload: JsonNode): string {.gcsafe.}
    # Queues that job (server/settings_apply.nim). It restarts the runtime
    # itself once setup is done — or reboots the frame, if setup asks to.
    queueDriverSetupFn*: proc(configJson: string) {.gcsafe.}
    persistChecksumFn*: proc(checksum: string) {.gcsafe.}
    getLogsFn*: proc(): JsonNode {.gcsafe.}
    getMetricsFn*: proc(): JsonNode {.gcsafe.}
    getStateFn*: proc(): JsonNode {.gcsafe.}
    ## Returns {"assets": [{path,size,mtime,is_dir}…], "truncated": bool} with
    ## paths relative to the assets directory (docs/cloud-frames.md).
    listAssetsFn*: proc(): JsonNode {.gcsafe.}
    readAssetFn*: proc(path: string, thumb: bool): AssetReadResult {.gcsafe.}
    ## Write verbs. writeAssetFn returns the stored entry as
    ## {"path" (relative), "size", "mtime", "is_dir"}; all four raise
    ## ValueError for a path the guard refuses and OSError for a filesystem
    ## failure — the handlers translate those into wire errors.
    writeAssetFn*: proc(path: string, data: string): JsonNode {.gcsafe.}
    ## `asset_put_chunk`: write `data` at `offset` into the part named by
    ## `uploadId`; with a non-empty `finalPath` also move the finished part
    ## there and return the stored entry (like writeAssetFn), otherwise
    ## return {"received": <part size>}. Raises ValueError("chunk_gap") when
    ## `offset` is past what has landed, ValueError for a guard refusal and
    ## OSError for filesystem trouble.
    putAssetChunkFn*: proc(uploadId: string, offset: BiggestInt, data: string,
                           finalPath: string): JsonNode {.gcsafe.}
    mkdirAssetFn*: proc(path: string) {.gcsafe.}
    deleteAssetFn*: proc(path: string) {.gcsafe.}
    renameAssetFn*: proc(src: string, dst: string) {.gcsafe.}
    ## The current rendered image for `image_get` (error "no_image" until the
    ## first render).
    getImageFn*: proc(): AssetReadResult {.gcsafe.}
    ## `scenes_get`: every interpreted scene the frame holds, as
    ## {"scenes": [...], "skipped_compiled": N} with public scene ids
    ## (server/api.nim deviceScenesPayload). nil = the verb is unsupported.
    getScenesFn*: proc(): JsonNode {.gcsafe.}
    ## Accepts a `refresh_service_settings` nudge. The verb acks on ACCEPTANCE,
    ## never on completion: the fetch is an HTTPS request on the device's own
    ## schedule (see pullServiceSettings), and a failed fetch must not look
    ## like a refused verb.
    refreshServiceSettingsFn*: proc() {.gcsafe.}
    ## Accepts a `notify_update_available` nudge. Acks on ACCEPTANCE, like the
    ## service-settings refresh: the upgrade itself runs detached and reports
    ## through the upgrade status file and shipped logs, never through the
    ## ack. Must be idempotent — hub delivery is at-least-once.
    requestUpgradeFn*: proc() {.gcsafe.}
    rebootFn*: proc() {.gcsafe.}
    auditFn*: proc(payload: JsonNode) {.gcsafe.}

  CloudVerbReply* = object
    ack*: JsonNode
    extra*: seq[JsonNode]

  SessionEndReason = enum
    sessionDisconnected
    sessionAuthRejected
    sessionDemoted
    sessionStopped

  HubLinkSnapshot = object
    managed: bool
    providerUrl: string
    wsPath: string
    wsUrl: string ## the enrollment's `ws_url`, "" for the `ws_path` flow
    accessToken: string
    scopes: seq[string]
    scenesChecksum: string
    frameId: string
    generation: int

# ---------------------------------------------------------------------------
# Link state helpers
# ---------------------------------------------------------------------------

proc frameIdFromState(state: JsonNode): string =
  ## The provider mints the frame id; it is a string on every provider we know,
  ## but a numeric id must not silently become "".
  let node = state{"frame_id"}
  if node == nil or node.kind == JNull:
    ""
  elif node.kind == JString:
    node.getStr("")
  else:
    $node

proc snapshotLink(): HubLinkSnapshot {.gcsafe.} =
  {.gcsafe.}:
    withLock cloudLinkLock:
      let state = loadCloudLinkState()
      result = HubLinkSnapshot(
        managed: isManagedLink(state),
        providerUrl: providerUrlFromState(state),
        wsPath: state{"ws_path"}.getStr(DEFAULT_MANAGED_WS_PATH),
        wsUrl: state{"ws_url"}.getStr(""),
        accessToken: state{"access_token"}.getStr(""),
        # Minus the telemetry scopes while the admin page's "ship logs and
        # metrics" switch is off: the push loops gate on this list.
        scopes: effectiveLinkScopes(state),
        scenesChecksum: state{"scenes_checksum"}.getStr(""),
        frameId: frameIdFromState(state),
        generation: currentCloudLinkGeneration(),
      )

proc persistScenesChecksum(checksum: string) {.gcsafe.} =
  {.gcsafe.}:
    withLock cloudLinkLock:
      let state = loadCloudLinkState()
      state["scenes_checksum"] = %checksum
      saveCloudLinkState(state)

proc persistProviderScopes*(scopes: seq[string], accessToken: string): bool {.gcsafe.} =
  ## Union the scopes the provider announced in its `ready` message into the
  ## link state. Additive on purpose (removals arrive as a fresh enroll or a
  ## link reset, never silently): older enroll responses under-reported the
  ## grant as just frame:managed, so this is how an already-enrolled frame
  ## learns it may send telemetry. Returns true when anything changed; the
  ## save bumps the link generation, which the session loop already watches.
  ##
  ## Only into the link the session was opened for (`accessToken`, still
  ## managed): a `ready` that lands after the local admin unlinked the frame
  ## mid-handshake adds nothing, where it used to write the provider's scopes
  ## into the disconnected link file.
  ##
  ## Only the scopes this frame takes from a provider
  ## (link_state.scopesTakenFromProvider): what its local admin asked for
  ## when the link was made, and the three a managing provider may add
  ## (service keys, logs, metrics). A `ready` that announces `auth:login` on
  ## a link that never asked for it adds nothing, and is logged.
  {.gcsafe.}:
    if scopes.len == 0:
      return false
    var refused: seq[string]
    withLock cloudLinkLock:
      let state = loadCloudLinkState()
      if not isManagedLink(state) or state{"access_token"}.getStr("") != accessToken:
        return false
      let existing = state{"scope"}.getStr("")
      let taken = scopesTakenFromProvider(state, scopes, managed = true)
      for scope in scopes:
        if scope notin taken and scope notin refused:
          refused.add(scope)
      let merged = unionScopeString(existing, taken.join(" "))
      if merged != existing:
        state["scope"] = %merged
        saveCloudLinkState(state)
        result = true
    if refused.len > 0:
      log(%*{"event": "cloud:hub:scopesRefused", "scopes": refused.join(" ")})

proc providerExemptHostPort(providerUrl: string): string =
  ## "host:port" for the provider's own API endpoint. The local admin linked
  ## this provider deliberately (possibly a dev provider on the LAN), so its
  ## exact endpoint stays reachable while the private-network deny is active.
  ## Read as the ESP32 reads its own (`fos_url_host_port`): nothing is exempt
  ## for an address that is no plain host and port.
  providerHostPort(providerUrl)

var
  ## Cached link half of the policy. The hub thread calls the proc below every
  ## ~2s and the local admin toggle must apply immediately, but the link state
  ## only ever changes with a generation bump — so re-parse cloud_link.json
  ## then, not on every tick.
  policyCacheLock: Lock
  policyCacheGeneration = -1
  policyCacheManaged = false
  policyCacheExempt: seq[string]

initLock(policyCacheLock)

proc refreshLocalNetworkPolicy*(frameConfig: FrameConfig) {.gcsafe.} =
  ## Recomputes the managed-frame private-network HTTP deny
  ## (utils/http_client.nim): active iff the frame is cloud-managed — or
  ## still running provider-pushed scenes after losing the link — and its
  ## local network access is off (frameos/local_access.nim: turned on with
  ## the code from the panel). Called at startup, whenever the hub thread
  ## observes link-state or config changes, by the routes and the verb that
  ## change local network access, and (via uploadedScenesChangedHook)
  ## whenever the uploaded scene set is replaced; standalone and
  ## backend-managed frames always end up with the policy off.
  ##
  ## The scene-origin term closes the demotion hole: demoteManagedLink keeps
  ## rendering the provider's last-pushed scenes, and before origin was
  ## recorded that meant those scenes kept running with the deny switched
  ## off. Now the deny follows the scenes, not the link — replacing them
  ## locally (or via a backend deploy) is what lifts it.
  {.gcsafe.}:
    # Sampled before the (possibly cached) read so a save that races us always
    # leaves the cache key behind the state file, never ahead of it.
    let generation = currentCloudLinkGeneration()
    var managed = false
    var exempt: seq[string] = @[]
    withLock policyCacheLock:
      if generation != policyCacheGeneration:
        let link = snapshotLink()
        policyCacheManaged = link.managed
        policyCacheExempt = @[]
        if link.managed:
          let hostPort = providerExemptHostPort(link.providerUrl)
          if hostPort.len > 0:
            policyCacheExempt.add(hostPort)
          # The socket's own endpoint where the enrollment named one
          # (`ws_url`), as the ESP32 exempts both.
          if wsUrlOk(link.wsUrl, link.providerUrl):
            let socketHostPort = providerHostPort(link.wsUrl, ws = true)
            if socketHostPort.len > 0 and socketHostPort != hostPort:
              policyCacheExempt.add(socketHostPort)
        policyCacheGeneration = generation
      managed = policyCacheManaged
      exempt = policyCacheExempt
    let localOverride = lanAccessEnabled(frameConfig)
    # Computed outside the generation cache: the uploaded scene set changes
    # independently of the link state.
    let providerScenes = cloudUploadedScenesResident()
    # Keyed on who installed the scenes (the cloud), not on where a scene
    # came from: until 2026.10.16 a store-origin scene (origin.storeSceneId)
    # armed the deny on any frame, but provenance is not something the frame
    # can keep true across copies and imports. What a scene reaches for is
    # shown when it is installed (frontend/src/utils/sceneAccess.ts).
    setLocalNetworkPolicy((managed or providerScenes) and not localOverride, exempt)

proc demoteManagedLink(reason: string) {.gcsafe.} =
  ## Persistent 401: the provider revoked this frame. Return to standalone —
  ## keep rendering the last pushed scenes, never touch them. The LAN deny
  ## deliberately survives this: refreshLocalNetworkPolicy keys on the
  ## persisted scene origin, so provider-pushed scenes keep their network
  ## restrictions until the local admin (or a backend deploy) replaces them.
  {.gcsafe.}:
    withLock cloudLinkLock:
      let state = loadCloudLinkState()
      resetLinkState(state, pollError = reason)
      saveCloudLinkState(state)
    log(%*{"event": "cloud:hub:demoted", "reason": reason,
           "message": "Cloud link reset after repeated authentication failures; " &
                      "frame returns to standalone and keeps rendering. " &
                      "Re-enroll from the local admin page to reconnect."})

# ---------------------------------------------------------------------------
# Payload builders
# ---------------------------------------------------------------------------

proc helloStatePayload*(frameConfig: FrameConfig, scenesChecksum: string): JsonNode {.gcsafe.} =
  ## The `hello`-shaped body used by hello, `state` messages and get_state.
  {.gcsafe.}:
    let (sceneId, states) = getAllPublicStates()
    result = %*{
      "frameos_version": installedFrameOSVersion(),
      "hardware": hardwarePayload(frameConfig),
      "states": states,
      "active_scene": sceneId.string,
      "scenes_checksum": scenesChecksum,
      # How many interpreted scenes this frame holds, whoever put them there.
      # With an empty scenes_checksum it is how a provider learns that a frame
      # which just joined already runs scenes of its own, and that a
      # `scenes_get` is worth asking. The registry count, not a disk read:
      # this payload also rides every `state` message.
      "scene_count": dynamicSceneCount(),
    }

proc defaultReboot() {.gcsafe.} =
  {.gcsafe.}:
    rebootSystemDetached()

proc defaultRequestUpgrade() {.gcsafe.} =
  ## The `notify_update_available` implementation on the full/Pi profile:
  ## run the device's own signed upgrade flow, detached, exactly as the local
  ## admin's POST /api/upgrade does (frameos/upgrade.nim). The provider
  ## supplied no URL and none would be used — scheduleFrameOSUpgrade fetches
  ## the configured release archive and verifies the minisign signature
  ## itself. Delivery is at-least-once, so a repeat while one is in flight is
  ## a logged no-op, and an already-current install resolves to `up_to_date`.
  ##
  ## Everything after "scheduled" happens in another process; the session loop
  ## watches upgrade-status.json and logs what that process reports.
  {.gcsafe.}:
    if frameOSUpgradeInFlight():
      log(%*{"event": "cloud:upgrade", "status": "skipped", "detail": "already_in_flight"})
      return
    try:
      discard scheduleFrameOSUpgrade()
      log(%*{"event": "cloud:upgrade", "status": "scheduled",
             "current_version": installedFrameOSVersion()})
    except CatchableError as error:
      log(%*{"event": "cloud:upgrade", "status": "error", "detail": error.msg})

proc hiddenAssetPath(relPath: string): bool =
  ## Dotfiles and dot-directories (".thumbs" above all) are local plumbing the
  ## admin panel does not list either — keep them off the wire.
  for component in relPath.split('/'):
    if component.len > 0 and component[0] == '.':
      return true
  false

proc defaultListAssets(): JsonNode {.gcsafe.} =
  ## The `assets_list` payload: the admin panel's listing, with paths made
  ## relative to the assets directory — the provider must never learn (or be
  ## asked to echo back) the device's filesystem layout.
  {.gcsafe.}:
    var entries = newJArray()
    var truncated = false
    for item in frameAssetsPayload():
      let relPath = relativeAssetPath(item{"path"}.getStr(""))
      if relPath.len == 0 or hiddenAssetPath(relPath):
        continue
      if entries.len >= HubMaxAssetListEntries:
        truncated = true
        break
      var entry = copy(item)
      entry["path"] = %relPath
      entries.add(entry)
    result = %*{"assets": entries}
    if truncated:
      result["truncated"] = %true

proc defaultReadAsset(path: string, thumb: bool): AssetReadResult {.gcsafe.} =
  {.gcsafe.}:
    var fullPath: string
    try:
      fullPath = resolveAssetPath(path)
    except CatchableError:
      return AssetReadResult(error: "invalid_path")
    # A scene snapshot lives in memory (scene_image_store.nim); one an older
    # runtime left on the card is still read.
    let memorySavedAt = sceneImageMemorySavedAt(fullPath)
    if memorySavedAt < 0:
      if dirExists(fullPath):
        return AssetReadResult(error: "is_directory")
      if not fileExists(fullPath):
        return AssetReadResult(error: "not_found")
      # Pre-read size gate for originals. Thumbnails are generated small, and
      # getAssetPayload's own 50 MiB ceiling still bounds a pathological one.
      if not thumb and getFileSize(fullPath) > HubMaxAssetFileBytes:
        return AssetReadResult(error: "too_large")
    let (status, _, body) = getAssetPayload(path, thumb)
    if status != Http200:
      # The route answers failures as JSON; keep its wording for the log.
      var detail = $status
      try:
        let parsed = parseJson(body)
        if parsed.kind == JObject:
          detail = parsed{"detail"}.getStr(detail) & (
            if parsed{"error"}.getStr("").len > 0: ": " & parsed{"error"}.getStr() else: "")
      except CatchableError:
        discard
      return AssetReadResult(
        error: if status == Http413: "too_large" else: "read_failed",
        detail: detail)
    if body.len > HubMaxAssetFileBytes:
      return AssetReadResult(error: "too_large")
    AssetReadResult(
      data: body,
      # Thumbnails are always the generated 320x320 preview; originals go by
      # extension (same table getAssetPayload uses for its own header).
      contentType: if thumb: ThumbnailContentType else: contentTypeForFilePath(fullPath),
      mtime: if memorySavedAt >= 0: memorySavedAt.BiggestInt
             else: getFileInfo(fullPath).lastWriteTime.toUnix())

proc defaultWriteAsset(path: string, data: string): JsonNode {.gcsafe.} =
  ## Store one uploaded file. resolveAssetUploadPath sanitizes the filename
  ## component exactly like the local admin upload does, so the provider
  ## cannot smuggle path tricks through the name; the returned path is the
  ## relative path actually written.
  {.gcsafe.}:
    let (dir, name, ext) = splitFile(path)
    var payload = saveAssetUploadPayload(dir, name & ext, data)
    payload["path"] = %relativeAssetPath(payload{"path"}.getStr(""))
    payload

proc defaultPutAssetChunk(uploadId: string, offset: BiggestInt, data: string,
                          finalPath: string): JsonNode {.gcsafe.} =
  ## One `asset_put_chunk` write. The part lives outside the assets directory
  ## (the admin upload temp root) until the final chunk moves it into place,
  ## so a half-uploaded file is never listable or renderable.
  {.gcsafe.}:
    let received = writeAssetUploadChunk(uploadId, offset, data)
    if finalPath.len == 0:
      return %*{"received": received}
    var payload = finishAssetUploadChunks(uploadId, finalPath)
    payload["path"] = %relativeAssetPath(payload{"path"}.getStr(""))
    payload

var
  ## Set by the `refresh_service_settings` verb (and cleared by the session
  ## loop once the pull starts). The nudge is advisory, so accepting it is
  ## nothing but this flag — the ack goes out immediately and the HTTPS fetch
  ## happens on the session's own schedule.
  serviceSettingsPullRequested: Atomic[bool]
  ## ETag of the copy currently on disk, remembered for the next
  ## If-None-Match. Hub-thread only. Not persisted: a restart costs one full
  ## response, and a stale ETag would be worse than none.
  serviceSettingsEtag = ""

proc requestServiceSettingsPull*() {.gcsafe.} =
  serviceSettingsPullRequested.store(true, moRelaxed)

proc defaultCloudVerbContext*(frameConfig: FrameConfig, scopes: seq[string],
                              scenesChecksum: string): CloudVerbContext {.gcsafe.} =
  {.gcsafe.}:
    let config = frameConfig
    CloudVerbContext(
      frameConfig: frameConfig,
      scopes: scopes,
      scenesChecksum: scenesChecksum,
      sendEventFn: proc(event: string, payload: JsonNode, origin: EventOrigin): bool {.gcsafe.} =
        # Same bounded enqueue as channels.sendEvent, but the caller learns
        # whether the event actually made it: a dropped `uploadScenes` must not
        # be acked as a successful deploy (the provider would never re-push).
        # The runner gets its own copy of the payload: this thread goes on
        # reading the command it came in (channels.nim, isolatedPayload).
        trySendEvent(event, payload, origin),
      persistSettingsFn: proc(payload: JsonNode) {.gcsafe.} =
        {.gcsafe.}:
          persistFrameApiUpdate(payload),
      settingsChangedFn: proc(payload: JsonNode): bool {.gcsafe.} =
        {.gcsafe.}:
          frameApiUpdateChangesConfig(payload),
      driverSetupPlanFn: proc(payload: JsonNode): string {.gcsafe.} =
        {.gcsafe.}:
          if not payload.hasKey("device"):
            return ""
          # The same decision the on-device admin save makes
          # (frame_api_routes.nim): driver setup when the driver changes on
          # a host OS that has one.
          let preview = previewFrameApiUpdate(payload)
          if sjDriverSetup in settingsJobsFor(preview.change, preview.next{"mode"}.getStr("")):
            $preview.next
          else:
            "",
      queueDriverSetupFn: proc(configJson: string) {.gcsafe.} =
        {.gcsafe.}:
          queueSettingsJobs(@[sjDriverSetup], configJson),
      persistChecksumFn: proc(checksum: string) {.gcsafe.} =
        persistScenesChecksum(checksum),
      getLogsFn: proc(): JsonNode {.gcsafe.} =
        getUiLogs(),
      getMetricsFn: proc(): JsonNode {.gcsafe.} =
        getUiMetrics(),
      getStateFn: proc(): JsonNode {.gcsafe.} =
        helloStatePayload(config, snapshotLink().scenesChecksum),
      listAssetsFn: proc(): JsonNode {.gcsafe.} =
        {.gcsafe.}:
          defaultListAssets(),
      readAssetFn: proc(path: string, thumb: bool): AssetReadResult {.gcsafe.} =
        {.gcsafe.}:
          defaultReadAsset(path, thumb),
      writeAssetFn: proc(path: string, data: string): JsonNode {.gcsafe.} =
        {.gcsafe.}:
          defaultWriteAsset(path, data),
      putAssetChunkFn: proc(uploadId: string, offset: BiggestInt, data: string,
                            finalPath: string): JsonNode {.gcsafe.} =
        {.gcsafe.}:
          defaultPutAssetChunk(uploadId, offset, data, finalPath),
      mkdirAssetFn: proc(path: string) {.gcsafe.} =
        {.gcsafe.}:
          createAssetDirectory(path),
      deleteAssetFn: proc(path: string) {.gcsafe.} =
        {.gcsafe.}:
          deleteAssetEntry(path),
      renameAssetFn: proc(src: string, dst: string) {.gcsafe.} =
        {.gcsafe.}:
          renameAssetEntry(src, dst),
      getImageFn: proc(): AssetReadResult {.gcsafe.} =
        {.gcsafe.}:
          try:
            AssetReadResult(data: getLastImagePng(), contentType: "image/png",
                            mtime: epochTime().BiggestInt)
          except CatchableError:
            AssetReadResult(error: "no_image"),
      getScenesFn: proc(): JsonNode {.gcsafe.} =
        {.gcsafe.}:
          deviceScenesPayload(),
      refreshServiceSettingsFn: proc() {.gcsafe.} =
        requestServiceSettingsPull(),
      requestUpgradeFn: proc() {.gcsafe.} =
        defaultRequestUpgrade(),
      rebootFn: proc() {.gcsafe.} =
        defaultReboot(),
      auditFn: proc(payload: JsonNode) {.gcsafe.} =
        log(payload),
    )

# ---------------------------------------------------------------------------
# Scene payload validation
# ---------------------------------------------------------------------------

proc validateInterpretedScenesPayload*(scenes: JsonNode): tuple[ok: bool, error: string] {.gcsafe.} =
  ## A managed frame only ever accepts interpreted node-graph JSON. Any app
  ## node that ships Nim source without a JS implementation is a compiled /
  ## source-only app and gets the whole payload refused (`not_interpreted`) —
  ## those remain the domain of the self-hosted backend.
  if scenes == nil or scenes.kind != JArray or scenes.len == 0:
    return (false, "invalid_scenes")
  {.gcsafe.}:
    for scene in scenes:
      if scene == nil or scene.kind != JObject:
        return (false, "invalid_scenes")
      let apps = scene{"apps"}
      let nodes = sceneNodes(scene)
      if nodes == nil or nodes.kind != JArray:
        continue
      for node in nodes:
        if node == nil or node.kind != JObject:
          continue
        if node{"type"}.getStr("") != "app":
          continue
        let data = node{"data"}
        var sources: JsonNode = nil
        if data != nil and data.kind == JObject:
          sources = data{"sources"}
        if (sources == nil or sources.kind != JObject) and
            apps != nil and apps.kind == JObject and data != nil and data.kind == JObject:
          let keyword = data{"keyword"}.getStr("")
          if keyword.len > 0 and apps{keyword} != nil and apps{keyword}.kind == JObject:
            sources = apps{keyword}{"sources"}
        if sources != nil and sources.kind == JObject:
          var hasNimSource = false
          for filename in sources.keys:
            if filename.endsWith(".nim"):
              hasNimSource = true
              break
          if hasNimSource and not hasJsAppSource(sources):
            return (false, "not_interpreted")
    # Finally require the payload to parse as interpreted scene inputs — the
    # same parser the uploaded-scenes hot-reload path uses.
    try:
      if parseInterpretedSceneInputs($scenes).len == 0:
        return (false, "invalid_scenes")
    except CatchableError:
      return (false, "invalid_scenes")
  (true, "")

proc expectedActiveSceneId(scenes: JsonNode, requestedSceneId = ""): string =
  ## updateUploadedScenesFromPayload activates the payload's `sceneId` when it
  ## names one of the pushed scenes (the first scene otherwise) — mirror that
  ## choice here.
  if scenes.kind == JArray and scenes.len > 0 and scenes[0].kind == JObject:
    if requestedSceneId.len > 0:
      for scene in scenes:
        if scene.kind == JObject and scene{"id"}.getStr("") == requestedSceneId:
          return requestedSceneId
    return scenes[0]{"id"}.getStr("")
  ""

# ---------------------------------------------------------------------------
# Verb dispatcher
# ---------------------------------------------------------------------------

proc ackOk(id: JsonNode): JsonNode =
  result = %*{"type": "ack", "ok": true}
  if id != nil and id.kind != JNull:
    result["id"] = id

proc ackError(id: JsonNode, error: string): JsonNode =
  result = %*{"type": "ack", "ok": false, "error": error}
  if id != nil and id.kind != JNull:
    result["id"] = id

proc audit(ctx: CloudVerbContext, verb: string, ok: bool, error = "") =
  var payload = %*{"event": "cloud:audit", "verb": verb, "ok": ok}
  if error.len > 0:
    payload["error"] = %error
  if not ctx.auditFn.isNil:
    ctx.auditFn(payload)

proc hasScope(ctx: CloudVerbContext, scope: string): bool =
  scope in ctx.scopes

proc handleSetScenes(ctx: CloudVerbContext, id: JsonNode, msg: JsonNode): CloudVerbReply =
  let scenes = msg{"scenes"}
  let checksum = msg{"checksum"}.getStr("")
  let (ok, error) = validateInterpretedScenesPayload(scenes)
  if not ok:
    ctx.audit("set_scenes", false, error)
    return CloudVerbReply(ack: ackError(id, error))
  let refused = refusedCloudAppKeyword(scenes)
  if refused.len > 0:
    ctx.audit("set_scenes", false, "app_not_allowed: " & refused)
    return CloudVerbReply(ack: ackError(id, "app_not_allowed"))
  # The workspace's "preview on frame" flow names which pushed scene to
  # activate and seeds its public state; the runtime's uploadScenes handler
  # honors both keys (runner.nim), so pass them through untouched.
  #
  # "source" is the runtime origin stamp: the DEVICE marks everything that
  # arrives over this verb as provider-pushed — never trusting a key inside
  # the payload — and updateUploadedScenesFromPayload persists it with the
  # scenes. It is what keeps the LAN deny up after a demotion and what the
  # load-time refused-app re-check keys on. Local admin uploads carry no
  # source and read back as "local".
  var eventPayload = %*{"scenes": scenes, "source": "cloud"}
  let requestedSceneId = msg{"scene_id"}.getStr("")
  if requestedSceneId.len > 0:
    eventPayload["sceneId"] = %requestedSceneId
  let state = msg{"state"}
  if state != nil and state.kind == JObject:
    eventPayload["state"] = copy(state)
  # Idempotency guard, mirroring set_settings: the checksum covers the whole
  # payload, so a redelivery of exactly what this frame already applied (the
  # "also push scenes & settings" tick with nothing changed, or at-least-once
  # redelivery after a reconnect) has nothing to do — re-uploading would
  # re-init the scene and re-render the panel for a no-op. Only skipped when
  # the message ALSO asks for no scene switch and carries no state seed;
  # either of those is new work even under an unchanged checksum. The ack and
  # scene_ack still go out — that is what reconciles the provider's sync row.
  if checksum.len > 0 and checksum == ctx.scenesChecksum and
      requestedSceneId.len == 0 and (state == nil or state.kind != JObject):
    ctx.audit("set_scenes", true)
    # The runtime was not touched, so report the scene it is ACTUALLY showing
    # — the payload's default would be a guess that goes wrong the moment the
    # user has switched scenes since the last real push.
    let currentActive =
      if ctx.getStateFn.isNil: expectedActiveSceneId(scenes, requestedSceneId)
      else: ctx.getStateFn(){"active_scene"}.getStr(expectedActiveSceneId(scenes, requestedSceneId))
    var unchangedAck = %*{"type": "scene_ack", "checksum": checksum,
                          "active_scene": currentActive}
    if id != nil and id.kind != JNull:
      unchangedAck["id"] = id
    return CloudVerbReply(ack: ackOk(id), extra: @[unchangedAck])
  if not ctx.sendEventFn("uploadScenes", eventPayload, eoCloud):
    # The runtime queue was full, so the deploy never happened. Acking ok here
    # (and persisting the checksum) would tell the provider the frame is up to
    # date forever; a retryable error makes it push again instead.
    ctx.audit("set_scenes", false, "queue_full")
    return CloudVerbReply(ack: ackError(id, "queue_full"))
  ctx.scenesChecksum = checksum
  if not ctx.persistChecksumFn.isNil:
    ctx.persistChecksumFn(checksum)
  ctx.audit("set_scenes", true)
  var sceneAck = %*{"type": "scene_ack", "checksum": checksum,
                    "active_scene": expectedActiveSceneId(scenes, requestedSceneId)}
  if id != nil and id.kind != JNull:
    sceneAck["id"] = id
  CloudVerbReply(ack: ackOk(id), extra: @[sceneAck])

# ---------------------------------------------------------------------------
# set_settings value validation
# ---------------------------------------------------------------------------

proc validateCloudSetting*(key: string, value: JsonNode): bool =
  ## Is `value` an acceptable value for allowlisted setting `key` on this
  ## profile? The device is the security boundary, so every allowlisted key
  ## has a rule in the contract — including the original six, whose
  ## provider-side validators are generated from the same document. Anything
  ## this rejects fails the WHOLE verb with `invalid_settings`
  ## (docs/cloud-frames.md).
  value != nil and validateContractSetting(LinuxProfile, key, value)

proc applySystemTimeZone(timeZone: string) {.gcsafe.} =
  ## frame.json's timeZone drives the scheduler and the Nim apps, but QuickJS
  ## `Date` and anything else on libc localtime() read /etc/localtime — which
  ## only `frameos setup` used to write. Keep the two in step whenever the
  ## zone changes at runtime. Best effort: logged, never fatal.
  {.gcsafe.}:
    try:
      # The zone is joined onto /usr/share/zoneinfo by setupTimezone; only
      # an IANA zone name may reach it (the contract validator says the same
      # for set_settings, but enrollment personalization arrives here too).
      if not isIanaZone(timeZone.strip()):
        log(%*{"event": "cloud:timezone:system:invalid", "timeZone": timeZone})
        return
      discard frameSetup.setupTimezone(timeZone)
      log(%*{"event": "cloud:timezone:system", "timeZone": timeZone})
    except CatchableError as error:
      log(%*{"event": "cloud:timezone:system:error", "timeZone": timeZone, "error": error.msg})

proc redactSecrets*(node: JsonNode): JsonNode =
  ## A copy of `node` with every value under a secret-looking key replaced,
  ## recursively: `wifiPassword`, `wifiHotspotPassword`, any `pass`/`psk`/
  ## `secret`/`token`/`apiKey` key. For log lines that echo a config object —
  ## the enrollment personalization carries the whole stored `network`
  ## object, hotspot password included, and the frame log is shipped to the
  ## cloud.
  if node == nil:
    return newJNull()
  case node.kind
  of JObject:
    result = newJObject()
    for key, value in node.pairs:
      let lowered = key.toLowerAscii()
      if lowered.contains("password") or lowered.contains("pass") or
          lowered.contains("psk") or lowered.contains("secret") or
          lowered.contains("token") or lowered.contains("apikey"):
        result[key] = %"[redacted]"
      else:
        result[key] = redactSecrets(value)
  of JArray:
    result = newJArray()
    for item in node.items:
      result.add(redactSecrets(item))
  else:
    result = copy(node)

proc applyEnrollmentPersonalization(personalization: JsonNode) {.gcsafe.} =
  {.gcsafe.}:
    try:
      if personalization.hasKey("wifiCountry"):
        # `network` is replaced, not merged, by persistFrameApiUpdate: carry
        # the stored object with the one new key set.
        var network = networkConfigJson()
        network["wifiCountry"] = personalization["wifiCountry"]
        personalization["network"] = network
        personalization.delete("wifiCountry")
      if frameApiUpdateChangesConfig(personalization):
        persistFrameApiUpdate(personalization)
        log(%*{"event": "cloud:enroll:personalization", "applied": redactSecrets(personalization)})
        sendEvent("reload", %*{}, eoSystem)
      if personalization.hasKey("timezone"):
        applySystemTimeZone(personalization["timezone"].getStr(""))
    except CatchableError as error:
      log(%*{"event": "cloud:enroll:personalization:error", "error": error.msg})

proc handleSetSettings(ctx: CloudVerbContext, id: JsonNode, msg: JsonNode): CloudVerbReply =
  let settings = msg{"settings"}
  # An empty object is a malformed push, not a no-op: the contract
  # (checkContractSettings, and the cloud's validateFrameSettings) refuses it,
  # so every device answers the same way.
  if settings == nil or settings.kind != JObject or settings.len == 0:
    ctx.audit("set_settings", false, "invalid_settings")
    return CloudVerbReply(ack: ackError(id, "invalid_settings"))
  # One unknown key refuses the whole verb: the allowlist is the contract, and
  # partial application would leave provider and frame disagreeing about what
  # got set. One bad VALUE refuses it too, for the same reason.
  for key in settings.keys:
    if key notin CLOUD_SETTINGS_ALLOWLIST:
      ctx.audit("set_settings", false, "setting_not_allowed: " & key)
      return CloudVerbReply(ack: ackError(id, "setting_not_allowed"))
    if not validateCloudSetting(key, settings[key]):
      ctx.audit("set_settings", false, "invalid_settings: " & key)
      return CloudVerbReply(ack: ackError(id, "invalid_settings"))
  var payload = newJObject()
  for key in settings.keys:
    payload[key] = copy(settings[key])
  if payload.hasKey("timezone_updater"):
    # The persist path replaces the whole timeZoneUpdates object, and the
    # provider only ever sends enabled/hour: carry the download URL the frame
    # already uses across, so a push can never point the updater anywhere new
    # — nor silently reset a URL the local admin chose.
    let current = if ctx.frameConfig != nil: ctx.frameConfig.timeZoneUpdates else: nil
    if current != nil and current.url.strip().len > 0:
      payload["timezone_updater"]["url"] = %current.url
  if payload.len > 0:
    # Idempotency guard: every "push scenes & settings" click redelivers the
    # full settings object, and reloading the config re-inits the active scene
    # and re-renders the panel — an e-ink flash plus a page of reload/render
    # log lines for a write that changed nothing. Values already in effect are
    # acked without touching disk or the runtime.
    let changed = ctx.settingsChangedFn.isNil or ctx.settingsChangedFn(payload)
    if changed:
      let driverSetupConfig =
        if ctx.driverSetupPlanFn.isNil: "" else: ctx.driverSetupPlanFn(payload)
      try:
        ctx.persistSettingsFn(payload)
      except CatchableError as error:
        ctx.audit("set_settings", false, "persist_failed: " & error.msg)
        return CloudVerbReply(ack: ackError(id, "persist_failed"))
      # A driver-init key (see CLOUD_SETTINGS_RESTART_KEYS) needs the process
      # to come back up; everything else is picked up by a config reload.
      var needsRestart = false
      for key in CLOUD_SETTINGS_RESTART_KEYS:
        if payload.hasKey(key):
          needsRestart = true
      if payload.hasKey("timezone"):
        applySystemTimeZone(payload["timezone"].getStr(""))
      if driverSetupConfig.len > 0 and not ctx.queueDriverSetupFn.isNil:
        # A new display driver: setup restarts the runtime itself when it is
        # done (or reboots, for a new overlay); a restart queued here would
        # race it and bring the old driver's leftovers back up first.
        log(%*{"event": "cloud:settings:driver_setup",
          "device": payload["device"].getStr("")})
        ctx.queueDriverSetupFn(driverSetupConfig)
      else:
        # Same order as restart_runtime: the event queues here, the ack goes
        # out on return, the runner exits when it drains the queue.
        # The runtime's own consequence of new settings, not the provider's verb.
        discard ctx.sendEventFn(if needsRestart: "restart" else: "reload", %*{}, eoSystem)
  ctx.audit("set_settings", true)
  CloudVerbReply(ack: ackOk(id))

proc handleRefreshServiceSettings(ctx: CloudVerbContext, id: JsonNode): CloudVerbReply =
  ## Advisory nudge: "your service settings changed, re-fetch them". The
  ## payload is always empty — API keys never ride the command queue
  ## (docs/cloud-frames.md, "Service settings"), and nothing in this handler
  ## reads one. Set_settings and this verb are disjoint paths: the six
  ## service-settings groups are NOT in CLOUD_SETTINGS_ALLOWLIST and never
  ## become settable over the socket.
  if not ctx.hasScope(ServiceSettingsScope):
    # The provider's 403 on the fetch is the real revocation boundary, but a
    # device that knows it was never granted the scope says so up front.
    ctx.audit("refresh_service_settings", false, "insufficient_scope")
    return CloudVerbReply(ack: ackError(id, "insufficient_scope"))
  if ctx.refreshServiceSettingsFn.isNil:
    ctx.audit("refresh_service_settings", false, "unsupported_verb")
    return CloudVerbReply(ack: ackError(id, "unsupported_verb"))
  # Ack on ACCEPTING the nudge, not on completing the fetch: the fetch is HTTP
  # on our own schedule, and a failed fetch must not look like a refused verb.
  ctx.refreshServiceSettingsFn()
  ctx.audit("refresh_service_settings", true)
  CloudVerbReply(ack: ackOk(id))

proc handleSetSchedule(ctx: CloudVerbContext, id: JsonNode, msg: JsonNode): CloudVerbReply =
  let schedule = msg{"schedule"}
  if schedule == nil or schedule.kind != JObject:
    ctx.audit("set_schedule", false, "invalid_schedule")
    return CloudVerbReply(ack: ackError(id, "invalid_schedule"))
  try:
    ctx.persistSettingsFn(%*{"schedule": schedule})
  except CatchableError as error:
    ctx.audit("set_schedule", false, "persist_failed: " & error.msg)
    return CloudVerbReply(ack: ackError(id, "persist_failed"))
  discard ctx.sendEventFn("reload", %*{}, eoSystem)
  ctx.audit("set_schedule", true)
  CloudVerbReply(ack: ackOk(id))

proc handleSetCurrentScene(ctx: CloudVerbContext, id: JsonNode, msg: JsonNode): CloudVerbReply =
  let sceneId = msg{"scene_id"}.getStr("")
  if sceneId.len == 0:
    ctx.audit("set_current_scene", false, "invalid_scene_id")
    return CloudVerbReply(ack: ackError(id, "invalid_scene_id"))
  var payload = %*{"sceneId": sceneId}
  # Optional public scene-state values, same shape the local setCurrentScene
  # event carries (docs/cloud-frames.md).
  let state = msg{"state"}
  if state != nil and state.kind == JObject:
    payload["state"] = copy(state)
  discard ctx.sendEventFn("setCurrentScene", payload, eoCloud)
  ctx.audit("set_current_scene", true)
  CloudVerbReply(ack: ackOk(id))

proc handleSceneEvent(ctx: CloudVerbContext, id: JsonNode, msg: JsonNode): CloudVerbReply =
  ## `scene_event {name, payload?}`: an event for the scene the frame is
  ## showing, said by the provider. What it may be is the event contract's
  ## (docs/events-contract.json): a contract event that lists the `cloud` origin
  ## — never a device command, those have verbs of their own and their own
  ## audit lines — or a custom event, which the dispatcher delivers only when
  ## the scene declares it with `origins: ["cloud"]` (frameos/event_loop).
  ## Queued like everything else: the ack says "queued", the frame log says
  ## what came of it.
  let name = msg{"name"}.getStr("")
  if name.len == 0 or name.len > CustomEventMaxNameLength:
    ctx.audit("scene_event", false, "invalid_event")
    return CloudVerbReply(ack: ackError(id, "invalid_event"))
  if isDeviceCommand(name) or not originMayQueue(eoCloud, name):
    ctx.audit("scene_event:" & name, false, "event_not_allowed")
    return CloudVerbReply(ack: ackError(id, "event_not_allowed"))
  let payload = msg{"payload"}
  if payload != nil and payload.kind notin {JObject, JNull}:
    ctx.audit("scene_event:" & name, false, "invalid_payload")
    return CloudVerbReply(ack: ackError(id, "invalid_payload"))
  if not ctx.sendEventFn(name, (if payload.isNil or payload.kind == JNull: newJObject() else: payload), eoCloud):
    ctx.audit("scene_event:" & name, false, "queue_full")
    return CloudVerbReply(ack: ackError(id, "queue_full"))
  ctx.audit("scene_event:" & name, true)
  CloudVerbReply(ack: ackOk(id))

proc handleAssetsList(ctx: CloudVerbContext, id: JsonNode): CloudVerbReply =
  if ctx.listAssetsFn.isNil:
    ctx.audit("assets_list", false, "unsupported_verb")
    return CloudVerbReply(ack: ackError(id, "unsupported_verb"))
  let listing =
    try:
      ctx.listAssetsFn()
    except CatchableError as error:
      ctx.audit("assets_list", false, "read_failed: " & error.msg)
      return CloudVerbReply(ack: ackError(id, "read_failed"))
  var reply = %*{"type": "assets"}
  if id != nil and id.kind != JNull:
    reply["id"] = id
  reply["assets"] =
    if listing != nil and listing.kind == JObject and listing{"assets"} != nil:
      listing["assets"]
    else:
      newJArray()
  if listing != nil and listing.kind == JObject and listing{"truncated"}.getBool(false):
    reply["truncated"] = %true
  ctx.audit("assets_list", true)
  CloudVerbReply(ack: ackOk(id), extra: @[reply])

proc assetChunkExtras(id: JsonNode, asset: AssetReadResult): seq[JsonNode] =
  ## The full payload is in memory and validated: every chunk below will
  ## exist, so the ok-ack the wire contract sends before the stream is
  ## honest. Chunks are independently base64-decodable; the provider
  ## concatenates the raw bytes. Shared by asset_get and image_get.
  result = @[]
  var seqNumber = 0
  var offset = 0
  let total = asset.data.len
  while true:
    let chunkLen = min(HubAssetChunkRawBytes, total - offset)
    let done = offset + chunkLen >= total
    var chunk = %*{
      "type": "asset_chunk",
      "seq": seqNumber,
      "data": encode(asset.data[offset ..< offset + chunkLen]),
      "done": done,
    }
    if id != nil and id.kind != JNull:
      chunk["id"] = id
    if seqNumber == 0:
      chunk["size"] = %total
      chunk["mtime"] = %asset.mtime
      chunk["content_type"] = %asset.contentType
    result.add(chunk)
    offset += chunkLen
    inc seqNumber
    if done:
      break

proc handleAssetGet(ctx: CloudVerbContext, id: JsonNode, msg: JsonNode): CloudVerbReply =
  if ctx.readAssetFn.isNil:
    ctx.audit("asset_get", false, "unsupported_verb")
    return CloudVerbReply(ack: ackError(id, "unsupported_verb"))
  let path = msg{"path"}.getStr("")
  if path.len == 0:
    ctx.audit("asset_get", false, "invalid_path")
    return CloudVerbReply(ack: ackError(id, "invalid_path"))
  let thumb = msg{"thumb"}.getBool(false)
  let asset =
    try:
      ctx.readAssetFn(path, thumb)
    except CatchableError as error:
      ctx.audit("asset_get", false, "read_failed: " & error.msg)
      return CloudVerbReply(ack: ackError(id, "read_failed"))
  if asset.error.len > 0:
    ctx.audit("asset_get", false,
      if asset.detail.len > 0: asset.error & ": " & asset.detail else: asset.error)
    return CloudVerbReply(ack: ackError(id, asset.error))
  ctx.audit("asset_get", true)
  CloudVerbReply(ack: ackOk(id), extra: assetChunkExtras(id, asset))

proc handleImageGet(ctx: CloudVerbContext, id: JsonNode): CloudVerbReply =
  if ctx.getImageFn.isNil:
    ctx.audit("image_get", false, "unsupported_verb")
    return CloudVerbReply(ack: ackError(id, "unsupported_verb"))
  let image =
    try:
      ctx.getImageFn()
    except CatchableError:
      AssetReadResult(error: "no_image")
  if image.error.len > 0:
    ctx.audit("image_get", false, image.error)
    return CloudVerbReply(ack: ackError(id, image.error))
  ctx.audit("image_get", true)
  CloudVerbReply(ack: ackOk(id), extra: assetChunkExtras(id, image))

proc handleScenesGet(ctx: CloudVerbContext, id: JsonNode): CloudVerbReply =
  ## "Which scenes do you hold?" — what a provider asks a frame that joined it
  ## already running scenes of its own, so they can be imported instead of the
  ## frame arriving empty. The answer is one JSON document,
  ## {"scenes", "active_scene", "skipped_compiled"}, streamed as the same
  ## asset_chunk frames asset_get uses: a frame's scenes can run past what one
  ## message should carry, and every provider already reassembles that stream.
  ## Read-only, and nothing a scene export from the local admin page would not
  ## hand over.
  if ctx.getScenesFn.isNil:
    ctx.audit("scenes_get", false, "unsupported_verb")
    return CloudVerbReply(ack: ackError(id, "unsupported_verb"))
  var document: JsonNode
  try:
    document = ctx.getScenesFn()
  except CatchableError as error:
    ctx.audit("scenes_get", false, "read_failed: " & error.msg)
    return CloudVerbReply(ack: ackError(id, "read_failed"))
  if document == nil or document.kind != JObject or
      document{"scenes"} == nil or document{"scenes"}.kind != JArray:
    ctx.audit("scenes_get", false, "read_failed")
    return CloudVerbReply(ack: ackError(id, "read_failed"))
  let activeScene =
    if ctx.getStateFn.isNil: ""
    else: ctx.getStateFn(){"active_scene"}.getStr("")
  document["active_scene"] = %activeScene
  let body = $document
  if body.len > HubMaxAssetFileBytes:
    ctx.audit("scenes_get", false, "too_large")
    return CloudVerbReply(ack: ackError(id, "too_large"))
  ctx.audit("scenes_get", true)
  CloudVerbReply(ack: ackOk(id), extra: assetChunkExtras(id, AssetReadResult(
    data: body, contentType: "application/json", mtime: epochTime().BiggestInt)))

proc assetWriteError(error: ref CatchableError): string =
  ## The write helpers raise ValueError for guard refusals and OSError for
  ## filesystem trouble; "Asset not found" is the one OSError worth naming.
  if error of ValueError:
    "invalid_path"
  elif error.msg == "Asset not found":
    "not_found"
  else:
    "write_failed"

proc refusedWritePath(path: string): bool =
  ## Writes never touch dot-directories: `.thumbs` and `.frameos` (scene
  ## snapshots) are the device's own plumbing. asset_get deliberately CAN
  ## read them (that is how the provider fetches scene snapshots), but a
  ## provider must not be able to plant or destroy files there.
  hiddenAssetPath(path.strip())

proc handleAssetPut(ctx: CloudVerbContext, id: JsonNode, msg: JsonNode): CloudVerbReply =
  if ctx.writeAssetFn.isNil:
    ctx.audit("asset_put", false, "unsupported_verb")
    return CloudVerbReply(ack: ackError(id, "unsupported_verb"))
  let path = msg{"path"}.getStr("")
  if path.len == 0 or refusedWritePath(path):
    ctx.audit("asset_put", false, "invalid_path")
    return CloudVerbReply(ack: ackError(id, "invalid_path"))
  let encoded = msg{"data"}.getStr("")
  var data: string
  try:
    data = decode(encoded)
  except CatchableError:
    ctx.audit("asset_put", false, "invalid_data")
    return CloudVerbReply(ack: ackError(id, "invalid_data"))
  if data.len == 0:
    ctx.audit("asset_put", false, "invalid_data")
    return CloudVerbReply(ack: ackError(id, "invalid_data"))
  if data.len > HubMaxAssetUploadBytes:
    ctx.audit("asset_put", false, "too_large")
    return CloudVerbReply(ack: ackError(id, "too_large"))
  try:
    let stored = ctx.writeAssetFn(path, data)
    ctx.audit("asset_put", true)
    var ack = ackOk(id)
    ack["asset"] = stored
    CloudVerbReply(ack: ack)
  except CatchableError as error:
    let wireError = assetWriteError(error)
    ctx.audit("asset_put", false, wireError)
    CloudVerbReply(ack: ackError(id, wireError))

proc validCloudUploadId*(uploadId: string): bool =
  ## [A-Za-z0-9_-]{1,64}: it becomes a filename component on the device.
  if uploadId.len == 0 or uploadId.len > HubMaxUploadIdLen:
    return false
  for ch in uploadId:
    if not (ch.isAlphaNumeric() or ch in {'-', '_'}):
      return false
  true

proc handleAssetPutChunk(ctx: CloudVerbContext, id: JsonNode, msg: JsonNode): CloudVerbReply =
  ## The cloud→device half of the chunk protocol (docs/cloud-frames.md
  ## `asset_put_chunk`): the provider streams a file as offset-addressed
  ## chunks under one `upload_id`, waiting for each ack, and marks the last
  ## one `complete` with the destination `path`. Offsets make redelivery
  ## idempotent — hub delivery is at-least-once, and a chunk that arrives
  ## twice overwrites itself instead of appending. Nothing is visible in the
  ## assets directory until the final chunk lands.
  if ctx.putAssetChunkFn.isNil:
    ctx.audit("asset_put_chunk", false, "unsupported_verb")
    return CloudVerbReply(ack: ackError(id, "unsupported_verb"))
  let uploadId = msg{"upload_id"}.getStr("")
  if not validCloudUploadId(uploadId):
    ctx.audit("asset_put_chunk", false, "invalid_upload_id")
    return CloudVerbReply(ack: ackError(id, "invalid_upload_id"))
  let offsetNode = msg{"offset"}
  if offsetNode == nil or offsetNode.kind != JInt or offsetNode.getBiggestInt() < 0:
    ctx.audit("asset_put_chunk", false, "invalid_offset")
    return CloudVerbReply(ack: ackError(id, "invalid_offset"))
  let offset = offsetNode.getBiggestInt()
  let complete = msg{"complete"}.getBool(false)
  let path = msg{"path"}.getStr("")
  # The destination is only needed (and only checked) on the final chunk;
  # the part itself never lives in the assets directory.
  if complete and (path.len == 0 or refusedWritePath(path)):
    ctx.audit("asset_put_chunk", false, "invalid_path")
    return CloudVerbReply(ack: ackError(id, "invalid_path"))
  var data: string
  try:
    data = decode(msg{"data"}.getStr(""))
  except CatchableError:
    ctx.audit("asset_put_chunk", false, "invalid_data")
    return CloudVerbReply(ack: ackError(id, "invalid_data"))
  if data.len == 0 or data.len > HubMaxAssetUploadBytes:
    ctx.audit("asset_put_chunk", false,
              if data.len == 0: "invalid_data" else: "too_large")
    return CloudVerbReply(ack: ackError(id, if data.len == 0: "invalid_data" else: "too_large"))
  if offset + data.len > HubMaxChunkedUploadBytes:
    ctx.audit("asset_put_chunk", false, "too_large")
    return CloudVerbReply(ack: ackError(id, "too_large"))
  try:
    let stored = ctx.putAssetChunkFn(uploadId, offset, data, if complete: path else: "")
    ctx.audit("asset_put_chunk", true)
    var ack = ackOk(id)
    if complete:
      ack["asset"] = stored
    else:
      ack["received"] = stored{"received"}
    CloudVerbReply(ack: ack)
  except CatchableError as error:
    # A hole in the part is the sender's cue to restart from offset 0 — say
    # so distinctly, it is the one write error that is not the device's.
    let wireError = if error of ValueError and error.msg == "chunk_gap": "chunk_gap"
                    else: assetWriteError(error)
    ctx.audit("asset_put_chunk", false, wireError)
    CloudVerbReply(ack: ackError(id, wireError))

proc handleAssetMkdir(ctx: CloudVerbContext, id: JsonNode, msg: JsonNode): CloudVerbReply =
  if ctx.mkdirAssetFn.isNil:
    ctx.audit("asset_mkdir", false, "unsupported_verb")
    return CloudVerbReply(ack: ackError(id, "unsupported_verb"))
  let path = msg{"path"}.getStr("")
  if path.len == 0 or refusedWritePath(path):
    ctx.audit("asset_mkdir", false, "invalid_path")
    return CloudVerbReply(ack: ackError(id, "invalid_path"))
  try:
    ctx.mkdirAssetFn(path)
    ctx.audit("asset_mkdir", true)
    CloudVerbReply(ack: ackOk(id))
  except CatchableError as error:
    let wireError = assetWriteError(error)
    ctx.audit("asset_mkdir", false, wireError)
    CloudVerbReply(ack: ackError(id, wireError))

proc handleAssetDelete(ctx: CloudVerbContext, id: JsonNode, msg: JsonNode): CloudVerbReply =
  if ctx.deleteAssetFn.isNil:
    ctx.audit("asset_delete", false, "unsupported_verb")
    return CloudVerbReply(ack: ackError(id, "unsupported_verb"))
  let path = msg{"path"}.getStr("")
  if path.len == 0 or refusedWritePath(path):
    ctx.audit("asset_delete", false, "invalid_path")
    return CloudVerbReply(ack: ackError(id, "invalid_path"))
  try:
    ctx.deleteAssetFn(path)
    ctx.audit("asset_delete", true)
    CloudVerbReply(ack: ackOk(id))
  except CatchableError as error:
    let wireError = assetWriteError(error)
    ctx.audit("asset_delete", false, wireError)
    CloudVerbReply(ack: ackError(id, wireError))

proc handleAssetRename(ctx: CloudVerbContext, id: JsonNode, msg: JsonNode): CloudVerbReply =
  if ctx.renameAssetFn.isNil:
    ctx.audit("asset_rename", false, "unsupported_verb")
    return CloudVerbReply(ack: ackError(id, "unsupported_verb"))
  let src = msg{"src"}.getStr("")
  let dst = msg{"dst"}.getStr("")
  if src.len == 0 or dst.len == 0 or refusedWritePath(src) or refusedWritePath(dst):
    ctx.audit("asset_rename", false, "invalid_path")
    return CloudVerbReply(ack: ackError(id, "invalid_path"))
  try:
    ctx.renameAssetFn(src, dst)
    ctx.audit("asset_rename", true)
    CloudVerbReply(ack: ackOk(id))
  except CatchableError as error:
    let wireError = assetWriteError(error)
    ctx.audit("asset_rename", false, wireError)
    CloudVerbReply(ack: ackError(id, wireError))

proc handleGetLogs(ctx: CloudVerbContext, id: JsonNode, msg: JsonNode): CloudVerbReply =
  if not ctx.hasScope("telemetry:logs"):
    ctx.audit("get_logs", false, "insufficient_scope")
    return CloudVerbReply(ack: ackError(id, "insufficient_scope"))
  let since = msg{"since"}.getStr("")
  var limit = msg{"limit"}.getInt(HubGetLogsDefaultLimit)
  limit = max(1, min(limit, HubGetLogsMaxLimit))
  let allLogs = ctx.getLogsFn()
  var filtered = newJArray()
  if allLogs != nil and allLogs.kind == JArray:
    for entry in allLogs:
      if since.len == 0 or entry{"timestamp"}.getStr("") >= since:
        filtered.add(entry)
  var logs = newJArray()
  let start = max(0, filtered.len - limit)
  for index in start ..< filtered.len:
    logs.add(filtered[index])
  var ack = ackOk(id)
  ack["logs"] = logs
  CloudVerbReply(ack: ack)

proc newestMetrics(samples: JsonNode): JsonNode =
  ## The newest sample of the buffered ones (`getUiMetrics`: an array of
  ## `{timestamp, metrics}`), as the one object a `metrics` message carries.
  ## nil when there is none yet.
  if samples != nil and samples.kind == JArray and samples.len > 0:
    let last = samples[samples.len - 1]
    if last.kind == JObject and last{"metrics"} != nil and last["metrics"].kind == JObject:
      return last["metrics"]
  nil

proc handleGetMetrics(ctx: CloudVerbContext, id: JsonNode): CloudVerbReply =
  ## `get_metrics` (docs/cloud-frames.md "Verbs"): the ack, then a `metrics`
  ## message under the same id with the newest sample, which is where the
  ## provider reads them (the hub's `handleMetrics`; an ack's own `metrics`
  ## is read by nobody). Until 2026.12.10 the samples went out in the ack
  ## alone, so the verb answered ok and the provider got nothing. The ack
  ## keeps its array for a reader that took it from there.
  if not ctx.hasScope("telemetry:metrics"):
    ctx.audit("get_metrics", false, "insufficient_scope")
    return CloudVerbReply(ack: ackError(id, "insufficient_scope"))
  let samples = ctx.getMetricsFn()
  var ack = ackOk(id)
  ack["metrics"] = samples
  result = CloudVerbReply(ack: ack)
  let newest = newestMetrics(samples)
  if newest != nil:
    var message = %*{"type": "metrics", "metrics": newest}
    if id != nil and id.kind != JNull:
      message["id"] = id
    result.extra = @[message]

proc handleLanAccessChallenge(ctx: CloudVerbContext, id: JsonNode): CloudVerbReply =
  ## `lan_access_challenge` (docs/lan-access.md): show a code on the panel for
  ## turning local network access on. The same decision the frame's admin route makes
  ## (server/api.nim, startLanAccessChallenge); only ever the `localNetwork`
  ## scope, never `shellApps`, from a control plane. The ack does not carry
  ## the code — nothing that leaves the frame does.
  {.gcsafe.}:
    let device = if ctx.frameConfig != nil: ctx.frameConfig.device else: ""
    let outcome = startLanAccessChallenge(device, LocalAccessScopeLocalNetwork)
    if outcome.error.len > 0:
      ctx.audit("lan_access_challenge", false, outcome.error)
      return CloudVerbReply(ack: ackError(id, outcome.error))
    ctx.audit("lan_access_challenge", true)
    CloudVerbReply(ack: ackOk(id))

proc handleLanAccessSet(ctx: CloudVerbContext, id: JsonNode, msg: JsonNode): CloudVerbReply =
  ## `lan_access_set` `{enabled, code?}`: off at once, on with the code from
  ## the panel. The next `state` message reports the value as
  ## hardware.lanAccess (runHubSession). The audit line never has the code.
  {.gcsafe.}:
    # Only `enabled` and `code` cross over: whatever else the message holds
    # (a `scope`, say) is not the provider's to choose.
    var payload = %*{}
    if msg.hasKey("enabled"):
      payload["enabled"] = msg["enabled"]
    if msg.hasKey("code"):
      payload["code"] = msg["code"]
    let outcome = applyLanAccessChange(payload)
    if outcome.error.len > 0:
      ctx.audit("lan_access_set", false, outcome.error)
      return CloudVerbReply(ack: ackError(id, outcome.error))
    refreshLocalNetworkPolicy(ctx.frameConfig)
    ctx.audit("lan_access_set", true)
    CloudVerbReply(ack: ackOk(id))

proc unparseableReply*(message: string): CloudVerbReply {.gcsafe.} =
  ## The answer to a message that is no JSON: `invalid_json` under its `id`,
  ## read off the bytes (link_rules.messageId, the ESP32's reader), so the
  ## provider's durable command fails now and does not wait out its timeout.
  ## Until 2026.12.10 it was `invalid_message` with no id, which a provider
  ## can match to nothing. With no id to read there is nothing to say.
  let (found, id, isNumber) = messageId(message)
  if not found:
    return CloudVerbReply()
  var ack = %*{"type": "ack", "ok": false, "error": "invalid_json"}
  if isNumber:
    try:
      ack["id"] = parseJson(id)
    except CatchableError:
      return CloudVerbReply()
  else:
    ack["id"] = %id
  CloudVerbReply(ack: ack)

proc handleCloudVerb*(ctx: CloudVerbContext, msg: JsonNode): CloudVerbReply {.gcsafe.} =
  ## Dispatches one provider→frame message. The verb table below is the
  ## complete cloud-profile capability surface of this frame; anything else —
  ## `shell`, `exec`, `file_write`, whatever a compromised provider invents —
  ## falls through to `unknown_verb` and is audit-logged.
  if msg == nil or msg.kind != JObject:
    return CloudVerbReply(ack: %*{"type": "ack", "ok": false, "error": "invalid_message"})
  let id = msg{"id"}
  let verb = msg{"type"}.getStr("")
  case verb
  of "set_scenes":
    result = handleSetScenes(ctx, id, msg)
  of "set_settings":
    result = handleSetSettings(ctx, id, msg)
  of "set_schedule":
    result = handleSetSchedule(ctx, id, msg)
  of "refresh_service_settings":
    result = handleRefreshServiceSettings(ctx, id)
  of "set_current_scene":
    result = handleSetCurrentScene(ctx, id, msg)
  of "scene_event":
    result = handleSceneEvent(ctx, id, msg)
  of "get_state":
    var ack = ackOk(id)
    ack["state"] = ctx.getStateFn()
    var stateMessage = ctx.getStateFn()
    stateMessage["type"] = %"state"
    if id != nil and id.kind != JNull:
      stateMessage["id"] = id
    result = CloudVerbReply(ack: ack, extra: @[stateMessage])
  of "get_logs":
    result = handleGetLogs(ctx, id, msg)
  of "get_metrics":
    result = handleGetMetrics(ctx, id)
  of "assets_list":
    result = handleAssetsList(ctx, id)
  of "asset_get":
    result = handleAssetGet(ctx, id, msg)
  of "asset_put":
    result = handleAssetPut(ctx, id, msg)
  of "asset_put_chunk":
    result = handleAssetPutChunk(ctx, id, msg)
  of "asset_mkdir":
    result = handleAssetMkdir(ctx, id, msg)
  of "asset_delete":
    result = handleAssetDelete(ctx, id, msg)
  of "asset_rename":
    result = handleAssetRename(ctx, id, msg)
  of "image_get":
    result = handleImageGet(ctx, id)
  of "lan_access_challenge":
    result = handleLanAccessChallenge(ctx, id)
  of "lan_access_set":
    result = handleLanAccessSet(ctx, id, msg)
  of "scenes_get":
    result = handleScenesGet(ctx, id)
  of "render":
    discard ctx.sendEventFn("render", %*{}, eoCloud)
    result = CloudVerbReply(ack: ackOk(id))
  of "reboot":
    ctx.audit("reboot", true)
    result = CloudVerbReply(ack: ackOk(id))
    # Delayed so the ack still flushes before the device goes down.
    ctx.rebootFn()
  of "restart_runtime":
    ctx.audit("restart_runtime", true)
    result = CloudVerbReply(ack: ackOk(id))
    discard ctx.sendEventFn("restart", %*{}, eoCloud)
  of "set_display_power":
    # Powers the panel itself down or back up, for the drivers that can
    # (frameBuffer, inkyHyperPixel2r, hyperPixel4); the rest generate a
    # turnOn/turnOff that does nothing, which is why the provider only offers
    # it for those.
    # The runtime keeps rendering either way — this is the panel, not the
    # service. `on` is required: a missing flag would have to mean one of the
    # two, and guessing which is how a display ends up off overnight.
    let onFlag = msg{"on"}
    if onFlag == nil or onFlag.kind != JBool:
      ctx.audit("set_display_power", false, "invalid_payload")
      result = CloudVerbReply(ack: ackError(id, "invalid_payload"))
    else:
      let turnOn = onFlag.getBool()
      ctx.audit("set_display_power", true)
      result = CloudVerbReply(ack: ackOk(id))
      discard ctx.sendEventFn(if turnOn: "turnOn" else: "turnOff", %*{}, eoCloud)
  of "notify_update_available":
    when defined(android):
      # The runtime travels inside the app: a new FrameOS is a new APK
      # (docs/android-frame.md), and `frameos upgrade` refuses here. Say so
      # rather than ack a nudge nothing will act on.
      ctx.audit("notify_update_available", false, "unsupported_verb")
      return CloudVerbReply(ack: ackError(id, "unsupported_verb"))
    # The provider supplies no URLs and no binaries — this nudges the device
    # to run its own signed upgrade flow (frameos/upgrade.nim), which fetches
    # release metadata from its configured archive and verifies signatures
    # itself; nothing here would fetch a URL if the payload smuggled one in.
    # The ack means the nudge was accepted, not that an upgrade happened:
    # requestUpgradeFn refuses repeats while one is in flight and resolves to
    # up_to_date on a current install, so at-least-once redelivery is safe.
    ctx.audit("notify_update_available", true)
    # The provider is not required to name a version — the device resolves the
    # latest release itself — and logging `"version": ""` only made the line
    # look broken. Report what this device is on instead; the target shows up
    # in the cloud:upgrade lines the watcher forwards.
    var notice = %*{"event": "cloud:updateAvailable",
                    "installed": installedFrameOSVersion()}
    let offeredVersion = msg{"version"}.getStr("")
    if offeredVersion.len > 0:
      notice["version"] = %offeredVersion
    log(notice)
    result = CloudVerbReply(ack: ackOk(id))
    ctx.requestUpgradeFn()
  of "ack", "error":
    # The provider's own notices, never a verb: its answer to a message of
    # ours it would not take (`frame_not_confirmed` for every log batch of a
    # frame that waits to be confirmed). Nothing to do and nothing to say, as
    # on the ESP32 (fos_cloud.c). Until 2026.12.10 one was refused as an
    # unknown verb, and the audit line of that refusal was the next log batch
    # the provider would not take: an answer and a log line every two seconds
    # for as long as the frame was pending (a Pi Zero W, 2026-12-31).
    result = CloudVerbReply()
  else:
    let label = if verb.len > 0: verb else: "(missing type)"
    ctx.audit(label, false, "unknown_verb")
    result = CloudVerbReply(ack: ackError(id, "unknown_verb"))

# ---------------------------------------------------------------------------
# The hub thread's frame config
# ---------------------------------------------------------------------------
#
# The hub thread holds no reference to the runtime's FrameConfig: the runner
# rewrites that object in place on every reload (config.nim
# updateFrameConfigFrom) while four mummy workers read it, and ORC refcounts
# are not atomic (AGENTS.md, "Refs do not cross threads"). It keeps a
# FrameConfig of its own with the values the hub reads, copied off the live
# object under the reload's lock whenever the config's generation moves — the
# logger's LoggerSettings, as a FrameConfig so the enrollment and payload
# helpers take it unchanged.

var hubLiveConfig: pointer
  ## The runtime's FrameConfig, uncounted (portal.nim's RuntimeHandle): the
  ## runtime and globalFrameConfig keep it for the life of the process. Read
  ## only by copyHubConfigValues, under withLiveConfigLock.

var
  hubConfig {.threadvar.}: FrameConfig
  hubConfigGeneration {.threadvar.}: int

proc copyHubConfigValues(target: FrameConfig) =
  ## Every field the hub, its verbs and the enrollment helpers read. A field
  ## missing here reads as its default on the hub, so add one with its reader.
  let live {.cursor.} = cast[FrameConfig](hubLiveConfig)
  if live == nil:
    return
  withLiveConfigLock:
    target.name = live.name
    target.mode = live.mode
    target.device = live.device
    target.width = live.width
    target.height = live.height
    # The hello's report of what the frame has (enrollment.nim hardwarePayload).
    target.rotate = live.rotate
    target.renderScale = live.renderScale
    # The processor speed, the one deviceConfig value the hub reads (its
    # report and the change that re-sends it).
    target.deviceConfig =
      if live.deviceConfig == nil: nil
      else: DeviceConfig(cpuMode: live.deviceConfig.cpuMode)
    target.serverHost = live.serverHost
    target.frameHost = live.frameHost
    target.framePort = live.framePort
    target.metricsInterval = live.metricsInterval
    target.network =
      if live.network == nil: nil
      else: NetworkConfig(allowLocalNetworkAccess: live.network.allowLocalNetworkAccess)
    target.httpsProxy =
      if live.httpsProxy == nil: nil
      else: HttpsProxyConfig(enable: live.httpsProxy.enable, port: live.httpsProxy.port)
    target.timeZoneUpdates =
      if live.timeZoneUpdates == nil: nil
      else: TimeZoneUpdatesConfig(enabled: live.timeZoneUpdates.enabled,
        hour: live.timeZoneUpdates.hour, url: live.timeZoneUpdates.url)
    target.gpioButtons.setLen(0)
    for i in 0 ..< live.gpioButtons.len:
      let button {.cursor.} = live.gpioButtons[i]
      if button != nil:
        target.gpioButtons.add(GPIOButton(pin: button.pin, label: button.label, role: button.role))
    # The hello's hardware report (enrollment.nim) reads the event map: a
    # deep copy, never the runner's ref.
    target.eventMap = if live.eventMap.isNil: nil else: copy(live.eventMap)

proc hubCpuMode(frameConfig: FrameConfig): string =
  if frameConfig == nil or frameConfig.deviceConfig == nil: "" else: frameConfig.deviceConfig.cpuMode

proc hubFrameConfig(): FrameConfig =
  ## This thread's copy, one object for the thread's life (the session's verb
  ## context keeps it), refreshed in place. The display size is copied on
  ## every call: a driver writes the panel's real mode into the live config
  ## outside any reload, sometimes only after hello on a Pi 5.
  # Sampled before the copy, so a reload racing it leaves the cache key
  # behind the values, never ahead of them.
  let generation = currentFrameConfigGeneration()
  if hubConfig == nil:
    hubConfig = FrameConfig()
    hubConfigGeneration = generation - 1
  if generation != hubConfigGeneration:
    copyHubConfigValues(hubConfig)
    hubConfigGeneration = generation
  else:
    let live {.cursor.} = cast[FrameConfig](hubLiveConfig)
    if live != nil:
      hubConfig.width = live.width
      hubConfig.height = live.height
  hubConfig

# ---------------------------------------------------------------------------
# WebSocket session
# ---------------------------------------------------------------------------

type DialHandle* = ref object
  ## Lets the caller close the socket of a dial it gave up on. Without it a
  ## timed-out `withTimeout(dialFut, …)` leaves the abandoned future holding a
  ## connected socket that nothing ever closes — one leaked fd per failed
  ## reconnect, forever.
  socket: AsyncSocket

proc closeClient(handle: DialHandle) =
  if handle != nil and handle.socket != nil:
    try:
      if not handle.socket.isClosed:
        handle.socket.close()
    except CatchableError:
      discard

proc webSocketAcceptFor*(key: string): string =
  ## RFC 6455 §4.2.2: the `Sec-WebSocket-Accept` a server must answer for
  ## `key` — base64(SHA-1(key ++ GUID)). Checking it is what proves the
  ## peer actually spoke the upgrade rather than any 101 with an "Upgrade"
  ## header (a proxy, a captive portal, a stale provider) getting handed the
  ## socket and the frame's link token.
  let digest = Sha1Digest(secureHash(key & "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
  var raw = newString(digest.len)
  for i, byte in digest:
    raw[i] = char(byte)
  base64.encode(raw)

when defined(testing):
  var hubDialCaFile* = ""
    ## Tests only: the CA bundle the dial trusts instead of the system's, so
    ## a test can hold a chain that verifies for the wrong name.

const
  HubUpgradeMaxLine = 8192
  HubUpgradeMaxHeaders = 64

proc requireCertificateFor(socket: AsyncSocket, hostname: string) =
  ## The TLS peer must hold a certificate for `hostname`. Nim's async TLS
  ## verifies the chain and never the name (only the sync `net` path calls
  ## `checkCertName`), so without this any publicly trusted certificate for
  ## any name at all passed, and the link token went to whoever held it.
  ## Uses only what the stdlib already binds: no new OpenSSL symbol to miss.
  when defined(ssl) and declared(X509_check_host):
    if isIpAddress(hostname):
      raise newException(WebSocketFailedUpgradeError,
        "An https provider must be named by a hostname, not an address: " &
        "its certificate cannot be checked")
    let ssl = socket.sslHandle
    if ssl == nil or SSL_get_verify_result(ssl) != X509_V_OK:
      raise newException(WebSocketFailedUpgradeError,
        "The provider's certificate did not verify")
    let certificate = SSL_get_peer_certificate(ssl)
    if certificate.isNil:
      raise newException(WebSocketFailedUpgradeError,
        "The provider presented no certificate")
    const X509_CHECK_FLAG_ALWAYS_CHECK_SUBJECT = 0x1.cuint
    let match = X509_check_host(certificate, hostname.cstring, hostname.len.cint,
                                X509_CHECK_FLAG_ALWAYS_CHECK_SUBJECT, nil)
    X509_free(certificate)
    if match != 1:
      raise newException(WebSocketFailedUpgradeError,
        "The provider's certificate is not for " & hostname)
  else:
    raise newException(WebSocketFailedUpgradeError,
      "This build cannot check a provider's certificate")

proc managementSocketUrl*(providerUrl, wsPath, wsUrl: string): string =
  ## Where the management socket is dialed, as the http(s) URL the upgrade is
  ## made on: the enrollment's `ws_url` verbatim where it gave one that holds
  ## (`wsUrlOk`, checked again here because the state file is the frame's to
  ## edit), else `{provider}{ws_path}` (docs/cloud-frames.md "Session start").
  if wsUrlOk(wsUrl, providerUrl): wsDialUrl(wsUrl)
  else: providerUrl & wsPath

proc dialManagementSocket*(providerUrl, wsPath, accessToken: string,
                           handle: DialHandle, wsUrl = ""): Future[WebSocket] {.async.} =
  ## Opens the management socket with an Authorization header. The `ws`
  ## package's client cannot send custom headers, and std/httpclient's async
  ## TLS cannot be asked who it is talking to before it sends them, so this
  ## performs the HTTP upgrade itself (TLS iff the provider URL is https,
  ## matching the cloud-link rules for plain-http development providers) and
  ## hands the upgraded socket to `ws` for framing. Raises CloudHubAuthError
  ## on 401.
  ##
  ## Over TLS the request goes out in two parts. The opening lines (path,
  ## Host, the WebSocket key: nothing secret) drive the handshake; then the
  ## certificate is checked against the provider's hostname; only then does
  ## the bearer follow. A peer that is not the provider never sees the token.
  ##
  ## Redirects are NOT followed: a 3xx is a failed dial with the location
  ## logged. And the upgrade is accepted only when the reply is a 101 whose
  ## `Sec-WebSocket-Accept` matches the key sent.
  let uri = parseUri(managementSocketUrl(providerUrl, wsPath, wsUrl))
  let secure = uri.scheme == "https"
  if not secure and uri.scheme != "http":
    raise newException(WebSocketFailedUpgradeError,
      "Unsupported provider scheme: " & uri.scheme)
  let port =
    if uri.port.len > 0: Port(parseInt(uri.port))
    elif secure: Port(443)
    else: Port(80)
  let socket = await asyncnet.dial(uri.hostname, port)
  handle.socket = socket
  try:
    var secStr = newString(16)
    for i in 0 ..< secStr.len:
      secStr[i] = char rand(255)
    let secKey = base64.encode(secStr)

    var target = if uri.path.len > 0: uri.path else: "/"
    if uri.query.len > 0:
      target.add "?" & uri.query
    var hostHeader = if ':' in uri.hostname: "[" & uri.hostname & "]" else: uri.hostname
    if uri.port.len > 0:
      hostHeader.add ":" & uri.port
    var request = "GET " & target & " HTTP/1.1\r\n" &
      "Host: " & hostHeader & "\r\n" &
      "User-Agent: " & defUserAgent & "\r\n" &
      "Connection: Upgrade\r\n" &
      "Upgrade: websocket\r\n" &
      "Sec-WebSocket-Version: 13\r\n" &
      "Sec-WebSocket-Key: " & secKey & "\r\n"
    if secure:
      when defined(ssl):
        # Built only for https providers: newContext() is known to crash
        # against the macOS system LibreSSL, which plain-http dev providers
        # (and tests) never need.
        let tls =
          when defined(testing):
            if hubDialCaFile.len > 0: std_net.newContext(caFile = hubDialCaFile)
            else: clientTlsContext()
          else:
            clientTlsContext()
        tls.wrapConnectedSocket(socket, handshakeAsClient, uri.hostname)
        await socket.send(request) # the handshake happens inside this send
        requireCertificateFor(socket, uri.hostname)
        request = ""
      else:
        raise newException(WebSocketFailedUpgradeError,
          "This build has no TLS: an https provider cannot be reached")
    await socket.send(request & "Authorization: Bearer " & accessToken & "\r\n\r\n")

    let statusLine = await socket.recvLine(maxLength = HubUpgradeMaxLine)
    let statusParts = statusLine.strip().split(' ', 2)
    var code = 0
    if statusParts.len >= 2 and statusParts[0].startsWith("HTTP/"):
      try:
        code = parseInt(statusParts[1])
      except ValueError:
        code = 0
    var headers = newHttpHeaders()
    var complete = false
    for _ in 0 ..< HubUpgradeMaxHeaders:
      let line = await socket.recvLine(maxLength = HubUpgradeMaxLine)
      if line.len == 0:
        break # the peer went away mid-headers
      if line == "\r\n":
        complete = true
        break
      let colon = line.find(':')
      if colon > 0:
        headers.add(line[0 ..< colon].strip(), line[colon + 1 .. ^1].strip())
    if code == 0 or not complete:
      raise newException(WebSocketFailedUpgradeError,
        "Provider did not answer the management socket's upgrade")
    if dialRejected(code):
      raise newException(CloudHubAuthError, "Provider rejected the link token: " & $code)
    if code >= 300 and code < 400:
      let location = headers.getOrDefault("Location")
      raise newException(WebSocketFailedUpgradeError,
        "Provider redirected the management socket (" & $code &
        " to " & location & "); redirects are not followed")
    if code != 101 or
        headers.getOrDefault("Upgrade").toLowerAscii() != "websocket":
      raise newException(WebSocketFailedUpgradeError,
        "Provider did not upgrade the management socket (" & $code & ")")
    let accept = headers.getOrDefault("Sec-WebSocket-Accept").strip()
    if accept != webSocketAcceptFor(secKey):
      raise newException(WebSocketFailedUpgradeError,
        "Provider answered the upgrade with a wrong Sec-WebSocket-Accept")
  except CatchableError:
    # Whatever went wrong, this socket goes no further: not to `ws`, and not
    # left open for the bearer to follow on.
    if not socket.isClosed:
      socket.close()
    raise
  result = WebSocket(tcpSocket: socket, readyState: Open, masked: true)

type HubPacket = object
  ## One WebSocket packet as the hub session cares about it. Control frames are
  ## surfaced (rather than swallowed) so the idle deadline can count a pong as
  ## proof of life and a close code can be acted on.
  opcode: Opcode
  data: string
  closeCode: int

proc recvExactly(socket: AsyncSocket, count: int): Future[string] {.async.} =
  ## asyncnet's recv may answer short; keep reading until the field is complete
  ## or the peer goes away.
  var buffer = newStringOfCap(count)
  while buffer.len < count:
    let chunk = await socket.recv(count - buffer.len)
    if chunk.len == 0:
      raise newException(WebSocketClosedError, "Management socket closed")
    buffer.add(chunk)
  buffer

proc recvHubPacket(socket: WebSocket, maxBytes: int): Future[HubPacket] {.async.} =
  ## Bounded replacement for ws 0.5.0's `receivePacket`/`receiveStrPacket`.
  ##
  ## The library reads whatever length a frame header claims and concatenates
  ## continuation frames without any cap, so a hostile or merely broken
  ## provider could make a Pi Zero allocate until the OOM killer fires. It also
  ## discards the close code, which is exactly the byte that tells a revoked
  ## frame to stop reconnecting. Both are properties of the frame loop, not of
  ## anything the package exposes as an option — hence this local reader.
  if cast[int](socket.tcpSocket.getFd) == -1:
    socket.readyState = Closed
    raise newException(WebSocketClosedError, "Management socket closed")
  var payload = ""
  var messageOpcode = Opcode.Cont
  var assembling = false
  while true:
    let header = await recvExactly(socket.tcpSocket, 2)
    let b0 = header[0].uint8
    let b1 = header[1].uint8
    let fin = (b0 and 0b1000_0000'u8) != 0
    if (b0 and 0b0111_0000'u8) != 0:
      raise newException(WebSocketError, "Provider set a reserved WebSocket bit")
    # Mapped rather than converted: Opcode has holes (the reserved ranges), and
    # a reserved opcode is a protocol error, not something to smuggle through.
    let opcode =
      case b0 and 0x0f'u8
      of 0x0'u8: Opcode.Cont
      of 0x1'u8: Opcode.Text
      of 0x2'u8: Opcode.Binary
      of 0x8'u8: Opcode.Close
      of 0x9'u8: Opcode.Ping
      of 0xa'u8: Opcode.Pong
      else:
        raise newException(WebSocketError, "Provider sent a reserved WebSocket opcode")
    if (b1 and 0b1000_0000'u8) != 0:
      # We are the client; a conforming server never masks (RFC 6455 §5.1).
      raise newException(WebSocketError, "Provider sent a masked frame")
    var length = int(b1 and 0b0111_1111'u8)
    if length == 126:
      let extended = await recvExactly(socket.tcpSocket, 2)
      length = (int(extended[0].uint8) shl 8) or int(extended[1].uint8)
    elif length == 127:
      let extended = await recvExactly(socket.tcpSocket, 8)
      var wide = 0'u64
      for index in 0 .. 7:
        wide = (wide shl 8) or uint64(extended[index].uint8)
      # Refuse before allocating anything, and before the value can overflow an
      # int on a 32-bit device.
      if wide > uint64(maxBytes):
        raise newException(WebSocketError,
          "Inbound message exceeds " & $maxBytes & " bytes")
      length = int(wide)
    let control = opcode in {Close, Ping, Pong}
    if control:
      if length > 125 or not fin:
        raise newException(WebSocketError, "Provider sent a malformed control frame")
    elif payload.len + length > maxBytes:
      raise newException(WebSocketError,
        "Inbound message exceeds " & $maxBytes & " bytes")
    let data = if length > 0: await recvExactly(socket.tcpSocket, length) else: ""
    if control:
      case opcode
      of Close:
        socket.readyState = Closed
        var code = 0
        if data.len >= 2:
          code = (int(data[0].uint8) shl 8) or int(data[1].uint8)
        return HubPacket(opcode: Close, data: data, closeCode: code)
      of Ping:
        if assembling:
          # Mid-message: handing this to the caller would lose the partial
          # payload, so answer it here. ws 0.5.0 answers *every* ping from
          # inside the receive future, which can interleave with a send the
          # main loop already has in flight; confining that to this rare path
          # is the point of returning pings below.
          await socket.send(data, Pong)
      else:
        discard
      # A control frame between fragments must not break reassembly; only
      # report it when no message is in flight (the caller answers pings and
      # counts any frame as proof of life).
      if assembling:
        continue
      return HubPacket(opcode: opcode, data: data)
    if opcode == Cont:
      if not assembling:
        raise newException(WebSocketError, "Provider sent a stray continuation frame")
    else:
      if assembling:
        raise newException(WebSocketError, "Provider interleaved a new message")
      messageOpcode = opcode
    payload.add(data)
    if fin:
      return HubPacket(opcode: messageOpcode, data: payload)
    assembling = true

proc recvJsonWithin(socket: WebSocket, timeoutMs: int): Future[JsonNode] {.async.} =
  let recvFut = recvHubPacket(socket, HubMaxInboundBytes)
  if not await withTimeout(recvFut, timeoutMs):
    # A stalled handshake is a network problem, not an authentication
    # rejection — it must not count toward the demotion threshold.
    raise newException(WebSocketError, "Timed out waiting for the provider")
  let packet = recvFut.read()
  if packet.opcode == Close:
    if closeRejected(packet.closeCode):
      raise newException(CloudHubAuthError,
        "Provider closed the management socket with 4401 (authentication rejected)")
    raise newException(WebSocketClosedError,
      "Provider closed the management socket during the handshake")
  if packet.opcode == Ping:
    # Nothing else is sending on this socket during the handshake.
    await socket.send(packet.data, Pong)
    return %*{}
  if packet.opcode != Text:
    return %*{}
  try:
    result = parseJson(packet.data)
  except JsonParsingError:
    result = %*{}

proc runHandshake(socket: WebSocket, ctx: CloudVerbContext): Future[JsonNode] {.async.} =
  ## hello → challenge → auth → ready. Raises CloudHubAuthError when the
  ## provider rejects the signature or the handshake stalls. Returns the
  ## `ready` message — it carries `pending_commands` and (newer hubs) the
  ## link's granted `scopes`.
  var hello = helloStatePayload(ctx.frameConfig, ctx.scenesChecksum)
  hello["type"] = %"hello"
  # Where a LAN browser reaches this admin panel: the provider fills a link
  # that has no local_origin (claim-token enrollments before this field was
  # sent), which is what "Sign in with FrameOS Cloud" redirects to.
  let localOrigin = deviceLocalOrigin(ctx.frameConfig)
  if localOrigin.len > 0:
    hello["local_origin"] = %localOrigin
  await socket.send($hello)
  var challenge: JsonNode
  while true:
    challenge = await recvJsonWithin(socket, HubHandshakeTimeoutMs)
    let msgType = challenge{"type"}.getStr("")
    if msgType == "challenge":
      break
    if msgType == "error":
      raise newException(CloudHubAuthError,
        "Provider error during handshake: " & challenge{"error"}.getStr(""))
    # Tolerate unknown pre-auth chatter (forward compatibility).
  # The hub mints 32 raw random bytes, sends them base64-encoded, and verifies
  # the signature over the RAW bytes (cloud/apps/frame-hub/src/hub.ts,
  # verifyFrameSignature). Signing the base64 text would never verify.
  let encodedNonce = challenge{"nonce"}.getStr("")
  if encodedNonce.len == 0:
    raise newException(CloudHubAuthError, "Provider sent an empty challenge nonce")
  var nonce = ""
  try:
    nonce = base64.decode(encodedNonce)
  except CatchableError:
    raise newException(CloudHubAuthError,
      "Provider sent a challenge nonce that is not base64")
  if not nonceOk(nonce.len):
    # base64.decode is lenient enough to "succeed" on plain text, so the length
    # is what actually enforces the wire contract (>= 32 bytes of entropy), and
    # nothing longer than the ESP32 signs is signed here.
    raise newException(CloudHubAuthError,
      "Provider sent a " & $nonce.len & "-byte challenge nonce; the wire " &
      "contract requires " & $HubMinNonceBytes & " to " & $CloudNonceMaxBytes & " bytes")
  let signature = signBase64(nonce)
  await socket.send($(%*{"type": "auth", "signature": signature}))
  while true:
    let ready = await recvJsonWithin(socket, HubHandshakeTimeoutMs)
    let msgType = ready{"type"}.getStr("")
    if msgType == "ready":
      return ready
    if msgType == "error":
      raise newException(CloudHubAuthError,
        "Provider rejected device authentication: " & ready{"error"}.getStr(""))

proc drainCloudLogChannel(buffer: var seq[SerializedLog]) =
  while buffer.len < HubLogBatchMaxLines * 2:
    let (success, payload) = cloudLogChannel.tryRecv()
    if not success:
      break
    buffer.add(payload)

proc logBatchMessage(buffer: seq[SerializedLog]): JsonNode =
  var logs = newJArray()
  for entry in buffer:
    var parsedLine: JsonNode
    try:
      parsedLine = parseJson(entry.line)
    except JsonParsingError:
      parsedLine = %entry.line
    logs.add(%*{"timestamp": entry.timestamp, "payload": parsedLine})
  %*{"type": "log_batch", "logs": logs}

proc latestMetricsSample(): JsonNode =
  newestMetrics(getUiMetrics())

var hubStopRequested: Atomic[bool]

proc hubIdleTimeoutSeconds(): float =
  ## Overridable so the liveness path can be exercised without a 90 s test.
  let override = getEnv("FRAMEOS_CLOUD_HUB_IDLE_SECONDS")
  if override.len > 0:
    try:
      return parseFloat(override)
    except ValueError:
      discard
  HubIdleTimeoutSeconds

proc pullServiceSettings(link: HubLinkSnapshot, ctx: CloudVerbContext): ServiceSettingsSync =
  ## One conditional service-settings pull (docs/cloud-frames.md). Runs on the
  ## hub thread, bounded to ServiceSettingsTimeoutMs, and never logs a value:
  ## the log line carries the status and the two flags, nothing else.
  ##
  ## Raises CloudHubAuthError on 401 so the thread's existing demotion counter
  ## — the same one the WebSocket handshake feeds — sees it. 429 and 5xx are
  ## explicitly not demotion signals: they keep the current copy and retry.
  result = syncServiceSettings(
    link.providerUrl, link.frameId, link.accessToken, serviceSettingsEtag,
    proc(settings: JsonNode): bool {.gcsafe.} =
      {.cast(gcsafe).}:
        persistCloudServiceSettingsUpdate(settings))
  let outcome = result
  serviceSettingsEtag = outcome.etag
  log(%*{"event": "cloud:serviceSettings", "status": outcome.status,
         "changed": outcome.changed, "cleared": outcome.cleared,
         "error": outcome.error})
  if outcome.cleared:
    log(%*{"event": "cloud:serviceSettings:revoked",
           "message": "The provider refused the service-settings fetch " &
                      "(insufficient_scope); all cloud-owned service settings " &
                      "were removed from this frame."})
  if outcome.changed:
    # Only when something really changed on disk — a 304 or an identical
    # payload must not restart the scenes.
    discard ctx.sendEventFn("reload", %*{}, eoSystem)
  if outcome.authFailed:
    raise newException(CloudHubAuthError,
      "Provider rejected the link token on the service-settings fetch")

proc runHubSession(link: HubLinkSnapshot): Future[SessionEndReason] {.async.} =
  var socket: WebSocket
  let handle = DialHandle()
  try:
    # The upgrade carries the link token: never over plain HTTP to a host on
    # the open internet (link_state.providerTransportProblem).
    requireProviderTransport(link.providerUrl)
    let dialFut = dialManagementSocket(link.providerUrl, link.wsPath,
                                       link.accessToken, handle, link.wsUrl)
    if not await withTimeout(dialFut, HubHandshakeTimeoutMs):
      # Close the client we are walking away from, and again if the dial ever
      # finishes: either way the socket it opened does not outlive this call.
      dialFut.addCallback(proc() {.gcsafe.} =
        {.cast(gcsafe).}:
          try:
            discard dialFut.read()
          except CatchableError:
            discard
          handle.closeClient())
      handle.closeClient()
      raise newException(WebSocketError, "Timed out connecting to the provider")
    socket = dialFut.read()
  except CatchableError:
    # Includes CloudHubAuthError, which the thread counts toward demotion; the
    # re-raise keeps its type.
    handle.closeClient()
    raise
  let frameConfig = hubFrameConfig()
  let ctx = defaultCloudVerbContext(frameConfig, link.scopes, link.scenesChecksum)
  var generation = link.generation
  var logBuffer: seq[SerializedLog] = @[]
  var logBufferSince = 0.0
  var lastMetricsSentAt = 0.0
  var lastStateCheckAt = 0.0
  var lastActiveScene = ""
  # The display geometry last reported (hello sends the first). A framebuffer
  # frame learns its real mode from the panel — sometimes only after hello on
  # a Pi 5 — and the workspace showed the image default (800x480) until the
  # next reconnect.
  var lastReportedDisplay = $frameConfig.width & "x" & $frameConfig.height
  # Local network access as hello reports it (hardware.lanAccess). Whatever
  # changes it — the `lan_access_set` verb, the frame's admin page — the
  # provider learns it from the next `state` message.
  var lastReportedLanAccess = lanAccessEnabled(frameConfig)
  var lastReportedLooks = $frameConfig.rotate & "/" & $frameConfig.renderScale & "/" & hubCpuMode(frameConfig)
  # Starts at the current value, so a reconnect does not announce a render that
  # happened while the link was down: the provider's own staleness check covers
  # that, and a fleet reconnecting after a hub restart must not all ask to be
  # scraped at once.
  var lastSceneImageGeneration = sceneImageGenerationValue()
  var logsGranted = "telemetry:logs" in link.scopes
  var metricsGranted = "telemetry:metrics" in link.scopes
  # Read each pass, not once here: a `set_settings` push may change (or zero,
  # i.e. disable) metrics_interval while this session is up.
  proc metricsPushInterval(): float =
    let interval = hubFrameConfig().metricsInterval
    if interval <= 0: 0.0 else: max(interval, 5.0)
  let idleTimeout = hubIdleTimeoutSeconds()
  let pingInterval = min(HubPingIntervalSeconds, idleTimeout / 3)
  result = sessionDisconnected
  try:
    let ready = await runHandshake(socket, ctx)
    log(%*{"event": "cloud:hub:connected", "provider": link.providerUrl})
    # Parts of chunked uploads that never completed (the provider gave up,
    # or the previous session died mid-file) are only ever finished by the
    # session that started them; sweep the stale ones on every fresh start.
    try:
      cleanupStaleAssetUploadChunks()
    except CatchableError:
      discard
    # The hub announces the link's granted scopes in `ready`. Merge anything
    # new into the local link state — this is how frames whose enroll response
    # under-reported the grant (older providers said only frame:managed)
    # finally learn they may push telemetry. The generation-watch below picks
    # up the persisted change; the in-memory flags update here so the very
    # first session already forwards logs.
    #
    # `generation` stays the one this session was dialed on: the watch's
    # first pass re-reads the link, and so ends the session if the frame was
    # unlinked during the handshake. Taking the generation read here made a
    # session opened just before an unlink adopt the unlinked state's
    # generation and stay connected (test_hub_session, 2026-11-26).
    let readyScopes = ready{"scopes"}
    if readyScopes != nil and readyScopes.kind == JArray:
      var announced: seq[string] = @[]
      for scope in readyScopes:
        if scope.kind == JString and scope.getStr("").len > 0:
          announced.add(scope.getStr(""))
      if persistProviderScopes(announced, link.accessToken):
        # Re-read rather than add the announced scopes as they are: the
        # local telemetry switch may hold some of them back.
        let merged = snapshotLink()
        ctx.scopes = merged.scopes
        logsGranted = "telemetry:logs" in ctx.scopes
        metricsGranted = "telemetry:metrics" in ctx.scopes
        log(%*{"event": "cloud:hub:scopesUpdated", "scopes": ctx.scopes.join(" ")})
    # Service settings are fetched, never pushed. Pull once per session that
    # reaches `ready` — before the first render this session drives — so a
    # reconnect is self-healing: a key the owner changed (or revoked) while
    # this frame was offline lands now, without waiting for a nudge.
    var serviceSettingsGranted = ServiceSettingsScope in ctx.scopes
    # 0.0 means "pull as soon as the loop runs", which is what a scope granted
    # mid-session should do.
    var nextServiceSettingsPullAt = 0.0
    if serviceSettingsGranted:
      serviceSettingsPullRequested.store(false, moRelaxed)
      let outcome = pullServiceSettings(link, ctx)
      nextServiceSettingsPullAt = epochTime() +
        (if outcome.retryLater: HubServiceSettingsRetrySeconds
         else: HubServiceSettingsIntervalSeconds)
    if logsGranted:
      # Drop anything queued before this session so the provider only gets
      # lines from its own watch window.
      var stale: seq[SerializedLog] = @[]
      drainCloudLogChannel(stale)
      cloudLogForwardingEnabled.store(true, moRelaxed)
    # The detached `frameos upgrade` child used to be followed from here, so
    # only a cloud-managed frame ever saw its progress. The runtime's own
    # message loop follows it now (frameos/upgrade UpgradeLogWatcher) and the
    # lines ride the ordinary log shipper to every surface, this one included.
    var recvFut: Future[HubPacket] = nil
    var lastReceivedAt = epochTime()
    var lastPingSentAt = epochTime()
    while true:
      if hubStopRequested.load(moRelaxed):
        result = sessionStopped
        break
      # React to local link changes (disconnect route, scope updates) without
      # re-reading the state file on every tick. Scope removals apply
      # immediately, including to the telemetry push loops below.
      if currentCloudLinkGeneration() != generation:
        let fresh = snapshotLink()
        generation = fresh.generation
        refreshLocalNetworkPolicy(hubFrameConfig())
        if not fresh.managed or fresh.accessToken != link.accessToken:
          result = sessionDemoted
          break
        ctx.scopes = fresh.scopes
        metricsGranted = "telemetry:metrics" in fresh.scopes
        serviceSettingsGranted = ServiceSettingsScope in fresh.scopes
        let logsNow = "telemetry:logs" in fresh.scopes
        if logsNow != logsGranted:
          logsGranted = logsNow
          cloudLogForwardingEnabled.store(logsNow, moRelaxed)
          if not logsNow:
            logBuffer.setLen(0)
      if recvFut == nil:
        recvFut = recvHubPacket(socket, HubMaxInboundBytes)
      if await withTimeout(recvFut, HubRecvTickMs):
        let packet = recvFut.read()
        recvFut = nil
        # Any frame at all — pong included — proves the link is still there.
        lastReceivedAt = epochTime()
        if packet.opcode == Close:
          if closeRejected(packet.closeCode):
            log(%*{"event": "cloud:hub:authRejected", "closeCode": packet.closeCode,
                   "reason": packet.data[min(2, packet.data.len) .. ^1]})
            result = sessionAuthRejected
          else:
            log(%*{"event": "cloud:hub:closed", "closeCode": packet.closeCode})
            result = sessionDisconnected
          break
        if packet.opcode == Ping:
          # Answered here rather than inside the receive future, so a pong can
          # never interleave with a log batch or ack already being written.
          await socket.send(packet.data, Pong)
        if packet.opcode == Text and packet.data.len > 0:
          var msg: JsonNode
          var parsed = true
          try:
            msg = parseJson(packet.data)
          except JsonParsingError:
            parsed = false
          let reply = if parsed: handleCloudVerb(ctx, msg) else: unparseableReply(packet.data)
          if reply.ack != nil:
            await socket.send($reply.ack)
          for extra in reply.extra:
            await socket.send($extra)
      # ---- periodic pushes ------------------------------------------------
      let now = epochTime()
      # ---- liveness --------------------------------------------------------
      # The hub heartbeats every 30s, so silence past HubIdleTimeoutSeconds
      # means the socket is dead even though TCP has not said so yet. Prod it
      # once per heartbeat window first: a pong resets the deadline, and a
      # broken link fails the send instead of idling on.
      if now - lastReceivedAt >= idleTimeout:
        log(%*{"event": "cloud:hub:idleTimeout",
               "silentSeconds": round(now - lastReceivedAt, 1)})
        result = sessionDisconnected
        break
      if now - lastReceivedAt >= pingInterval and
          now - lastPingSentAt >= pingInterval:
        lastPingSentAt = now
        await socket.ping()
      if logsGranted:
        let before = logBuffer.len
        drainCloudLogChannel(logBuffer)
        if before == 0 and logBuffer.len > 0:
          logBufferSince = now
        if logBuffer.len >= HubLogBatchMaxLines or
            (logBuffer.len > 0 and now - logBufferSince >= HubLogBatchMaxSeconds):
          await socket.send($logBatchMessage(logBuffer))
          logBuffer.setLen(0)
      # A `refresh_service_settings` nudge was accepted (its ack already went
      # out), or the slow staleness timer came round. Both are conditional
      # fetches: unchanged settings cost one 304 and change nothing.
      if serviceSettingsGranted and
          (serviceSettingsPullRequested.load(moRelaxed) or
           now >= nextServiceSettingsPullAt):
        serviceSettingsPullRequested.store(false, moRelaxed)
        let outcome = pullServiceSettings(link, ctx)
        nextServiceSettingsPullAt = now +
          (if outcome.retryLater: HubServiceSettingsRetrySeconds
           else: HubServiceSettingsIntervalSeconds)
      let metricsInterval = metricsPushInterval()
      if metricsGranted and metricsInterval > 0 and now - lastMetricsSentAt >= metricsInterval:
        let sample = latestMetricsSample()
        if sample != nil:
          lastMetricsSentAt = now
          await socket.send($(%*{"type": "metrics", "metrics": sample}))
      if now - lastStateCheckAt >= HubStateCheckSeconds:
        lastStateCheckAt = now
        # Pick up local settings changes (allowLocalNetworkAccess toggled on
        # the admin page) without waiting for a link-state generation bump.
        refreshLocalNetworkPolicy(hubFrameConfig())
        let (sceneId, _) = getAllPublicStates()
        let display = $frameConfig.width & "x" & $frameConfig.height
        let lanAccess = lanAccessEnabled(frameConfig)
        # A rotation or scale set on the frame's own screen: the provider's
        # mirror follows the report (hardwarePayload). A new processor speed
        # reports its governor and clock the same way.
        # And the sound: a volume key, the frame page's Sounds, a monitor plugged in.
        let looks = $frameConfig.rotate & "/" & $frameConfig.renderScale & "/" & hubCpuMode(frameConfig) & "/" &
          soundLooks(frameConfig)
        if sceneId.string != lastActiveScene or display != lastReportedDisplay or
            lanAccess != lastReportedLanAccess or looks != lastReportedLooks:
          lastActiveScene = sceneId.string
          lastReportedLanAccess = lanAccess
          lastReportedLooks = looks
          if display != lastReportedDisplay:
            log(%*{"event": "cloud:hardware:changed", "display": display,
                   "previous": lastReportedDisplay})
          lastReportedDisplay = display
          var stateMessage = helloStatePayload(frameConfig, ctx.scenesChecksum)
          stateMessage["type"] = %"state"
          await socket.send($stateMessage)
        # "There is a fresh preview of this scene on disk." Not the preview
        # itself: the provider decides whether anyone is looking before it
        # spends the frame's uplink on an asset_get, and a frame nobody has
        # open costs one small JSON message per snapshot write (at most one a
        # minute, SCENE_IMAGE_MAX_AGE_SECONDS). docs/cloud-frames.md.
        let sceneImageGeneration = sceneImageGenerationValue()
        if sceneImageGeneration != lastSceneImageGeneration:
          lastSceneImageGeneration = sceneImageGeneration
          await socket.send($(%*{"type": "render",
                                 "active_scene": sceneId.string}))
  except CloudHubAuthError:
    # Handshake-level rejection: let the thread count it toward demotion.
    raise
  except WebSocketError as error:
    # Includes the oversize/protocol refusals from recvHubPacket, which are
    # worth seeing in the log rather than silently reconnecting forever.
    log(%*{"event": "cloud:hub:socketError", "error": error.msg})
    result = sessionDisconnected
  except CatchableError as error:
    log(%*{"event": "cloud:hub:error", "error": error.msg})
    result = sessionDisconnected
  finally:
    cloudLogForwardingEnabled.store(false, moRelaxed)
    try:
      socket.close()
    except CatchableError:
      discard

# ---------------------------------------------------------------------------
# Background thread
# ---------------------------------------------------------------------------

var
  hubThread: Thread[void]
  hubThreadStarted = false

proc sleepInterruptible(seconds: float) =
  var remainingMs = int(seconds * 1000)
  while remainingMs > 0 and not hubStopRequested.load(moRelaxed):
    let chunk = min(remainingMs, 200)
    sleep(chunk)
    remainingMs -= chunk

proc cloudHubThreadMain() {.thread.} =
  {.cast(gcsafe).}:
    randomize()
    # The redial window and the rejections in a row: this thread's, by value.
    var redial: Redial
    redial.redialReset(int(HubBackoffMinSeconds * 1000))
    var enrollBackoff = HubEnrollBackoffMinSeconds
    var nextEnrollAttemptAt = 0.0
    while not hubStopRequested.load(moRelaxed):
      # Keep the private-network HTTP policy in sync with the link state and
      # the local override on every pass (idle pass = every ~2s).
      let frameConfig = hubFrameConfig()
      refreshLocalNetworkPolicy(frameConfig)
      # ---- claim-token handoff -------------------------------------------
      # Checked every pass so a pending file written after boot (setup portal,
      # flasher handoff) is picked up too; fileExists keeps the idle cost nil.
      if takeEnrollmentNudge():
        # The portal just brought the network up (or queued a fresh claim
        # token); the current backoff was earned by attempts that could never
        # have succeeded, so start over.
        nextEnrollAttemptAt = 0.0
        enrollBackoff = HubEnrollBackoffMinSeconds
      # ---- device-flow ("link code") handoff -----------------------------
      # Polls a pending flow so a link started from the admin page (or queued
      # by the setup portal for the panel) completes without a browser tab
      # driving it; starts a queued panel link once the network is up. When
      # managed enrollment succeeds this thread IS the hub client, so the
      # next pass picks the new link state up by itself.
      if deviceFlowTick(frameConfig):
        log(%*{"event": "cloud:enroll:linkCode", "ok": true})
      if epochTime() >= nextEnrollAttemptAt and fileExists(pendingEnrollmentPath()):
        # Announced BEFORE the attempt, because the attempt is what changes
        # state: a successful or permanently-rejected enrollment deletes the
        # pending file, and if the process dies between that and the outcome
        # log, the card is left unable to retry with nothing on record saying
        # it ever tried. A Pi 5 crash-looping on its display driver lost its
        # enrollment exactly that way — token redeemed, pending file gone,
        # not one line about it in a 300 KB log.
        log(%*{"event": "cloud:enroll:boot:attempt"})
        let (resolved, attempted, outcome, personalization) = processPendingCloudEnrollment(frameConfig)
        if attempted:
          log(%*{"event": "cloud:enroll:boot", "ok": outcome.ok,
                 "resolved": resolved, "error": outcome.error})
        if outcome.ok and personalization.len > 0:
          # The card's name and time zone belong in frame.json too: the
          # panel otherwise keeps the image's "FrameOS Setup" name and its
          # UTC clock until someone pushes settings from the cloud.
          applyEnrollmentPersonalization(personalization)
        else:
          # No request went out, and until now nothing said so. An expired
          # claim token deletes the pending file and gives up on enrollment
          # for the life of the card, and an unreadable one retries into a
          # growing backoff — both in total silence, which reads from the
          # logs exactly like a frame that never tried to enroll at all.
          # (Cost: a Pi 5 that came up healthy and simply never appeared in
          # the cloud, with no line anywhere to say why.)
          log(%*{"event": "cloud:enroll:boot:skipped",
                 "resolved": resolved,
                 "error": if outcome.error.len > 0: outcome.error
                          else: "no_pending_enrollment_readable"})
        if resolved:
          enrollBackoff = HubEnrollBackoffMinSeconds
          nextEnrollAttemptAt = 0.0
        else:
          nextEnrollAttemptAt = epochTime() + enrollBackoff
          enrollBackoff = min(enrollBackoff * 2, HubEnrollBackoffMaxSeconds)
      # ---- managed session ------------------------------------------------
      let link = snapshotLink()
      if not link.managed:
        sleepInterruptible(2.0)
        continue
      var reason = sessionDisconnected
      var authRejected = false
      let sessionStartedAt = epochTime()
      redial.redialAttempt()
      try:
        reason = waitFor runHubSession(link)
      except CloudHubAuthError as error:
        authRejected = true
        log(%*{"event": "cloud:hub:authFailed", "error": error.msg,
               "failures": int(redial.rejections) + 1, "limit": HubAuthFailureLimit})
      except CatchableError as error:
        log(%*{"event": "cloud:hub:error", "error": error.msg})
      if authRejected or reason == sessionAuthRejected:
        if redial.rejected():
          demoteManagedLink("invalid_link_token")
          redial.accepted()
          continue
      else:
        # On this host the row ends with any session that did not end in a
        # rejection: a 401 of the provider's HTTP API mid-session counts too
        # (pullServiceSettings), and it comes after `ready`.
        redial.accepted()
      case reason
      of sessionStopped:
        break
      of sessionDemoted:
        log(%*{"event": "cloud:hub:linkChanged"})
        continue
      else:
        discard
      # A session that lived for a while resets the backoff.
      if epochTime() - sessionStartedAt > HubBackoffMaxSeconds:
        redial.redialReset(int(HubBackoffMinSeconds * 1000))
      let jittered = redial.redialDelayMs(int(HubBackoffMaxSeconds * 1000),
                                          uint32(rand(high(int32)))) / 1000
      log(%*{"event": "cloud:hub:reconnect", "inSeconds": round(jittered, 1)})
      sleepInterruptible(jittered)

proc startCloudManagement*(frameConfig: FrameConfig) {.gcsafe.} =
  ## Starts the cloud hub thread on the runtime's config. Idempotent; the
  ## thread idles cheaply until the frame is enrolled (mode=managed in
  ## cloud_link.json) or a pending claim-token enrollment file appears at boot.
  {.gcsafe.}:
    # Policy is correct from the first render onwards, not only once the
    # thread has spun up.
    refreshLocalNetworkPolicy(frameConfig)
    if hubThreadStarted:
      return
    hubThreadStarted = true
    hubLiveConfig = cast[pointer](frameConfig)
    # A local upload replacing provider scenes must lift (or a rehydrate must
    # raise) the deny without waiting for a hub tick — the hub thread idles
    # on a standalone or demoted frame. Whichever thread replaced them runs
    # this, on its own copy of the config.
    uploadedScenesChangedHook = proc() {.gcsafe.} =
      refreshLocalNetworkPolicy(hubFrameConfig())
    hubStopRequested.store(false, moRelaxed)
    createThread(hubThread, cloudHubThreadMain)

proc startCloudHubClient*() {.gcsafe.} =
  ## Used by the enrollment routes; the managed session starts as soon as the
  ## thread observes the new link state. Boot already started the thread, so
  ## a route only refreshes the policy, on its own thread's copy.
  {.gcsafe.}:
    if hubThreadStarted:
      refreshLocalNetworkPolicy(hubFrameConfig())
    else:
      startCloudManagement(globalFrameConfig)

proc stopCloudHubClient*() {.gcsafe.} =
  ## Asks the hub thread to wind down (used on shutdown; the disconnect route
  ## does not need it — the thread notices the state change and idles).
  hubStopRequested.store(true, moRelaxed)
