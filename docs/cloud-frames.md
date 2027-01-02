# Cloud-managed frames — wire protocol

This document is the public, reimplementable contract between a frame and a
"cloud provider" that manages it directly (no self-hosted backend in between).
The product design and security rationale live in `cloud/docs/cloud-frames.md`;
this file specifies only what goes over the wire, in the same spirit as
`docs/cloud-link.md` (which it extends). Independent implementations of this
protocol require no permission or license from us.

Vocabulary: **provider** is the cloud (`https://cloud.frameos.net` by default,
user-editable, same rules as `docs/cloud-link.md`). **Frame** is the device.
**Owner** is the provider account that enrolled the frame.

A self-hosted backend is a provider too, for Linux frames that enroll with a
claim token (`docs/api-triality.md` "Linked frames"); it has no device flow and
sends none of the ESP32's messages.

## Principles (inherited, load-bearing)

- **Outbound-only.** The frame initiates every connection, including the
  management WebSocket. The provider can never reach into a device.
- **The device is the security boundary.** The cloud-profile protocol handler
  on the device has no shell, no arbitrary-file-write, and no compiled-code
  verbs — *the verbs do not exist*, they are not flag-disabled. A compromised
  provider or account is limited to installing sandboxed interpreted scenes
  and reading whatever telemetry the owner opted into.
- **Interpreted scenes only.** The provider ships node-graph scene JSON to the
  device's interpreted runtime. Compiled scenes, drivers, and shell access
  remain the domain of the self-hosted backend.
- **No long-term secrets in images.** SD images and flasher payloads carry at
  most a short-lived claim token with a small use budget (single-use by
  default). The device generates its own keypair at enrollment; the provider
  stores only the public key.
- **One control plane at a time.** A frame is managed by its self-hosted
  backend or by a provider, never both. Switching is a local action on the
  device; no provider verb can change it.
- **Frames keep working when the provider is down.** Rendering, schedules,
  and the local admin page never depend on provider reachability.

## Enrollment

Two paths mint the same thing: a `linked_clients` row with
`client_kind = "frame"` plus a `frames` row on the provider, and a
`state/cloud_link.json` (mode `"managed"`) on the device.

### A. Claim token (SD image / browser flasher / manual paste)

The owner clicks **Add frame** on the provider and receives a claim token
(`FRCT_` prefix, single use, short expiry — cloud.frameos.net: 24 h). The
token reaches the device via the SD boot-partition personalization file, the
ESP32 flasher, or by pasting it into the device's setup portal / local admin
page. The device then calls, unauthenticated:

```http
POST {provider}/api/frames/enroll
```

```json
{
  "claim_token": "FRCT_…",
  "public_key": "base64 Ed25519 public key, generated on-device",
  "hardware": {
    "platform": "pi-zero2w | pi | esp32 | …",
    "board": "raspberry-pi-5 | raspberry-pi-64 | raspberry-pi-32",
    "device": "…driver name…",
    "width": 800, "height": 480, "color": "…",
    "gpioButtons": [{"pin": 3, "label": "REFRESH"}, {"pin": 4, "label": "LEFT"}]
  },
  "frameos_version": "2026.8.1",
  "name": "…optional, e.g. from the personalization file…",
  "local_origin": "http://kitchen.local:8787"
}
```

`local_origin` (optional) is where a browser on the LAN reaches the device's
admin panel: the origin of the browser that pasted the claim token when there
is one, otherwise `http(s)://<hostname>.local:<port>` as the device knows
itself. The provider stores it on the linked client exactly as the device
flow stores the browser's origin (`/api/device/start`), and it is the one
redirect target `POST /api/frameos/login/start` accepts — a link without it
cannot complete "Sign in with FrameOS Cloud" on the device's admin page.
Same validation as the device flow: `http`/`https`, no credentials, and a
local-network host (`localhost`, `.local`, private/link-local ranges); a
value that fails is dropped, not refused. On a flow-B enrollment it only
fills an empty field, never replaces what the browser recorded.

Response `200`:

```json
{
  "access_token": "…opaque bearer, hashed at rest provider-side…",
  "token_type": "Bearer",
  "scope": "frame:managed settings:services telemetry:logs telemetry:metrics",
  "frame_id": "…",
  "status": "pending",
  "ws_path": "/api/frames/ws",
  "ws_url": "ws://10.0.0.5:3100/api/frames/ws"
}
```

`ws_url` is optional: a full `ws://` or `wss://` URL the device dials for the
management WebSocket *instead of* `{cloud_url}{ws_path}`. Providers send it
only when the socket lives somewhere other than the enrollment origin: the
route emits it whenever `FRAME_HUB_PUBLIC_URL` is configured, and otherwise
only when the enrollment request arrived on a loopback host (the `:3100`
development default). A production deployment that proxies the WS path on
the same origin leaves the variable unset and the field off the wire.
Devices hold `ws_url` to the same transport rule as `cloud_url`
(`wss://` anywhere; plain `ws://` only for localhost, `.local`/`.localhost`
and private-network hosts) and ignore a value that fails it, falling back to
the `ws_path` flow. A loopback `ws_url` counts only while `cloud_url` is
loopback too. The Linux runtime does this from FrameOS **2026.12.11**: before
that it dialed `{cloud_url}{ws_path}` whatever the answer said. It keeps the
value in `cloud_link.json` as `ws_url`, beside `ws_path`, and its endpoint is
exempt from the private-network deny like the provider's own.

Errors: `400 invalid_claim_token` (unknown/expired/budget spent), `400
invalid_public_key`, `429` on abuse, `403 frame_quota_exceeded` when the
account is at its frame limit, `403 cloud_rendered_frame_quota_exceeded`
(with `max_cloud_rendered_frames`) when the device's `hardware.platform`
names a board with no on-device renderer (`esp32-c3*`, `pico*`, or
`localRenderSupported: false`) and the account's plan has no cloud-rendered
frame left — the cloud would have to render every refresh for such a board,
which is a paid-plan entitlement (`cloud/docs/accounting-todo.md` §0.2),
together with a refresh floor held where its pictures are drawn
(`X-FrameOS-Next-Render`). Each successful enrollment spends one use of
the token's budget atomically (single-use by default; see "Multi-use claim
tokens" under Provisioning), and a use is spent only when a frame is actually
created — a rejected enrollment leaves the budget untouched, so a device that
hits the quota can retry the same token once the owner frees a slot. So a
device takes a claim token for dead at a `400` alone and asks again, at its
own pace, on anything else; a link token (flow B's bearer) is dead at any
`4xx` but a `429`. One rule for both device profiles
(`fos_cloud_enroll_answer`): the Linux runtime before **2026.12.11** dropped
a pending claim at any `4xx` but a `429`, a full account's `403` included.

Retrying is safe: a repeat of the same `(claim_token, public_key)` pair while
the frame is still pending is idempotent and returns the same `frame_id` with
a usable access token, so a response lost in flight does not strand the
device. The replay's `scope` is the link's *current* grant (an owner may have
switched a scope off in between), never the mint-time one. The same token
presented with a *different* device key is refused as
`400 invalid_claim_token` — indistinguishable from an unknown token on
purpose, since that is a different device, not a retry. (`409
public_key_mismatch` is the answer on the *bearer* re-registration path: an
already-enrolled frame's own token presented with another key.)

The frame stores its access token in a `0600` state file. Whether it needs a
confirmation click depends on the token's budget:

- **A single-use token's enrollment is born active.** Minting the token was
  the owner's deliberate, authenticated act for one device, and its budget
  means only one device can ever redeem it — asking the owner to confirm
  their own two-minute-old token again is ceremony without proof.
  Provisioning scene intent (`scene_source_frame_id`) is applied right at
  enrollment.
- **Every enrollment of a multi-use token appears as pending** — the first
  one included — and the owner confirms it (a deliberate click, showing
  hardware details) before any scene push is accepted or the account's
  service keys are pulled. A multi-use token is baked into an SD image that
  can be copied or leaked, so whoever boots a card first is not thereby the
  owner; if a foreign card raced the owner's board, it used to be born
  active with `settings:services` and the provisioning scenes, and pulled
  the account's Home Assistant / OpenAI keys. Now each board brings its own
  proof, and the scope grant only becomes usable at the owner's Confirm.
- **A token minted with a personal API token is pending too**, whatever its
  budget (the mint answers `needs_confirmation: true`). A script's
  credential minting a code is not the owner's act, and an active frame
  pulls the account's service keys; `POST /api/frames/{id}/confirm` refuses
  an API token, so the click is a person's. Such a token cannot mint a
  re-enrollment code (A2) at all: `403 api_token_not_allowed`.

Re-enrolling a revoked frame needs a fresh claim token.

### A2. Re-enrollment (a claim token bound to an existing frame)

A board that loses its settings — a factory reset, a full `0x0` flash, or a
move to a different account's frame — comes back with a brand new device
keypair and no link token. Enrolling it normally would create a SECOND frame
row for one physical device, orphaning the original's scenes, assets and logs
while it still counts against the frame quota. So the owner mints a token
*bound to the frame they already have*:

```http
POST {provider}/api/frames/claim-tokens
{"frame_id": "…a frame this account owns…"}
```

The response is an ordinary claim token plus the `frame_id` echoed back, and
the binding forces `max_uses: 1` and caps the lifetime at a week (the
default is the ordinary day; `ttl_days` above 7 or `"forever"` with
`frame_id` is refused, `400 invalid_ttl_days`) — redeeming one hands a device
the identity
of an existing frame, which is worth more than an ordinary code. Minting is
refused for a frame the session account does not own (`404 invalid_frame`), a
revoked one (`409 frame_revoked`), or any `multi_use`/`max_uses > 1`
(`400 invalid_max_uses`). Frame quota is NOT checked: no frame is created, so
an account at its limit must still be able to rescue a board.

Redemption goes through the same `POST /api/frames/enroll` with the same body
and returns the same shape, but re-keys instead of inserting:

- `frames.public_key` becomes the key the device just presented, and the
  link's token is rotated with **no grace window** (the previous credential
  is being replaced, so it dies immediately);
- `frames.id`, the frame's name, scenes, assets, logs, schedule, settings and
  status are untouched, as are the link's SCOPES — re-enrolling re-keys a
  device, it does not re-approve anything, so a `settings:services` the owner
  revoked stays revoked and the response's `scope` is the link's current list;
- a socket still held by the device that used to own the row is closed with
  `4401`: the hub compares the frame's public key against the one its session
  authenticated with.

Errors: `400 invalid_claim_token` if the token expired, the frame is gone or
revoked, or the budget is spent. Retrying with the *same* device key is
idempotent (a lost response gets a fresh access token); the same spent token
presented with any other key is refused.

Bound tokens are what the workspace's "Re-enroll over USB" control uses:
the browser flasher mints one for the frame on screen, provisions it over
serial, and reports success against that same row — no new-frame watch, no
confirmation step.

### A3. Provisioning-time scene intent

"Start it with the scenes from *that* frame", chosen while building the SD
image or flashing the board. A frame that boots into an empty workspace is
the thing this removes — most people adding a second Pi want what the first
one is already showing.

```http
POST {provider}/api/frames/claim-tokens
{"multi_use": true, "scene_source_frame_id": "…a frame this account owns…"}
```

Ownership is checked at MINT time, by the same lookup that guards
re-enrollment (`404 invalid_scene_source_frame` otherwise) — enrollment
itself is unauthenticated, so it must never be the step that decides whose
scenes travel.

The intent then makes two hops, and needs a column for each. It rides the
token, because the browser that built the image is long gone by the time the
card is flashed; and it is copied onto every frame that token enrolls,
because a multi-use card enrolls many and the token's own `frame_id` records
only the last one.

Nothing reaches the device until the owner CONFIRMS the frame. At that point
the copy runs through exactly the gates a workspace deploy runs through
(accessibility, pinned version, shell-risk refusal) and enqueues the ordinary
`set_scenes` push, so the scenes land on the board's first connection. The
intent is then cleared — it fires once and never fights the owner's own later
edits. A source frame deleted in the meantime simply means there is nothing
left to copy.

Or the scenes are named one by one, which is all a first frame can do:

```http
POST {provider}/api/frames/claim-tokens
{"scene_ids": ["…a store scene…", "…another…"]}
```

Add frame's ESP32 flasher sends the ones picked under "Scenes to start with"
(`StarterScenePicker.tsx`, `starterScenes.ts` in `cloud-frontend`): a few by
default, another few for a board that takes taps, any of the store's that run
on an ESP32, or none. At most 250 (`maxScenesPerFrame`; an ESP32 on firmware before 2026.11.17
holds 128, before 2026.11.12 32, and gets the first ones), each the account's own
or public (`400 invalid_scenes` otherwise), installed in that order after a
source frame's, at the same moment and through the same gates
(`starter_scene_ids` on the token and the frame, migration 0090). One
difference: a scene that cannot be installed any more when the board enrolls
(pulled since, or it needs a newer FrameOS than the board runs) is left out and
the others go on, because nobody is there to read a refusal. A scene whose apps
read an account key is not offered: it would start without its grant.

The self-hosted backend has no such step, and needs none: there the frame is
made before its board is flashed, with whatever scenes it was given.

### B. Link code on the device (RFC 8628)

The device-authorization flow from `docs/cloud-link.md`, initiated from the
setup portal, the local admin page, or the panel itself, with
`client_kind: "frame"` and `scopes: ["frame:managed"]`. The consent screen is
the ownership proof, so a frame enrolled this way is born `active`, not
`pending`. After approval the device calls `/api/frames/enroll` with
`{"public_key": …, "hardware": …}` and the device-flow Bearer token instead
of a claim token, to register its key and fetch `frame_id`/`ws_path`.

**The code shows on the panel.** While a flow is pending, the runner draws
the user code plus a QR of `verification_uri_complete` over whatever the
frame is showing (`frameos/cloud/device_flow.nim` `activeLinkCode()`, drawn
in `runner.nim` beside the local-presence overlay), so the person in front
of the frame can claim it without ever opening the local admin page — the
same possession ceremony as the LAN-access code, in the other direction.
The hub thread polls the flow in the background (`deviceFlowTick`), so a
link started from the admin page completes even after the browser tab
closes, and the code comes down the moment the flow resolves or its window
lapses.

**From the frame's own screen.** The settings panel's frame page offers
**Link to cloud** on a frame no control plane holds
(`docs/scene-settings.md` "Connecting the frame"): a Pi queues the same panel
link code as the portal below, and an ESP32 runs the flow on its cloud task
(`fos_cloud.c`, scopes `frame:link` + `frame:managed`, then
`/api/frames/enroll` with the flow's Bearer token; nothing survives a reboot,
and an unclaimed window just ends). The page shows the code, where to enter
it and a QR code of `verification_uri_complete`, which `/device` fills in;
it is a presence code, and the frame keeps no picture while it shows.

**Starting one without a browser.** The setup portal's cloud option no
longer requires a claim code: saved without one, it queues
`state/cloud_link_code_pending.json`, and once the frame is online the hub
thread starts the device flow and the panel shows the code. An unclaimed
window restarts a fresh code (each start is a provider round trip; after 12
unclaimed starts the frame gives up until the next boot or admin-page
retry). Picking another control mode in the portal, or `POST
/api/cloud/disconnect`, retires the queue.

### Scopes

`frame:managed` is the base scope: connect the WS, receive scene/settings
pushes, report state. Telemetry is opt-in per scope, exactly as reserved in
`docs/cloud-link.md`:

| Scope | Allows the provider to |
|---|---|
| `frame:managed` | manage this frame (scenes, declarative settings, state) |
| `settings:services` | serve this frame the account's service API keys (see "Service settings") |
| `telemetry:logs` | receive and retain device logs |
| `telemetry:metrics` | receive and retain device metrics |

Scope changes use the existing `/api/backends/scopes` mechanism (additions
need owner approval on the provider's device screen; removals are immediate).
A claim-token enrollment grants all four up front (since 2026-08-03); links
made before that carry `frame:managed` only and are **never backfilled** —
adding a scope the owner did not approve is the silent escalation the flow
refuses. The owner instead flips two per-frame switches in the frame's
Settings panel (`service-settings/enabled`, `telemetry/enabled` below), which
grant or remove the scope on the link itself. Scopes are read once per
WebSocket session, so the telemetry switch also queues a `restart_runtime`
for an active frame; until the device reconnects, a frame without
`telemetry:logs` shows an empty Logs panel that names the switch.

## The management WebSocket

The frame dials `wss://{provider}{ws_path}` — or the enrollment response's
`ws_url` verbatim when one was given (see Enrollment) — with
`Authorization: Bearer <access_token>`. Plain `ws://` is acceptable only for
the hosts `docs/cloud-link.md` allows for `http://` providers — localhost,
`.local`/`.localhost` names, and private-network literals (RFC1918, loopback,
link-local, CGNAT). Devices enforce this: a `cloud_url` that is neither
`https://` nor one of those plaintext dev hosts is refused at provisioning
time and never enrolled against, because the claim token, the bearer token
and every scene push ride this connection.

All messages are JSON text frames: `{"id": "…", "type": "…", …payload}`.
`id` is set by the sender; replies carry the same `id`. Message types the
device does not recognize are answered — like every other verb — with an ack
carrying the failure: `{"id", "type": "ack", "ok": false, "error":
"unknown_verb"}`, and audit-logged on the device. A verb that *is* in this
document but is not implemented by the device's profile (see "Device
profiles" below) is answered `"error": "unsupported_verb"` instead, so a
provider can tell a smaller profile apart from a protocol violation.

Message size: providers and devices both cap a single text frame. A device
may cap lower than the provider — the ESP32 firmware refuses anything over
**512 KiB** (a message is held in memory whole) and acks
`message_too_large`. Providers should keep pushes well under the smallest
profile they target rather than relying on the cap. The cap is on one
message, not on what a frame stores: from 2026.11.12 an ESP32 keeps as many
scenes as its state partition has room for (up to 128), and a set whose
message would be over 512 KiB reaches it in parts, each a message under the
cap ("A set in parts" below).

### Session start

1. Frame → provider: `{"type": "hello", "frameos_version": "…",
   "hardware": {…}, "states": {…scene state…}, "scenes_checksum": "…"}` —
   `scenes_checksum` is the checksum of the last `set_scenes` the device
   applied **and still holds**; a device whose scene store is gone (a
   reformatted or wiped `/state`) sends `""`, never a remembered value. An
   empty checksum is the one mismatch the provider resolves by itself:
   cloud.frameos.net re-queues the assigned `set_scenes` push ahead of the
   drain, since the device holds nothing a push could clobber. Every other
   mismatch (a preview replaced the set, a push was never acked) is shown to
   the owner as out of sync and left to a deploy. The optional
   **`scene_count`** (Linux runtime **2026.9.21**+) is how many interpreted
   scenes the frame holds, whoever put them there: it is how a provider
   learns that a frame which just joined already runs scenes of its own, and
   that a `scenes_get` is worth asking — see "Scenes the frame already had".
2. Provider → frame: `{"type": "challenge", "nonce": "base64"}` — the nonce is
   at least **32 random bytes**, and the minimum is on the *decoded* length,
   not on the base64 text. A device signs nothing shorter and nothing over
   256 bytes (`fos_cloud_nonce_ok`, one rule for both device profiles: the
   ESP32 signed any nonce of 1 byte and more until firmware **2026.12.11**).
   The Linux runtime counts such a challenge as a rejection; the ESP32 leaves
   it unanswered and the provider's window closes the socket.
3. Frame → provider: `{"type": "auth", "signature": "…"}` — proves possession
   of the enrolled private key, so a leaked bearer token alone cannot
   impersonate a device.

   **The signature is computed over the raw bytes obtained by base64-decoding
   `nonce`, not over the base64 text.** The frame must base64-decode the
   nonce, sign those bytes with its Ed25519 private key, and base64-encode the
   64-byte signature; the provider verifies the signature against the same
   decoded bytes it generated. (Signing the base64 text is the obvious
   mistake, and it fails silently — the socket simply closes.)
4. Provider → frame: `{"type": "ready", "pending_commands": N,
   "scopes"?: ["frame:managed", "telemetry:logs", …]}` — then drains the
   durable per-frame command queue in order. The optional `scopes` array is
   the link's currently granted scope list; a device should treat it as
   additive truth and enable the matching push loops (telemetry above all) —
   it is how a frame whose enrollment response under-reported the grant
   learns it may send logs and metrics without re-enrolling. `pending_commands`
   is a promise about what follows: the ESP32 firmware (2026.10.7+) holds the
   first render of a boot until that many verbs have been dispatched, up to
   20 s, so a scene switch that waited out a deep sleep lands in that render
   instead of after a wasted one (`cloud:boot_commands` in the device log says
   `drained`, `timeout` or `no_session`). A provider that announces fewer than
   it then sends merely loses that optimisation; one that announces more
   costs the frame the timeout on every wake.

The hello's `hardware` object is the same shape enrollment sends; a provider
should persist it on each successful session start so its copy tracks the
device (cloud.frameos.net does, size-capped at the same 4 KiB the enroll
route applies). Without that refresh the enrollment-time snapshot goes stale
the first time the panel or firmware changes. One report is not kept as it
comes: a device's word is its own, so a report that would make the provider
draw for a frame it did not draw for (a board with no renderer where the
frame had one) is kept only while the account's plan has a cloud-rendered
frame left, counted as at enrollment; otherwise the frame stays what it was
("The plan" under "Hardware the cloud renders for"). It also says what can
change on the frame itself, on its own screen (docs/scene-settings.md "The
frame page"): `rotate` and `renderScale`, in every hello and `state`. A
provider's settings mirror should follow them unless a `set_settings` is still
on its way. The frame's Wi-Fi network is never reported, and there is no verb
that sends a frame one.

### The processor speed on a Pi

`cpu_mode` (`auto` | `battery` | `performance`) is both profiles' setting. On
an ESP32 it is the chip's clock at boot (embedded/esp32/README.md "Processor
speed"); on a Linux frame, from FrameOS 2026.11.15, it is the kernel's CPU
frequency governor, applied live on the reload the push causes:

| `cpu_mode` | governor | |
| --- | --- | --- |
| `auto` (default) | `ondemand` | the highest clock while busy, the lowest while idle |
| `battery` | `powersave` | always the lowest clock |
| `performance` | `performance` | always the highest clock |

The runtime sets it at start and on every reload (`frameos/src/frameos/
cpu_mode_linux.nim`, the mapping in `cpu_governor.nim`): a root runtime writes
the cpufreq policies itself, a Buildroot runtime running as `frameos` asks the
privileged door (`set-cpu-governor`, docs/buildroot-privileges.md), a
Raspberry Pi OS `pi` user goes through `sudo -n`. A governor the kernel does
not offer (`cpu:governor:unavailable` in the log, once) and a machine without
cpufreq are left as they are; nothing fails over it. Buildroot images since
`cpufreq.default_governor=ondemand` joined their cmdline.txt
(docs/boot-partition.md) boot on `ondemand` already; older cards boot on the
Pi kernel's `powersave` and move at the runtime's start. A push lands in
frame.json as `deviceConfig.cpuMode`, where a backend keeps it too
(`device_config.cpuMode`, app/utils/cpu_mode.py). The `hardware` report
carries `cpuMode`, `cpuMhz` (the first policy's clock at the report: on
`auto` it moves with the load) and `cpuGovernor`.

`platform` is frame.json's deployment MODE (`buildroot`, `rpios`, `esp32-s3`,
…), never a board. Linux frames additionally send **`board`** — the Buildroot
platform key of the hardware they detected themselves to be, i.e. which SD
image they run — so a provider can offer "write another card for this frame"
without asking. It is derived from `/proc/device-tree/compatible`, and it is
omitted rather than guessed on boards FrameOS publishes no image for.

The provider must verify the signature against the enrolled public key and
close the socket on mismatch, with WebSocket close code **4401** (also used
when a frame is revoked mid-session). A challenge that simply goes
unanswered within the provider's auth window closes with **4408** instead:
a slow device — an e-paper frame mid-refresh can stall for a minute — must
be able to miss the window and redial without it counting as an
authentication rejection. An upgrade rejected before the socket opens — bad
or unknown bearer token — is a plain HTTP `401`.

The frame reconnects with jittered exponential backoff (a device picks its
delay uniformly from the lower half of a doubling window, so a fleet that
lost the provider together does not come back in lockstep); the provider
treats the WS liveness as `last_seen_at`. The `4401` close and the HTTP
`401` count toward the demotion rule under "Device-side state and
demotion"; `4408` never does.

### Provider → frame verbs (complete list)

The device rejects and audit-logs anything not listed here. Every verb is
acked: `{"id", "type": "ack", "ok": true}` or
`{"id", "type": "ack", "ok": false, "error": "…"}`. The ack carries only
`id` / `ok` / `error`; verbs that return data send it as a separate
frame → provider message carrying the same `id`.

Common `error` values, beyond the per-verb ones in the table:
`unknown_verb` (not in this document), `unsupported_verb` (in this document
but not in this device's profile), `message_too_large`, `invalid_json`,
`no_memory`. A message that does not parse is acked `invalid_json` under the
`id` the device could read off its bytes (the outermost object's, a string
without escapes or a number), so the durable command fails at once; with no
such `id` there is nothing to ack. Both profiles read it with one function
(`fos_cloud_message_id`); the Linux runtime before **2026.12.11** answered
`invalid_message` with no `id`.

| Verb | Payload | Device behavior |
|---|---|---|
| `set_scenes` | `{"scenes": […interpreted scene JSON…], "checksum", "scene_id"?: "…", "state"?: {…}}` — every scene object carries `"origin": {"href", "storeSceneId", "version", "sceneId"}`, the store page, scene uuid and version the bytes came from (stamped by the provider from the assignment; a device persists it with the scene and never interprets it) | validate as interpreted node-graph JSON (`error: "invalid_scenes"`); refuse any compiled/source payload — an app node shipping `.nim` sources without a JS implementation refuses the whole push (`error: "not_interpreted"`); hot-reload via the uploaded-scenes path; persist locally so a reboot without cloud keeps rendering; ack once the payload is accepted and persisted, then `scene_ack` once it is actually live (no `scene_ack` if the hot-load fails — the frame is then genuinely out of sync). The optional `scene_id` names which of the pushed scenes to activate (default: the first) and `state` carries its initial public scene-state values — the shape the workspace's "preview on frame" flow produces |
| `set_schedule` | `{"schedule": {…}, "utcOffsetMinutes"?: N}` | replace the scene schedule (`{"events": [{"id", "minute": 0-59, "hour": 0-23, "weekday": 0 daily/1-7 mon-sun/8 weekdays/9 weekends, "event", "payload", "every"?, "at"?}…]}`; the last two make an entry a turn of a loop, docs/schedule.md); the provider resolves `disabled` flags before pushing — devices fire every event they are given. An entry's `event` is fired onto the device's own event queue, so the schedule is also the cloud-safe **automatic reboot**: `setCurrentScene` (`payload: {sceneId, state?}`), `restart` (`payload: {}` — the runtime exits and init relaunches it) and `reboot` (`payload: {}` — the device's privileged reboot, the same one the `reboot` verb runs; on the ESP32 both are `esp_restart()`). Firmware before **2026.8.32** hands an unknown event to the scene as a silent no-op rather than refusing the push, so the provider's panel gates the two maintenance entries on the reported version (disabled with a reason, never hidden). The optional `utcOffsetMinutes` is the provider's current frame-local UTC offset, for devices that match in local wall-clock time without a tz database; a device without that need (or one that takes its offset from a backend settings poll, as the ESP32 firmware does today) ignores the key |
| `set_settings` | `{"settings": {…}}` | allowlisted declarative keys only. **Base five** (every managed frame): `name`, `rotate`, `scaling_mode`, `timezone`, `debug` (`interval` was a sixth until 2026.11: a frame renders on its scenes' refresh intervals, and the cloud drops an `interval` an older app still sends). **Extended batch** (Linux runtime from **2026.8.30**, gate on the frame's reported `frameos_version` — older firmware refuses the whole verb on the first of these it sees): `flip` (`""`/`horizontal`/`vertical`/`both`), `error_behavior` (`{mode, retry_seconds, silent_retry_seconds, silent_retry_forever, silent_window_minutes, show_error_retry_seconds}` — the frontend/backend spelling), `control_code` (the runtime's shape: `{enabled: bool, position, size, padding, offsetX, offsetY, qrCodeColor: "#rrggbb", backgroundColor}`), `metrics_interval` (seconds; `0` disables the sampler, applied live), `max_http_response_bytes` (64 KiB … 64 MiB — a provider can lower a device's per-request bound, never raise it past the runtime default), `save_assets` (`bool`, or `{appKeyword: bool}`), `timezone_updater` (`{enabled, hour}` only — the download URL is never accepted from a provider; the device carries its own URL across the write). **Hardware batch** (Linux runtime from **2026.8.31**, gated the same way; the display driver reads all three at init, so the device RESTARTS its runtime after persisting them instead of reloading — a few seconds of blank panel): `palette` (the SPA's shape, `{colors: ["#rrggbb", …] (0–16), name?, colorNames?}`; an empty list hands the panel back its built-in palette; **also the ESP32 from 2026.10.4**, which keeps the color list alone in its config and dithers to it from the next render on — no restart, names never reach the device), `device_config` (STRICTLY `{partial, partialMaxAreaPercent, partialMaxRefreshesBeforeFull}` — the device PATCHES its deviceConfig with what is sent and refuses any other sub-key; VCOM, pins, upload URL/headers, SD-card and render-mode wiring never move), `gpio_buttons` (`[{pin 0–48, label 1–32 chars, role?}]`, ≤16, the whole list replaced, duplicate pins refused; `[]` unbinds every button; `role` — one of the events contract's button roles, what the button MEANS to a scene, otherwise derived from the label — is a Linux item key from **2026.9.23** only: firmware between 2026.8.31 and that refuses the whole push on it, so a provider strips it below the input batch's floor, which the cloud route and the reference SPA both do). Which of the three apply to a frame depends on the panel it reported (`hardware.device`): the SPA renders only the applicable fields, the device silently ignores an inapplicable one. **Display driver** (Linux runtime from **2026.9.22**, gated the same way): `device`, the frame.json driver key (`framebuffer`, `pimoroni.hyperpixel4sq_touch`, `waveshare.EPD_7in5_V2`, … — a letter, then letters, digits, `_`, `.` and `-`, at most 64). Release images ship every driver as a shared library, so the device persists the key and runs the same driver setup an on-device admin save does (`frameos driver-setup --reboot-if-required`, through the privileged door on Buildroot): overlays and `/boot/config.txt` may change and the frame may REBOOT; otherwise setup restarts the runtime itself. Width and height follow from the new driver at init and reach the provider in the next `hardware` report. Only the key moves — pins, VCOM and upload URLs stay the device's, which is why the reference SPA does not offer `http.upload`. An unknown but well-formed key is accepted and loads no driver (the frame keeps rendering for the web preview), so it can always be pushed back. **Input batch** (Linux runtime from **2026.9.23**, gated the same way; Linux only — the ESP32 has no keyboard or pointer, every `key*`/`pointer*` event in the events contract is `hosts.esp32: false`): `input_settings` (`{keyboardLayout, grabKeyboard}` — a layout id from `docs/events-contract.json` `keyboard.layouts` (`us`, `gb`, `de`, …, default `us`) and whether the runtime takes USB keyboards away from the console; at least one key, no others; the device REPLACES its stored object, so a provider sends both; read when the input drivers start, so the runtime RESTARTS). **Frame page** (Linux runtime and ESP32 from **2026.11.5**, gated the same way): `frame_settings_on_screen` (`bool`, on by default) — whether the settings panel on the frame's own screen offers its frame page behind the gear (Wi-Fi, rotation, scale, Restart and Reboot, docs/scene-settings.md "The frame page"); a reload on Linux, live on an ESP32. Off is overridden on the device itself (a Pi's `frameos-settings-unlock` file on the boot partition, an ESP32's console `set settings_unlock 1`), so a frame whose Wi-Fi broke while it was off can still be fixed at the frame. **ESP32-only** power keys `deep_sleep`, `deep_sleep_on_battery`, `wake_check_seconds`, `battery_pin`, `battery_divider`, and from firmware **2026.8.39** `battery_enable_pin` (the GPIO that switches the battery divider on for a reading, `-1` = always on; gate on the reported version like the other late keys), and from firmware **2026.10.12** `buzzer_pin` (the GPIO of the board's buzzer, which clicks on a registered button press, ticks at every whole second the key stays down and clicks again, lower, on its release (from firmware **2026.10.15**, the ticks and a wake press treated the same from **2026.10.16**; before that the press tone ran until the release, a second at most, and a wake got a chirp of its own), and clicks from a 100 Hz base for a press the frame could not queue — 45 on the reTerminal E-series, 48 on the reTerminal Sticky, `-1` = silent) and `buzzer_tone_hz` (the press click's pitch, 100–10000, default 2000, 4000 from the Sticky preset; the release click is 0.7 of it) — both applied live, reported as `hardware.buzzerPin` / `hardware.buzzerToneHz`; and from firmware **2026.10.20** `voice_chat` (the microphone switch of the voice chat, `docs/voice-chat.md`) and the PDM microphone's `mic_clk_pin` / `mic_data_pin` / `mic_pwr_pin` (reTerminal E1001/E1002: 42 / 41 / 38, `-1` = none; the power pin `-1` = always powered) — all applied live (the firmware opens the microphone at every session), reported as `hardware.voiceChat`, `hardware.microphone` and `hardware.micClkPin` / `micDataPin` / `micPwrPin`; and from the same **2026.10.20** `led_pin` (the board's status LED, which follows the buzzer's notes so a frame without a buzzer still shows a press, a hold and the voice chat's cues — 6 on the reTerminal E1001/E1002, 48 on the E1004, `-1` = none) and `led_type` (`gpio` lit high — the E1004 —, `gpio_inverted` lit low — the E1001/E1002 —, `ws2812` one addressable pixel), both applied live, reported as `hardware.ledPin` / `hardware.ledType`; the same report carries `hardware.rtc`, `hardware.charger` and `hardware.climateSensor` (the I2C chips that answered at boot — on the E-series a PCF8563 clock, a SY6974B charger whose word on USB power rides the metrics as `usbPower` / `charging`, a SHT4x) and `hardware.sdCard` (mounted). **Sound** (Linux runtime and ESP32 from **2026.12.7**, gated the same way; docs/audio.md): `volume` (0–100) and `muted` (`bool`), the frame's one volume and mute; `microphone_off` (`bool`: no voice chat and no recording) and `input_gain` (-12–24 dB, added to what the microphone hears); and on Linux alone `sound_route` (`{media, feedback, record, voice}`, each an output's or an input's id from `hardware.soundOutputs` / `hardware.soundInputs`, `""` automatic; at least one key, no others). All applied live, kept in the frame.json's `deviceConfig` on a Pi (a reload) and in NVS on an ESP32, reported as `hardware.volume`, `muted`, `microphoneOff`, `inputGain` and `soundRoute`. `brightness` joins the list once the runtime grows a brightness setting. Unknown or non-allowlisted keys → the whole verb is refused (`error: "setting_not_allowed"`); a value that fails the device's shape check (an unknown sub-key, a color that is not `#rrggbb`, an out-of-range number) → the whole verb is refused (`error: "invalid_settings"`) — the device validates every value itself, the provider's validation is UX |
| `refresh_service_settings` | `{}` | advisory nudge: "your service settings changed, re-fetch them". The payload is **always empty** — API keys never ride the command queue (see "Service settings"). Ack on *accepting* the nudge, not on completing the fetch: the fetch is HTTP, on the device's own schedule, and a failed fetch must not look like a refused verb. Requires `settings:services`; a device without it acks `ok: false` with `insufficient_scope` |
| `scenes_patch` | `{"checksum", "base_checksum", "order": ["<scene id>", …], "put": [scene, …], "scene_id"?: "…", "state"?: {…}}` — `esp32` profile, from firmware **2026.11.6** | a `set_scenes` sent as only what changed: `put` are the scenes that differ from the set named by `base_checksum`, `order` every id the frame should hold, in order (a scene not named is dropped), `checksum` the whole new set's. Refused with `base_mismatch` when the frame does not hold that set, `no_room` / `patch_refused` when it cannot store it; a provider answers a refusal by sending the row as a `set_scenes` (older firmware answers `unknown_verb` and gets the same). A patch that names a `scene_id` is written at once rather than paced around renders (somebody waits to see it), and its `state` opens that scene, as `set_current_scene`'s does; one whose `checksum` the frame already holds (the install landed, then "Push & activate") switches and is `scene_ack`ed at once. Acked and `scene_ack`ed exactly as `set_scenes` is, so the queue row stays a `set_scenes`: the hub decides at send time (`lib/scenes-patch.ts`), from the digest per scene (`scene_hashes`) kept on the last acked row of the set the frame reported. A push whose one message would be over the device's cap on a message is several of these, each against the checksum the one before left ("A set in parts" below). **`keep: true`** (firmware **2026.11.17**): no `order` and no `base_checksum`; the `put` scenes are added to whatever the frame holds (one of the same id is replaced) and nothing else changes. The hub sends it for a row that names the scenes it adds (`add`: an AI preview, the editor's "Preview on frame") when it does not know the set the frame holds (it came from a backend or the frame's own store, or an earlier add left it), and then drops the row's `scene_hashes`, so the next push that adds nothing goes whole. A refusal fails the row (never resent as the whole list), and so does firmware before the flag (`frame_scenes_unknown`): sent whole, the cloud's list replaced every scene it never saw. **`remove`** beside `keep` (firmware **2026.12.8**): ids taken off after the puts, one that is not there no error; `put` may then be left out. It is what a Remove or Discard asked on the frame sends ("Scenes a push would remove") |
| `set_current_scene` | `{"scene_id": "…", "state"?: {…}}` | switch active scene; the optional `state` object carries public scene-state field values, forwarded to the scene exactly as the local `setCurrentScene` event would. `scene_id` is the scene's id, the same on both profiles (until 2026.10.18 the full/Pi runtime registered pushed scenes as `uploaded/<id>`; it still accepts that form) |
| `get_state` | `{}` | bare ack, then a separate `{"id", "type": "state", …}` message with the same `id` carrying the `hello`-shaped state |
| `get_logs` | `{"since"?: iso-ts, "limit"?: N}` | bare ack, then a `log_batch` message with the same `id` carrying the buffered lines (requires `telemetry:logs`; device caps `limit` at 1000) |
| `get_metrics` | `{}` | bare ack, then a `metrics` message with the same `id` carrying the newest sample, one object as in every `metrics` message (requires `telemetry:metrics`). A Linux frame's ack also has its buffered samples as an array under `metrics`, which a provider need not read; until FrameOS **2026.12.10** that array was all a Linux frame sent, so the verb answered ok and the provider got no sample. With nothing sampled yet the ack comes alone (an ESP32 answers `no_metrics`) |
| `render` | `{}` | trigger a re-render |
| `scene_event` | `{"name": "…", "payload"?: {…}}` | **an event for the scene the frame is showing, said by the provider** — the one generic event verb (FrameOS **2026.9.21**; older firmware answers `unknown_verb`, so a provider gates it on the reported `frameos_version` — the event contract's `since`, `docs/events-contract.json`). `name` is 1–63 bytes (`invalid_event`); `payload`, when present, is a JSON object or `null` (`invalid_payload`) and reaches the scene's listeners as the event's payload. What may ride it is the event contract's answer for the `cloud` origin (`docs/events.md`): a contract event that lists `cloud` and is **not a device command** — `button` (`{"pin"?, "label"?, "level"?}`, indistinguishable to the scene from a press of the frame's own GPIO button) and `setSceneState` (`{"state": {…}, "render"?: true}`: the scene applies the public state; a state change renders on its own, `render: true` asks regardless). Device commands (`reboot`, `restart`, `reload`, `metrics`, `uploadScenes`) and events the cloud origin may not emit (`init`, `keyDown`, …) are refused `event_not_allowed`: they have verbs, scopes and audit lines of their own, and this verb is not a second door to them. **Any other name is a custom scene event**, and the frame delivers it only when the scene it is showing declares it for this origin — `"customEvents": [{"name": "nextPage", "origins": ["cloud"]}]` in the scene JSON. An undeclared one is still acked `ok` and then dropped with an `event:refused` line in the frame log (the ack says "queued", not "handled"), so the reference provider asks the same question of the frame's assigned scenes before queueing and answers 404 `unsupported_event` itself. Acks: Linux acks once the event is on the runtime's queue (`queue_full` when it is not); the ESP32 delivers under the runtime lock before acking and answers **`busy`** when a render holds the lock past 3 s — the event was not delivered, send it again. **Not idempotent** — a press delivered twice is two presses — so the reference provider never redelivers it (see "Message size and delivery guarantees") |
| `reboot` | `{}` | reboot the device |
| `restart_runtime` | `{}` | restart the FrameOS process |
| `set_display_power` | `{"on": bool}` | power the panel itself off or back on — the runtime keeps rendering either way. The flag is required; a missing or non-boolean `on` is refused with `invalid_payload` rather than guessed. **Linux only** (the ESP32 profile answers `unsupported_verb`): only the framebuffer and HyperPixel drivers can do anything with it — the framebuffer (`vcgencmd display_power`, falling back to blanking `fb0`) and the HyperPixels (2.1" Round, 4.0 and 4.0 Square: controller sleep-in plus the backlight GPIO). Every other Linux driver accepts the verb and does nothing, so a provider should offer it per **display** (`hardware.device`), not per plane. E-paper holds its image unpowered and has no backlight, which is why the microcontroller profile has nothing to switch |
| `notify_update_available` | `{"version"?: "…"}` | nudge the device to update itself — the provider supplies no URLs and no binaries (today's provider sends a bare `{"id","type"}` frame; a `version`, if present, is logged and otherwise ignored). The full profile answers by running its own signed release upgrade (`frameos/upgrade.nim`: fetch the latest published release for its target, verify the minisign signature on-device, stage, restart — a nudge while an upgrade is in flight, or on an up-to-date install, is a logged no-op, so at-least-once redelivery is safe); the ESP32 fetches its control plane's signed OTA manifest (see the profile table; the self-hosted backend serves the same shape at `/embedded/ota/manifest`) |
| `assets_list` | `{}` | bare ack, then a separate `{"id", "type": "assets", "assets": [{"path", "size", "mtime", "is_dir"?}…], "truncated"?: true}` message with the same `id`. Paths are **relative to the device's assets directory** (`assets_path`, default `/srv/assets`) — never absolute. A device may bound the listing (the reference cap is 5000 entries) and must then say so with `"truncated": true` rather than silently stopping. Every asset verb takes an optional `"storage"`, and the listing says which storages the device has (`"storages"`): see "Asset storages" below |
| `image_get` | `{}` | the frame's current rendered image. Bare ack, then the same `asset_chunk` stream `asset_get` uses (same `id` correlation, same caps); the first chunk's `content_type` says what the device produces (the Linux runtime sends `image/png` of its last render, the ESP32 packs `image/bmp` from its framebuffer). `ok: false` ack with `no_image` when nothing has rendered yet, `busy` on a small device already streaming |
| `scenes_get` | `{}` | every interpreted scene the frame holds, as the JSON its owner would export. Bare ack, then the same `asset_chunk` stream `asset_get` uses (same `id` correlation, same 8 MiB cap — `too_large` past it), `content_type: application/json`, carrying ONE document: `{"scenes": […scene JSON…], "active_scene": "…", "skipped_compiled": N}`. Scene ids and `active_scene` are the scenes' own ids. The uploaded set comes first and wins an id both of the device's stores hold. `skipped_compiled` counted the compiled scenes a Linux runtime held and never sent; since 2026.12.0 there are none and it is always 0, kept for readers of older frames. Read-only, and nothing the local admin page's scene export would not hand over. Both profiles: the ESP32 (firmware **2026.11.17**) sends the scenes its store holds, which came from a backend it no longer has, its own scene store or the flasher's samples, and no `skipped_compiled`. Its hello says `scene_count` only for a set the provider did not push, and once per set (the etag of the set last sent is kept in NVS until the link goes): reading every scene file is about half a second each on a 32 MB board's `/state`, and a sleeping board connects on every wake. Errors: `read_failed`, `too_large` |
| `asset_get` | `{"path": "…", "thumb"?: true}` | read one file from the assets directory. Failure is an ordinary `ok: false` ack: `invalid_path` (traversal, absolute, or outside the assets directory), `not_found`, `is_directory`, `too_large` (the reference cap is **8 MiB** raw), `busy` (a small device already streaming another file). Success is a bare ack followed by one or more `{"id", "type": "asset_chunk", "seq": 0…N, "data": "<base64>", "done": bool}` messages with the same `id`, in order; the first chunk also carries `"size"` (total raw bytes), `"mtime"` and `"content_type"`. A read that fails after the ack ends the stream with `{"type": "asset_chunk", "id", "error": "…", "done": true}` and the provider discards the partial file. With `thumb`, a device that can generate thumbnails (Linux) returns a small preview — the reference implementation fits it inside 320×320 and encodes PNG, and says so in `content_type`, which is what a provider should trust; a device that cannot (ESP32) returns the original bytes, so the shared Assets panel asks an ESP32 for the thumbnails of images of 1 MiB or less only (`frontend/src/utils/deviceThumbnails.ts`): one 6 MB photo's held the bench E1004's uploads up for minutes |
| `asset_put` | `{"path": "…", "data": "<base64>"}` | store one file in the assets directory. The whole payload rides a single message, so the raw size is bounded well under the inbound frame cap (the reference device cap is **2.5 MiB** raw — `too_large` past it; bigger files ride `asset_put_chunk` below); the filename component is sanitized by the device exactly like a local admin upload, parent folders are created as needed, and an existing file at the path is replaced. Errors: `invalid_path` (traversal, absolute, outside the assets directory, or a dot-directory — see below), `invalid_data` (empty or undecodable base64), `too_large`, `write_failed`. The ack carries `"asset": {"path" (relative, as stored), "size", "mtime", "is_dir"}` |
| `asset_put_chunk` | `{"upload_id": "…", "offset": N, "data": "<base64>", "complete"?: true, "path"?: "…"}` | store one file that does not fit a single `asset_put`, as offset-addressed chunks under one `upload_id` (`[A-Za-z0-9_-]{1,64}` — it becomes a filename component on the device). The provider sends one chunk, waits for its ack, sends the next; the last one carries `complete: true` and the destination `path` (sanitized like `asset_put`, dot-directories refused). Offsets make redelivery idempotent — hub delivery is at-least-once, and a chunk that arrives twice overwrites itself instead of appending. `offset: 0` starts (or restarts) the part; an offset past what has landed means an earlier chunk was lost and is refused with **`chunk_gap`** — the provider restarts the file from 0 under a fresh id. The part lives outside the assets directory (Linux: the admin upload temp root; ESP32: `.uploads/` on the card) until the final chunk moves it into place, so a half-uploaded file is never listable or renderable; parts nobody finishes are swept on the next session start (Linux, after 6 h) or at card mount (ESP32); an ESP32 holds 8 parts at most and, from firmware **2026.11.17**, makes room for a new one by removing those nobody wrote for 15 minutes, where it used to answer `too_many_uploads` until its next boot. Per-chunk raw cap: what one inbound frame carries (the reference Linux runtime takes up to `HubMaxAssetUploadBytes` = 2.5 MiB, an ESP32 ≈ 256 KiB); assembled-file cap **64 MiB** (`too_large`). Non-final acks carry `"received": <part bytes so far>`; the final ack carries `"asset"` exactly like `asset_put`. Errors: `invalid_upload_id`, `invalid_offset`, `invalid_data`, `invalid_path`, `chunk_gap`, `too_large`, `write_failed`. Firmware from before 2026.8.30 answers `unknown_verb`; a provider then knows only single-frame files fit and says so |
| `asset_mkdir` | `{"path": "…"}` | create a folder (and parents) in the assets directory. Errors: `invalid_path`, `write_failed` |
| `asset_delete` | `{"path": "…"}` | delete a file or folder (recursively) in the assets directory. Errors: `invalid_path`, `not_found`, `write_failed` |
| `asset_rename` | `{"src": "…", "dst": "…"}` | rename/move a file or folder within the assets directory (the destination's parent folders are created). Errors: `invalid_path`, `not_found`, `write_failed` |

Explicitly absent, by design (see `cloud/docs/cloud-frames.md`): shell/exec,
PTY, arbitrary file read/write, SSH anything, network/WiFi config, admin
credentials, update URLs, agent/profile state, compiled scene deploys. The
asset verbs are deliberately not a file API: they are confined to the assets
directory (the same user-content directory the local admin's Assets panel
serves), and the device — not the provider — resolves and bounds every path.
Additionally, the write verbs (`asset_put`/`asset_put_chunk`/`asset_mkdir`/
`asset_delete`/`asset_rename`) refuse any path containing a dot-component: dot-directories
(`.thumbs`, `.frameos`) are the device's own plumbing (thumbnail cache, scene
snapshots) — readable via `asset_get` where the provider knows a specific
path, but never writable from the wire.

#### Asset storages

An ESP32 has two places for files: its **assets folder** (`/srv/assets`: the
TF card when one is mounted, otherwise the flash) and its **internal storage**
(`/srv/internal`, the flash). Scenes reach both. The asset verbs
(`assets_list`, `asset_get`, `asset_put`, `asset_put_chunk`, `asset_mkdir`,
`asset_delete`, `asset_rename`) take an optional **`"storage"`**: absent (or
`"assets"`) is the assets folder, `"internal"` the internal storage. Every
path stays relative to the storage named, and the dot-component and
traversal rules above hold in each. Every reply to those verbs (the `assets`
listing, `asset_chunk`, the acks) echoes `"storage"`, and a storage the device
lacks is the verb's ordinary error reply with **`storage_unavailable`**.

The `assets` listing also carries **`"storages"`**: `[{"id", "name"}…]`,
the places the device has, with display names the device chooses
(`[{"id": "assets", "name": "TF card"}, {"id": "internal", "name": "Internal
storage"}]`, or just the internal one with no card). A listing without it —
older firmware, every Linux frame — means `[{"id": "assets", "name":
"Internal storage"}]`. The machine-readable half is
`docs/cloud-frames-contract.json` `assetStorages` (ids, which profiles have
them, the default listing) and `errors.asset_storage`.

A device that does not know the field ignores it and acts on its assets
folder, so **a provider names `internal` only to a frame whose newest
listing reported it, and never puts the field on the wire for the default**
(a command for the assets folder is byte-identical to one from before
storages). The reference provider keeps one cached listing and one file cache
per storage, files a reply under the storage its command asked of (never the
device's echo), and refreshes the written storage's listing after a write.
Its HTTP routes take `?storage=` (`invalid_storage` for an id the contract
does not know, `storage_unavailable` for one the frame did not report; both 400), and
the listing answers `storages` and `storage` beside `assets`. A virtual frame
has the assets folder alone and refuses the rest with `storage_unavailable`.

### Device profiles

Not every device implements the whole verb table, and a provider must be able
to tell "this device is smaller" from "you sent something that is not in the
protocol". A device answers `"error": "unsupported_verb"` for a verb that is
in the table but outside its profile, and `"error": "unknown_verb"` for
anything else. Both are ordinary `ok: false` acks, so a durable command queue
drains either way. The provider's own `ack` and `error` (its answer to a
message it would not take, `frame_not_confirmed` while a frame waits to be
confirmed) are notices and no verbs: a device answers them nothing and logs
nothing, on every profile.

**What never becomes a setting.** Everything a provider can change is in the
table above; the rest of `frame.json` is the device's, whatever else moves
later: deployment mode, driver wiring (VCOM, pins, explicit dimensions — the
driver key itself is a setting since 2026.9.22), flash and GPIO wiring,
SD-card wiring, Wi-Fi/hotspot credentials, private-network elevation, frame
HTTP/admin/TLS access and keys, SSH/backend/agent configuration, mountpoints,
HTTP-upload URLs and headers, arbitrary update URLs (the tz-updater URL
included — the device carries its own across a push), and service API secrets.
Raw `assets_path` and `log_to_file` paths are not exposed either; if they are
ever wanted remotely they get redesigned as bounded toggles on fixed
FrameOS-owned directories. Hardware identity reported by the frame stays
authoritative. Adding a key is ONE change: an entry in
`docs/cloud-frames-contract.json` (its rule, which profiles take it, from
which firmware version, whether it restarts the runtime), then
`python3 frameos/tools/generate_cloud_contract.py` — see "The contract"
below. Because the device refuses the WHOLE push on a key it does not
recognise, nothing new goes out before the frames understand it: the
provider gates each key on the frame's reported `frameos_version` against
the contract's `since`.

### The contract

`docs/cloud-frames-contract.json` is the machine-readable half of this
document: every `set_settings` key with a declarative value rule
(`bool` / `int` / `number` / `string` with enums, bounds and formats /
`object` with allowed keys / `array` / `map` / `anyOf`), which profile takes
it and since which firmware version, restart flags, companion keys; the verb
table with the scope each verb requires; and the wire limits per profile.
`frameos/tools/generate_cloud_contract.py` turns it into committed tables —
`frameos/src/frameos/cloud/contract_gen.nim` (Linux runtime),
`embedded/esp32/main/fos_cloud_contract_gen.h` (ESP32, its profile only),
`embedded/pico/src/pk_cloud_contract_gen.h` (Pico, its profile only),
`cloud/apps/auth-web/src/lib/cloud-frames-contract.gen.ts` (cloud) and
`frontend/src/utils/cloudFramesContract.gen.ts` (SPA: keys, floors, restart
flags) — and `--check` fails CI when they are stale. Each consumer keeps a
~100-line walker of the table (`contract.nim`, `fos_cloud_contract.c`,
`pk_cloud_contract.c`, `cloud-frames-contract.ts`); the two cross-field rules the language cannot
say (a palette's `colorNames` count, duplicate GPIO pins) are listed under
`extraChecks` and hand-written in each.

`docs/cloud-frames-fixtures.json` is the conformance corpus: a
`set_settings` object in, the verdict per profile out (`ok`, or the error
token the push is refused with), plus verb-table cases. The Linux runtime
(`test_cloud_contract.nim`, through the real handler), the firmware
(`main/tests/test_fos_cloud_contract.c`, built on the host with cJSON), the
Pico's (`embedded/pico/tests/test_pk_cloud_contract.c`, its profile's
verdicts) and the cloud (`cloud-frames-contract.test.ts`, also the SPA's
lists) all run it: one verdict per case, whoever walks the table. A rule
that drifts fails in CI instead of on a customer's frame.

A profile named in the contract's `thinProfiles` (`pico`) is a board that
runs no scene: its plane draws for it. It takes a subset of what the full
profiles take, never a key or a verb of its own (the generator refuses one),
and it stands outside the parity the full profiles are held to: a setting
both a Pi and an ESP32 take is not owed to a board with nothing to apply it
to.

| Profile | Implements | Answers `unsupported_verb` for |
|---|---|---|
| Full (Linux/Raspberry Pi FrameOS) | the whole table | — |
| ESP32 (microcontroller firmware) | `set_scenes`, `set_current_scene`, `get_state`, `render`, `scene_event` (from firmware **2026.9.21**; delivered under the runtime lock before the ack, `busy` when a render holds it past 3 s; a thin-client build without the scene runtime answers `unsupported_verb`), `reboot`, `restart_runtime` (identical to `reboot`: on ESP32 the runtime *is* the firmware), `set_settings` (the `name`/`rotate`/`scaling_mode` subset plus the power keys `deep_sleep`, `deep_sleep_on_battery`, `wake_check_seconds` (all picked up on the next render pass) and `battery_pin`/`battery_divider` (acked, then deferred-rebooted — the ADC is set up once at boot; from firmware **2026.8.39** also `battery_enable_pin`, the divider's enable GPIO, same deferred reboot, gated on the reported version; from firmware **2026.10.12** `buzzer_pin` and `buzzer_tone_hz`, the button beep's GPIO and pitch, applied live; from firmware **2026.10.20** `voice_chat` and the microphone's `mic_clk_pin`/`mic_data_pin`/`mic_pwr_pin`, and the status LED's `led_pin`/`led_type`, all applied live; from firmware **2026.11.5** `frame_settings_on_screen`, applied live; from firmware **2026.12.7** `volume`, `muted`, `microphone_off` and `input_gain`, applied live), and from firmware **2026.8.31** `debug` (debug_logging, pushed into the Nim runtime on the next render pass), `max_http_response_bytes` (1 KiB … 64 MiB; handed to the runtime at init → deferred reboot) and `gpio_buttons` (the Pi shape, ≤ FOS_GPIO_BUTTONS_MAX = 8 entries, labels without `:`/newline; `fos_buttons_init` runs at boot → deferred reboot) — a provider gates those three on the reported version, and any other allowlisted key refuses the whole verb with `setting_not_allowed`, so a provider should not enqueue them; `rotate` is normalized to 0/90/180/270 and, when it actually changes, acked first and then rebooted, because the renderer sizes its canvas once at init; `scaling_mode` is normalized to contain/cover/stretch/center and applied live on the next render pass — it is the fallback fit for image consumers without their own placement, so no reboot. from firmware **2026.8.34** `timezone` (an IANA name) plus `timezone_data` (that zone's **tzdata slice**: its transitions from last year to ten years out in the full tzdata.json's `{timezones, dstChanges}` shape, ~1.5 KB — the chip carries no tz database, so the slice is the zone. The device keeps it at `/state/tz.json`, loads it into the Nim runtime's chrono (exact conversions for scenes and apps) and installs the POSIX TZ rule chrono derives from it with `setenv("TZ")`, so libc `localtime`, QuickJS `Date` and the on-device schedule all follow, DST included; applied live, gated on the reported version like the 2026.8.31 keys. The provider fetches the slice from `https://tz.frameos.net/zone/<Zone>.json` (published by the `../tz` generator; the self-hosted backend cuts it from its own tzdata) and sends it in the command payload only — it is never stored as a frame setting. A `timezone` without `timezone_data` is still accepted: the device fetches the same URL once on its next online render pass. `timezone_data` on its own is refused. Before 2026.8.34 the device's only timezone concept was the `utcOffsetMinutes` that rides along with `set_schedule`, which firmware with a zone installed now ignores in favour of the zone), `assets_list`, `asset_get`, `asset_put`, `asset_put_chunk` (parts under `.uploads/` on the card, 256 KiB raw per chunk), `asset_mkdir`, `asset_delete`, `asset_rename` (all seven only while the SD card is mounted — otherwise an empty listing / `not_found`; `thumb` is ignored and the original bytes are returned; write acks are sent after the SD write finishes, from the same job queue the reads use), `image_get` (`image/bmp`), `get_logs` (replays the on-device ring of the last 128 lines), `get_metrics` (newest sample; the device also pushes a `metrics` message after every render pass when `telemetry:metrics` is granted), `set_schedule` (evaluated on-device once per wall-clock minute; matching uses the installed time zone (2026.8.34+, `timezone` setting) or, without one, UTC plus a provider/backend-supplied `utcOffsetMinutes`; `setCurrentScene`, `render`, and from firmware **2026.8.32** `restart`/`reboot` — both `esp_restart()` after flushing the log — are handled by the firmware, anything else is handed to the Nim runtime), `refresh_service_settings` (the firmware's
settings poll fetches the service groups itself — from the provider on a cloud-only
frame, from the FrameOS backend's `/embedded/settings` payload when one is
configured, in which case the nudge is refused `backend_managed` because the
provider is not that frame's settings source; the copy lives in RAM and is
re-pulled every boot), `notify_update_available` (signed cloud OTA: manifest + download from the provider, minisign Ed25519 over BLAKE2b-512 verified against the baked key before the boot slot switches), `scenes_get` (from firmware **2026.11.17**: the scenes its store holds) | `set_display_power` (e-paper holds its image unpowered and has no backlight, so the firmware's display layer exposes nothing to switch) |
| Pico (thin client: Raspberry Pi Pico W / Pico 2 W, from firmware **2026.12.11**) | `set_scenes` and `set_current_scene` (acked and nothing kept: the cloud holds the scenes, their state and which one shows, "Hardware the cloud renders for"; either asks the board for its next picture now), `set_settings` (`name`, `rotate`, `debug`, `deep_sleep`, `deep_sleep_on_battery` are the board's; `render_scale`, `timezone` with or without `timezone_data`, `palette`, `colors` and `event_map` are checked by the same rules and are the cloud's to draw with; any other key refuses the whole push, `setting_not_allowed`), `refresh_service_settings` (nothing to fetch: the cloud renders with the account's keys; a new picture is asked for), `get_state` (the `state` message: what the board is and shows), `render`, `scene_event` (the cloud holds the event and sends `render` in its place, so the board only ever hears `render`), `reboot`, `restart_runtime` (the same thing) | every other verb: no schedule (`set_schedule`), no files (`assets_list` and the asset verbs, `image_get`), nothing asked on demand (`get_logs`, `get_metrics`: its log and a metrics sample are pushed at each check-in), no update over the air (`notify_update_available`: its firmware is a `.uf2` copied onto the board), `scenes_get`, `scenes_patch`, `set_display_power`, the `lan_access_*` verbs. The cloud does not queue these for a Pico: a route answers `409 unsupported_verb` or `404 unsupported_event`, and what would queue by itself is recorded as failed with `unsupported_verb` (`enqueueFrameCommand`). One message is 6 KB at most (`PK_CLOUD_MESSAGE_MAX`, the cloud's `picoMaxMessageBytes`); a longer one is acked `message_too_large` under its id, and a settings push that would be longer is refused by the route before it is kept or queued (`400 settings_too_large_for_device`, `frameSettingsRefusal`) |

The ESP32 profile is a subset because the firmware has no scheduler, no log
buffer and no metrics buffer to expose, and updates itself from its own
configured archive. A provider should degrade gracefully — hide or disable
those controls for a frame whose `hardware.platform` is `esp32`, rather than
enqueueing commands that will come back refused. Logs still flow: `get_logs`
stays unsupported (nothing buffered to replay), but the firmware pushes
`log_batch` messages while the session is live and `telemetry:logs` is in
the ready scopes — a tick coalescer (up to one batch per second, ≤60
lines), error acks ignored — and, right after each `session_ready`, one
batch replaying the lines of the device's 128-line ring that no session
forwarded yet (the boot's first seconds; whatever was logged while the
socket was down).

### Frame → provider messages

| Type | Payload | Notes |
|---|---|---|
| `state` | `hello`-shaped | sent on scene change / significant events. `states` is keyed by scene id (`{sceneId: {field: value}}`) on every profile: ESP32 firmware before **2026.10.5** sent its one resident scene's state flat, which a provider read as no state at all |
| `log_batch` | `{"logs": [{"timestamp", "scene"?, "payload"}…]}` | only with `telemetry:logs`; batched (device: ≤2 s / ≤100 lines); provider stores with a hard per-frame retention cap and counts retained bytes toward the account's storage usage |
| `metrics` | `{"metrics": {…}}` | only with `telemetry:metrics` |
| `sleep` | `{"wake_in_seconds", "next_render_at"?, "reason", "wake_check"}` | ESP32 (firmware **2026.8.41**+), sent synchronously right before `esp_deep_sleep` halts the CPU: back (and redialing) in `wake_in_seconds`; `next_render_at` is the unix time of the next panel refresh (omitted without a synced clock; later than the wake when the wake is only a `wake_check_seconds` command check-in, `wake_check: true`); `reason` is `battery` / `always` / `battery_critical`, or `checkin` from a board without PSRAM closing its check-in ("Hardware the cloud renders for" below): awake and pulling pictures, back on the socket in `wake_in_seconds`, which the SPA shows as "next check-in in 4 min". The forecast is an upper bound: a press on a registered GPIO button wakes the frame early (firmware **2026.8.42**+), and the reconnect clears it like any other. The provider stores the forecast (`next_wake_at` / `next_render_at` / `sleep_reason` on the frame row, cleared again on the next connect), **terminates the socket itself** — a halted chip sends no close frame, and waiting for the heartbeat to notice would keep the frame "connected" for up to a minute after it went dark — and records the disconnect as `asleep`. The SPA shows "asleep · wakes in 5 min" (and "overdue" when the wake never comes) instead of "last seen just now"; for firmware without the message it estimates the wake from the pushed power settings. The ESP32 metrics sample carries `onBattery` (the firmware's own cell-present test) for that estimate |
| `scene_ack` | `{"checksum", "active_scene"}` | after a successful `set_scenes` or `scenes_patch`, drives provider-side sync state. When the acked checksum matches the provider's current assigned set, the provider also promotes its per-scene deploy ledger (`assigned_scene_state` → `deployed_scene_state` on the frame row) so the workspace can name WHICH scene is still pending on later edits |
| `assets` | `{"id", "assets": […], "truncated"?}` | reply to `assets_list`; the provider caches the latest listing per frame (the reference provider rejects listings over **256 KiB** of JSON rather than truncating them) |
| `asset_chunk` | `{"id", "seq", "data", "done", …}` | reply stream to `asset_get`, `image_get` and `scenes_get` (the command the `id` names decides where the bytes go — a `scenes_get` reply is never stored as an asset); the provider reassembles in order, bounds the total at its per-file cap, and discards the partial file on a chunk carrying `"error"` or on disconnect |
| `render` | `{"active_scene": "…", "image"?: "image_get"}` | "I have written a fresh snapshot of this scene." Announcement only, never bytes — see Previews below. A provider that does not want it can ignore it entirely. `image: "image_get"` (ESP32 firmware **2026.8.43**+) says the device keeps no snapshot files — its image is its framebuffer — so a provider that wants the picture fetches it with `image_get` (into its current-image slot) rather than `asset_get` of a per-scene PNG |

A provider must tolerate unknown frame→provider types (forward compatibility).

### Scenes a push would remove

An ESP32 holds one set of scenes, and a `set_scenes` replaces it. A frame that
came from a backend, or installed from its own store, holds scenes no push of
the provider carried, so the provider's first one would take them all.
cloud.frameos.net never sends that push by itself (`lib/own-scenes.ts`):

- **What counts as the frame's own.** The frame is an ESP32, its
  `hardware.storage` reports scenes, and the checksum it reports is not one of
  a set the provider sent. A push added beside the frame's set (`keep`) leaves
  that set the frame's. The scenes counted are the ones in
  `hardware.storage.sceneBytes` that the push does not carry and that no push
  the frame acked did. A frame that reports an empty checksum has an empty
  store and loses nothing. A Linux frame keeps its own scenes beside the
  provider's.
- **The refusal.** Every route that sends the scene list answers
  `409 {"error": "frame_has_own_scenes", "count": 133, "detail"}` before
  anything is assigned. The owner is asked, and `replace_own_scenes: true` in
  the same request is their yes (`POST …/scenes`, `…/scenes/add`,
  `…/device-scenes`; the MCP tools' argument of that name). It holds until a
  push lands.
- **The hub asks again as it sends**, for the pushes nobody is there to answer
  for (a resync, a replay, a starter set): the command fails with
  `frame_has_own_scenes` and the frame keeps what it has.
- **A change asked on the frame itself is never refused for them**
  (`panel-scenes.ts`: Install, Update, Remove, Discard in the store or the
  scene list there). Nobody at the frame can answer the question, and the frame
  is always theirs to change. The push is marked `beside`, and the hub sends a
  `keep` patch: the scenes that differ from what the cloud has put on that
  frame, and `remove` for the cloud's that left the list
  (`buildScenesBesideMessage`; what the cloud has there is `beside_hashes` on
  the acked rows). The frame's own scenes are not touched and not imported.
  Taking a scene off needs firmware 2026.12.8; before it Remove and Discard
  answer `frame_has_own_scenes`. A scene of the frame's own that came from the
  store is deleted by the frame when the cloud answers `scene_not_assigned`.
- **A switch to a scene the frame has is only a switch** (`heldBesideOwnScenes`,
  the event route and the voice chat): on a frame whose set is not the
  assigned one, activating a scene re-pushes the set with it active, and the
  hub's refusal of that push took the switch with it.
- **A preview is added beside them** (`add`, docs/scene-previews.md), the
  store's on the frame included.
- `GET …/scenes` says `own_scene_count`, which the workspace shows in place of
  "no scenes yet".

### Scenes the frame already had

A frame that ran on its own — scenes built on its admin page, or left by a
backend it no longer has — and then joins a provider keeps rendering them,
while the provider, which has assigned it nothing, would list an empty frame.
`scenes_get` is the device → provider path that closes the gap.

- **When the provider asks.** On session start, for a CONFIRMED frame whose
  hello carries a positive `scene_count`, that has no scene assignments, and
  whose owner has not already imported or dismissed what it holds. The ask is
  queued ahead of the drain with a short TTL and supersedes an unanswered
  earlier one; while the owner is undecided it is repeated on every connect,
  so an import never works from a snapshot older than the frame's last
  session. Firmware from before the verb sends no `scene_count` and is never
  asked.
- **What the provider keeps.** The reply, as sent, one per frame
  (cloud.frameos.net: `frame_device_scenes`), parsed defensively — entries
  without a usable id, duplicates of an id and anything flagged compiled are
  dropped — plus a names-only summary for its UI. The bytes are dropped the
  moment the owner imports or dismisses; an undecided report ages out with
  the frame's logs.
- **Import is the owner's act, never automatic.** It mints scenes in their
  library, spends their quotas and re-renders their panel, so
  cloud.frameos.net offers it ("This frame is running 3 scenes of its own…")
  and does nothing until asked. Each reported scene becomes a private draft
  through the ordinary publish path (validation, moderation, quotas, audit),
  is added after whatever the frame is already assigned, and the set is
  pushed as an ordinary
  `set_scenes` with `scene_id` = the reported `active_scene`, so the scene on
  screen stays on screen.
- **An import grants no service keys.** What a scene declares is the
  DEVICE's say, and claim-token enrolments hold `settings:services` by
  default: granting "what the imported scenes declare" would let a frame that
  is not the owner's — a leaked multi-use claim code, a confirm, one click on
  a banner about scenes — declare every group and pull the account's keys.
  An imported scene is a new assignment like any other, granted nothing; the
  answer's `needs_settings_groups` names what it asks for and the owner grants
  it where grants are always made. Until then a frame whose link holds
  `settings:services` renders such a scene without its key — the local copy
  of a cloud-owned group is removed by the first service-settings pull.
- **Everything in the report is untrusted.** It is parsed defensively and
  bounded (8 MiB, 256 scenes, 64 levels of nesting — checked iteratively,
  since the digest recurses), names reach the UI and the audit log as text,
  and the scene bodies are code: imported drafts are private, pass the store's
  moderation and risk classification, never go onto a frame when shell-risk,
  and — being served with a store `origin` like every cloud scene — still go
  through the preview key-consent gate in the browser. Drafts are only minted
  within the account's remaining scene budget, settled BEFORE any moderation
  or classifier call, so a long report cannot be used to spend model calls.
- **A device never answers "none" for a set it could not send.** An empty
  `scenes` is an empty store. What does not fit in memory or cannot be read is
  an error chunk (`no_memory`, `read_failed`), and the device offers the set
  again on its next connect. An ESP32 reads and sends one scene at a time
  (`fos_scenes_json_stream`), and remembers a set as offered only once it
  went out whole. Before 2026.12.8 it built the set in one block, and a board
  with 133 scenes (6 MB beside 3 MB free) reported none, once and for good.
- **Dedupe: re-enrolment must not fork a library.** A frame that is deleted
  and enrolled again, or a second frame flashed from the same card, reports
  the same scenes. In order: a scene whose `origin.storeSceneId` names a store
  scene the account may install, and whose stamped (else newest) version
  holds exactly this content, is that store scene — pinned at the matched
  version when it is another publisher's, so joining is never the moment
  someone else's newer code lands; else a scene this account already imported
  with exactly this content (a ledger keyed on the account and the content
  digest) is that draft; else a new draft. "Exactly this content" is the
  sha256 of the scene's canonical JSON — keys sorted at every depth, `origin`
  removed, since the copy a provider pushed back carries a stamp the original
  never had. A scene edited on the frame since is different content and
  becomes a new draft: overwriting either copy would lose work.
- **What happens to the frame's own copy.** Nothing — a provider never
  deletes local content. After the push one id names two copies on a Linux
  frame: the owner's on disk and the provider's uploaded one. The uploaded
  copy is the scene while its set is resident (`setCurrentScene`, a schedule
  entry, a button all get it), and it keeps the persisted state the frame
  already had for that id (`state/scene-<id>.json`): an album keeps its
  place. Replace the uploaded set, or deploy changed scenes to the disk (a
  deploy after an upload wins the ids they share), and the disk copy is the
  scene again. The ESP32 holds one scene set: its scenes stay until a push
  that adds nothing replaces the set, and the import's push is that push
  (the imported copies are the set from then on). Until the owner imports,
  a scene the cloud adds to it (an AI preview) goes as a `keep` patch,
  beside what the frame holds, never as the cloud's list.

### Previews

**The cloud never renders a hardware frame's scenes, and never asks a device
to take a screenshot on demand.** Both were considered and refused:
server-side rendering means the provider holds every scene's data sources and
API keys, and an on-demand screenshot verb is a camera into someone's home
that a stolen account could point wherever it liked. (A virtual frame has no
hardware to do the rendering: the provider is its device, by the owner's own
choice. See "Virtual frames".) The two things that *are* allowed are
narrower:

- **Before deploy**, a scene is previewed by running it in the browser, in
  the WebAssembly build of the FrameOS runtime. The data stays with whoever
  opened the page; the server renders nothing.
- **After deploy**, the provider may keep a copy of the snapshot the device
  already takes for itself. The runner saves a PNG per scene under
  `{assets}/.frameos/scene_images/` on every scene switch and whenever the
  one on disk is over a minute old, because the on-device admin and the scene
  switcher use it too; an Android frame keeps it in memory instead
  (`scene_image_store.nim`), never on its eMMC. Nothing new is rendered for
  the cloud's benefit.

The `render` message is what makes the second one timely without making it
expensive. The device announces the snapshot; the provider decides whether to
spend the frame's uplink on fetching it, and the reference provider fetches
only while somebody has that frame open in a browser (`preview_watched_at`,
stamped by the preview routes and by an attached browser socket, with a
three-minute window). A frame nobody is looking at costs one small JSON
message per snapshot and nothing else — no polling, no scraping, and no
standing stream of images out of a home.

The fetch itself is the ordinary `asset_get` verb (or `image_get` when the
announcement says so), so a provider that ignores `render` entirely still
gets previews the moment a tile asks for one; it just gets them a render
late. Devices must not send `render` more than once per snapshot write, and
providers should cap the resulting fetches per frame regardless (the
reference hub allows four a minute).

Two things make this work for a frame that deep sleeps between renders. A
fetch queued while the frame is asleep must outlive the sleep: the reference
provider measures every command's TTL from the frame's announced
`next_wake_at` rather than from now (a two-minute `image_get` on a
fifteen-minute sleeper expired every time; so did a five-minute
`set_current_scene`, which is why "activate" on a sleeping frame never took
until 2026-10-12). The converse also holds: a sleeping or offline frame
renders nothing, so a snapshot the provider already holds is not stale while
it sleeps. The reference provider re-fetches a cached snapshot only toward a
connected device, and never queues per-scene snapshot fetches toward ESP32
firmware at all (it has no snapshot files; every one came back `not_found`),
so a tile poll during a sleep no longer parks one command per scene in the
queue. And "someone is looking" has to span one sleep: the
frame renders exactly once per wake, so the reference hub adds the frame's
last announced `wake_in_seconds` to its three-minute watch window when that
frame's `render` arrives. On the device side, an `image_get` that lands at
`hello` — before the wake's render exists — waits for that render (up to
150 s) instead of answering `no_image`, and the deep sleep holds (up to 45 s)
while the stream is still going out.

A provider acks `log_batch` and `metrics` with `ok: false` and `rate_limited`
when the frame exceeds its ingestion budget, or `payload_too_large` when a
message is over the size the provider retains. Neither is fatal: the device
should drop the batch and keep going rather than reconnect.

A provider may also stop listening to a socket that sends faster than it
handles: the reference provider closes with WebSocket code **1008**
(`message_rate` past a sustained 500 messages a second after a burst of
2000, `message_backlog` once 1024 messages or 32 MiB are waiting to be
handled; `cloud/apps/frame-hub/src/inbound-guard.ts`), and drops without an
answer the `ack`, `render` and `sleep` messages past a per-frame ceiling no
working frame comes near (1200, 600 and 60 a minute). Streaming a file back
in chunks as fast as the link takes them stays far under all of it. A device
reconnects as after any other close.

### Message size and delivery guarantees

Both ends cap inbound message size and close the socket rather than allocate
past it. The reference provider caps frames at **4 MiB**; a device may cap
lower and refuse with `message_too_large` (the ESP32 profile caps at 512 KiB,
what it holds in memory for one message) — so a provider must be prepared for a `set_scenes`
push to be refused on size by a small device, and should bound the payloads it
enqueues accordingly rather than relying on the device to absorb them. A
provider that must shed a slow consumer closes with WebSocket code **1013**
(try again later); the device treats that as an ordinary disconnect and
redials on its normal backoff.

Command delivery is **at-least-once**. A command written to a socket that dies
before its ack stays queued and is redelivered on the next session, so a
device may see the same `id` twice: every verb but one is idempotent, and a
device should ack a repeat exactly as it acked the original. Action verbs
carry a TTL and are expired rather than redelivered once it passes.

The exceptions are delivered **at most once**: written to a socket, never
requeued (`delivered_once` in the queue). `reboot`, `restart_runtime` and
`notify_update_available` because the disconnect that follows is their
expected effect, not a lost write — redelivering a reboot on every reconnect
reboots a frame in a loop until the TTL runs out. `scene_event` because it is
the one verb that is not idempotent: it carries a button press or a scene's
`nextPage`, and a lost press is one the person sees did nothing and makes
again, while a doubled one turns two pages.

### How big a set may be

250 scenes a frame (`maxScenesForFrame`): an ESP32 on older firmware has fewer
(128 before 2026.11.17, 32 before 2026.11.12), refused as `409
too_many_scenes` with `max`. The scenes together are 12 MiB at most on an
ESP32 that takes its set in parts (firmware 2026.11.12), whose `/state` may
have room for less, and 3 MiB on every other frame: a Linux frame takes a push
as one message, and the renderer of a frame drawn on the server loads the
whole set for each picture. Over it is `400 scenes_payload_too_large`.

### A set in parts

A `set_scenes` whose one message would be over the device's cap is sent as
several messages, each under it, and ends with the frame holding exactly the
pushed set under the push's checksum. It is no verb of its own and needs
nothing new of a device: the parts are the `scenes_patch` and `set_scenes`
the ESP32 profile already has, to firmware from **2026.11.12** (the first
whose store holds more than one message carries; older firmware and every
other profile get the one message, as before).

- **Knowing the set the frame holds**, every part is a `scenes_patch`. A
  part that is not the last has an `id` of its own and a `checksum` of its
  own, a digest of the set that part leaves: never the push's (the frame
  would report the push done) and never the one it is against (a device acks
  a patch whose checksum it holds as applied already). The next part names
  it as `base_checksum`. A device moves the checksum a patch must name when
  the set is live, not when it is stored, so the provider sends the next
  part on the `scene_ack` of the part's checksum (or a `hello` or `state`
  that reports it), not on its `ack`.
- **Not knowing it** (a new frame, a set changed at the frame, a patch the
  frame refused), the first part is a `set_scenes` of the scenes that fit,
  under a checksum of its own, and patches follow.
- **The last part** carries the command's `id`, the push's `checksum`, its
  `scene_id` and `state` and the whole `order`. Its `ack` and `scene_ack`
  are the command's: the queue row is acked once, when the last part is, and
  its deploy progress leaves `sending` then.
- **Every set between two parts is a set the frame can run**: the new set's
  scenes, the ones sent so far as pushed and the others as the frame had
  them, never more than 128. A scene the push drops goes with the first
  part, so its room is free for what comes, except the scene on the panel
  (the frame's last reported `active_scene`): that one stays until the last
  part, and a scene on the panel that the push changes is put with the last
  part, so the panel changes once. A first `set_scenes` holds the scene on
  the panel when the push has it.
- **A part again**: the same row and the same set held give the same part,
  so a part delivered twice is one change. After a reconnect the `hello`
  says which set the frame holds, and the row goes on from there: the next
  part if the last one landed, the same part if it did not.
- **A part refused** (`base_mismatch`, `no_room`, `patch_refused`): when it
  was a patch, the row starts again without a base, once (a `set_scenes` of
  the scenes that fit replaces what the frame holds a scene at a time, where
  a patch needs room beside it). A second refusal, or a refused `set_scenes`
  part, fails the command with the device's error, and the frame keeps the
  smaller set it holds under that part's checksum: out of sync with what is
  assigned, which the workspace shows.
- **A part taken and never live** (its `ack`, then no `scene_ack`: the
  device could not load it) is sent again when the command is due for
  redelivery, three times, then the command fails `scenes_not_applied`.
- **A set no part can carry** fails before anything is sent:
  `too_many_scenes` (more than the 128 a device's set holds),
  `payload_too_large` (one scene that no message under the cap holds).

The reference provider (`cloud/apps/frame-hub`, `nextScenesPart` in
`cloud/apps/auth-web/src/lib/scenes-patch.ts`) aims a part at 256 KiB, half
the cap: the device holds a message and its parsed tree together. A scene
bigger than that goes alone.

### Queue observability

A queued command is an intention, not an event: a battery frame that sleeps
for hours takes the reboot, the render and the scene push on its next wake,
and until then "sent" and "applied" look identical from the account side. Two
endpoints make the difference visible.

`GET /api/frames/{id}/commands` returns what is still waiting, oldest first —
the same order the hub drains in:

```json
{"commands": [
  {"id": "…", "type": "reboot", "status": "pending",
   "created_at": "…", "expires_at": "…", "sent_at": null}
]}
```

`status` is `pending` (never written to a socket) or `sent` (written, not
acked — the hub redelivers those, so they are still waiting). Rows past their
TTL are filtered out rather than swept: reading the queue must not mutate it.
Payloads are deliberately NOT echoed — a `set_scenes` payload is a whole scene
bundle, and the only payload field worth reporting is `set_current_scene`'s
`scene_id`, a public store id the owner already sees.

`DELETE /api/frames/{id}/commands/{command_id}` cancels one while it is still
undelivered, moving it to the same terminal state a superseded command gets
(`expired`, with `cancelled` in `error`) rather than deleting the row. It
answers 404 when there is nothing to cancel — already delivered, already
expired, already cancelled — because a pretend success would have the UI claim
it stopped something the device had already run. Nothing can recall a command
the device already has; that is exactly why action verbs carry short TTLs.

The self-hosted backend keeps the same queue for its ESP32 frames
(`backend/app/utils/frame_commands.py`: the same statuses, TTLs, supersede and
at-most-once rules, the same two routes). An ESP32 is a fresh boot on every
wake and cannot be pushed to, so it pulls the queue over HTTP on every pass
and acks each command by id (`embedded/esp32/README.md`, "Commands and state
across deep sleep"); an awake frame is nudged to pull at once. A deploy there
is two rows (`set_scenes`, `set_settings`) the backend acks itself when the
frame's pull reports the ETags it serves. Its Linux frames are still deployed,
restarted and rendered by immediate SSH/HTTP pushes with nothing durable to
observe. Same wire shape either way, so the workspace's "Waiting for the
frame" panel is one component (docs/api-triality.md).

## Service settings

Scenes need third-party credentials to render: an Unsplash access key, an
OpenAI API key, a Home Assistant URL and token. On a self-hosted frame these
come from the backend's settings table; on a cloud-managed frame they belong
to the **owner's provider account**, and the frame fetches them.

**They are fetched, never pushed.** The command queue is durable and is never
pruned, so a key that entered it would live in the provider's database — and
in every backup — long after the owner deleted it; it would pass through the
WebSocket hub; and at-least-once redelivery could hand a device a credential
that had already been revoked. So the socket carries only the zero-payload
`refresh_service_settings` nudge, and the keys travel over a device-authed
HTTPS request the device makes itself. (In the provider's database the keys
are encrypted at rest; this pull is one of the two places they are ever
decrypted, and the owner's own settings API shows them only as a masked
hint.)

```http
GET {provider}/api/frames/{id}/service-settings
Authorization: Bearer <access_token>
If-None-Match: "<etag from the last fetch>"      # optional
```

Response `200`:

```json
{
  "settings": {
    "unsplash": { "accessKey": "…" },
    "homeAssistant": { "url": "https://ha.local", "accessToken": "…" }
  },
  "groups": ["homeAssistant", "immich", "unsplash"]
}
```

- `settings` — group → field → value, for every group that has a usable
  value. Deliverable are the services of `docs/services.json` with their
  `fields` (never their `planeFields`, the AI chat's key among them), and any
  service of the owner's own (`docs/service-keys.md`) with every key it has,
  sent to FrameOS 2026.12.8 and later. An empty
  string counts as "not configured" and is omitted.
- `groups` — every group the owner has **granted** the frame's assigned
  scenes, whether or not the owner has filled it in. A group in `groups` but
  not in `settings` is one the frame needs and the account has not set; the
  device may surface that ("this frame needs an Unsplash key") but must not
  invent a value for it.
- A board the cloud renders for (`planeKeepsSceneState`) gets `groups` and an
  empty `settings`: its scenes run on the cloud, which renders with the keys,
  and the board deletes the copies it held (`docs/server-rendering.md`
  "Nothing to keep on the board").

**A scene's own declaration is a request, not a grant.** A published scene
is anyone's code, and the `settings` list in its bundled `config.json` says
what it *wants*, not what it may have. The provider records, per assignment
(scene × frame), what the assigned version **declares** and what the owner
**granted** — the workspace shows the declared groups when a scene is
installed and lets the owner tick or untick them per scene under the frame's
service settings; `POST /api/frames/{id}/scenes` and `…/scenes/add` take a
`settings_groups` list per scene, and `GET /api/frames/{id}/scenes` reports
both lists per scene. A grant is always a subset of the declaration; a
version that starts declaring a new group does **not** get it until the
owner says so; an install that names no groups (an agent's, a script's) gets
none. What the device is served is the union of the grants across the
frame's assignments, and *only* that — a declared-but-ungranted group
appears neither in `settings` nor in `groups`. Assignments made before this
existed carry no grant and are served everything they declare until the
owner next saves the frame's scene list, which makes the grant explicit.

**A grant reaches only a frame that is allowed keys at all.** The grant is
per scene; whether the frame may pull the account's keys is its link's
`settings:services`, the frame's "Deliver keys to this frame" switch. A
claim-token enrollment holds it from the start, and so does a device-flow
link that asks to be managed (`frame:managed`: a frame's own **Link to
cloud**, the setup portal), with the logs and metrics scopes too:
`/api/device/start` adds what a claim-token frame is granted
(`settings:services`, `telemetry:logs`, `telemetry:metrics`), and the
approval screen lists them. Before that (2026-11-25) such a link held only
`frame:link` and `frame:managed`, so an install of "Word of the day" on a
reTerminal Sticky linked from its screen said "please provide an OpenAI API
key" with the key in the account, and the frame shipped no logs. A frame
linked before then keeps what it was approved with (no scope is added to an
approved link): the grant is recorded all the same, and `…/scenes/add`
answers `keys_withheld`, the granted groups such a frame cannot get (`[]`
when it can). The workspace asks the owner to deliver keys when a scene that
uses them is added to such a frame, and the scene drawer says so with a
**Deliver keys** button; both turn the switch on, never by themselves.

**Service groups are cloud-owned on a managed frame.** A service absent from
`settings` is **deleted** on the device — not left at its previous value.
That is the whole point: revoking a key in the provider account, or removing
the last scene that used it, must actually take the key off the device.
Settings groups that are no service are untouched by this route and stay under
local control. So are the keys typed on the frame itself (its frame page's
**Service keys**, `docs/scene-settings.md`): kept apart on the device, never
told to the provider, and used over this copy, field by field.

Both the response and a `304` carry `Cache-Control: no-store`: this body is
the account's credentials and no proxy, CDN or on-device HTTP cache may keep
a copy. The `ETag` is a hash of the canonical response body (keys sorted at
every level, so re-saving the same values in a different order does not
invalidate it); a device that sends a matching `If-None-Match` gets `304` with
no body and should keep what it has.

Errors:

| Status | `error` | Meaning |
|---|---|---|
| `401` | `invalid_link_token` | missing, unknown, revoked or expired bearer |
| `401` | `frame_not_enrolled` / `frame_revoked` | the token is valid but no live frame stands behind it |
| `403` | `frame_mismatch` | the bearer belongs to a different frame than the `{id}` in the path |
| `403` | `insufficient_scope` | the link does not hold `settings:services` (or not even `frame:managed`) |
| `409` | `frame_not_active` | the frame is still `pending` (owner has not confirmed it) |
| `429` | `rate_limited` | over the per-IP or per-frame budget |

`403 insufficient_scope` is the boundary that matters. Devices treat the
`ready` scope list as additive truth and never drop a scope from their local
copy, so an owner turning delivery off is enforced *here*, by the provider
refusing the fetch — a device that keeps asking simply keeps getting 403.
On that response a device should delete its local copy of every service, the
same way it treats a group absent from `settings`.

When to fetch: on every session that reaches `ready`, on a
`refresh_service_settings` nudge, and whenever the device's own logic decides
its copy may be stale. The nudge is advisory and expires quickly (reference
provider: 5 minutes), because a frame that was offline when the owner saved a
key re-fetches at `ready` anyway.

A device may keep its last fetched copy across reboots. The ESP32 firmware
(**2026.8.42**+) stores them in NVS next to its bearer token and
applies them before the first render, so a deep-sleeping frame — whose only
render pass runs before its session's `ready` could ask for a fetch — renders
with its keys, and skips the fetch at `ready` while the copy is under the 6 h
interval (the nudge and the 403 still force one; a revocation, a demotion and a
factory reset delete the copy). The device logs `settings:services` with
`origin: "cache"` when it started from that copy.

## Provisioning

### SD card image personalization

Generic, unpersonalized images per board are prebuilt and published (the
provider never builds images per user). Personalization is one INI-style file
on the FAT boot partition, `frameos-cloud.txt`, written by the user after
flashing or patched into the download by the provider without a rebuild:

```ini
# frameos-cloud.txt — read once on first boot, then shredded
cloud_url=https://cloud.frameos.net
claim_token=FRCT_…
name=Kitchen frame
wifi_ssid=…            # optional; omitted by default
wifi_password=…        # optional
wifi_country=FR        # optional ISO 3166-1 alpha-2 regulatory domain; without it
                       # the radio stays in the world domain (no channels 12/13)
device=waveshare.EPD_13in3e   # optional display driver (frame.json device key)
width=1600             # optional, with device
height=1200            # optional, with device
rotate=90              # optional: 0/90/180/270
vcom=-1.48             # optional (IT8951-style panels)
upload_url=https://…   # optional; required by device=http.upload
root_password=…        # optional; sets the root password via chpasswd
time_zone=Europe/Brussels   # optional IANA zone; the builder writes the browser's
authorized_key=ssh-ed25519 AAAA… you@laptop   # optional, repeatable: root's SSH keys
```

Parsing is deliberately forgiving: `KEY=value` lines, `#` comments, blank
lines, CRLF endings, and whitespace around keys/values are all tolerated;
unknown keys are ignored (when recognized keys are also present).
`cloud_url` may be omitted and defaults to `https://cloud.frameos.net`. On
minimal (busybox-only) images the first-boot handler strips double quotes,
backslashes, and control characters from values, so avoid them in `name` and
WiFi credentials. A file whose `KEY=value` lines are *all* unrecognized (a
typo'd manual edit) is kept in place with a loud warning and no enrollment:
`/boot` is mounted root-only (`umask=077`) so nothing leaks, and shredding
would destroy the user's only copy of what they typed instead of letting
them fix the key names and reboot.

The display keys work because release images ship *every* compiled display
driver as a shared library — selecting one is a `frame.json` edit, not a
rebuild. When `device` is present, first boot patches `frame.json`
(`device`, `width`, `height`, `rotate`, `deviceConfig.vcom`,
`deviceConfig.uploadUrl`) and runs `frameos driver-setup
--reboot-if-required` after the shred (driver setup may edit
`/boot/config.txt` and reboot, and a reboot must not replay
personalization). Invalid numbers refuse the whole display patch — the
frame boots with its previous display config and the setup portal remains
the fallback. Images from releases before these keys existed log
"Ignoring unknown key" and enroll normally, so providers may always write
them.

`root_password` mirrors the self-hosted `/boot/frameos-root-password`
semantics: applied with `chpasswd` on first boot, and setting it also
re-enables dropbear password logins (`DROPBEAR_ARGS=""`). Without the key
the image keeps its build-time default — root with no password on the
console (physical access only), while SSH refuses password logins entirely
(`dropbear -s -g`, no authorized keys). The provider's SD-image builder
makes this an explicit choice: enter a root password, or tick a
"passwordless root" checkbox to accept the default. Like the WiFi
credentials, the password is written into the image in the browser and
never reaches the provider.

`authorized_key` (repeatable, one OpenSSH public key each) fills
`/root/.ssh/authorized_keys` on first boot — the cloud counterpart of the
self-hosted `/boot/frameos-authorized_keys` file. The provider's SD-image
builder offers the account's SSH keys (public halves only; the cloud never
stores a private key) with the "default on new frames" ones pre-selected,
and shows how much of the 4096-byte region the configuration uses — an
ed25519 key is ~100 bytes, an RSA-3072 key ~570. Images from releases before
this key existed log "Ignoring unknown key" and boot without the keys.

`name` and `time_zone` are the card's personalization and end up in
`frame.json`, not just in the enrollment request: first boot forwards
`time_zone` into `cloud_enroll_pending.json`, and once the claim token is
redeemed the runtime writes `name` / `timeZone` into `frame.json`, reloads,
and sets the system zone (`/etc/localtime`) so QuickJS `Date` agrees with the
scheduler. The name also becomes the hostname on first boot (slugified:
"Kitchen Frame (2nd floor)" → `kitchen-frame-2nd-floor.local`), so two cloud
cards on one network are not both `frame.local`. Without `time_zone` the
image stays on UTC; the provider's builder fills it from
`Intl.DateTimeFormat().resolvedOptions().timeZone`. Later changes come through
the `timezone` settings key (Pi, and ESP32 from 2026.8.34 — see the ESP32
row under Device profiles).

**Placeholder + in-browser personalization.** Release images ship the file
pre-created as an all-comments placeholder of exactly **4096 bytes**, first
line `# FRAMEOS-CLOUD-CONFIG-V1`, padded with lines of 79 `#` characters
plus a final partial `#` run with no trailing newline (the comments double
as editing instructions; canonical bytes come from
`app.tasks.setup_json_reset.render_cloud_config_placeholder`). A file with
no recognized keys is ignored on boot — the image stays generic and the
file stays editable. Image composition copies the placeholder onto the
freshly built BOOT FAT before any other write, so its clusters are
contiguous and the 4096-byte region can be rewritten in the raw image
without touching FAT metadata. The provider's
"Download SD image" flow personalizes **client-side**: the browser streams
the generic `.img.gz`, decompresses it, locates the magic line within the
boot-partition region, verifies the 4096-byte placeholder, overwrites the
region in place with the real `KEY=value` content (same magic line, padded
back to 4096 bytes — same length, so no FAT metadata changes and no
rebuild), then re-gzips so what lands on disk is a `.img.gz` the flashing
tools read directly. WiFi credentials therefore never leave the browser. If
verification fails the build is refused rather than producing a card that
would silently fail to enroll.

The image bytes must come from the provider's own origin: GitHub's release
download issues a cross-origin redirect carrying no
`access-control-allow-origin`, so a browser cannot fetch release assets
directly. Providers serve a session-gated streaming pass-through
(cloud.frameos.net: `GET /api/frames/sd-image?platform=…`) that pipes the
public release asset through without buffering it. Personalization stays in
the browser, so no user data passes through it.

**The self-hosted sibling: `/boot/frameos-setup.bin`.** Release images also
ship a second, larger placeholder — **8 MiB**, first line
`# FRAMEOS-SETUP-BLOB-V1`, canonical bytes from
`app.tasks.setup_json_reset.render_setup_blob_placeholder` — for
personalization by a self-hosted FrameOS backend, whose payload (the full
`frameos-setup.json` with frame config and scenes, plus the
hostname/WiFi/SSH-keys/root-password boot files) cannot fit 4096 bytes. A
personalized region is `size=<bytes>` on line 2 followed by a gzipped POSIX
tar of the allow-listed `/boot/frameos-*` files, padded with `#` to the
fixed size; the first-boot script unpacks it with busybox `gunzip | tar`,
installs the members, shreds the blob, and runs the normal first-boot
handlers (display/boot config comes from `frameos setup` itself, so no
partition surgery is needed anywhere). The backend patches the region
in place in the raw image (`app.tasks.sd_image_blob_patch`) exactly like
the browser patches the cloud region — same magic-scan, same pristine-region
verification, same fixed-size overwrite — which means SD personalization
for backend-managed frames needs no mtools, debugfs, docker or build host
when the frame runs a precompiled FrameOS with interpreted scenes. While
the second line is a comment the region is inert and the image generic.

**Multi-use claim tokens.** A provider may mint claim tokens with a use
budget (`max_uses` > 1) so one personalized image can be flashed to many
cards: each boot enrolls a distinct frame (every device generates its own
keypair) and each appears individually as pending. The token dies when its
budget is spent or it expires, whichever comes first.

First boot: if the file exists, the device stores the config (Pi/buildroot:
`state/cloud_enroll_pending.json` under the FrameOS working directory, mode
`0600`, containing `{"claim_token": …, "provider_url": …, "name"?: …}`, plus
a NetworkManager keyfile when WiFi was embedded), shreds the file —
zero-overwrite then delete, best effort on FAT — joins WiFi (from the file or
via the existing `FrameOS-XXXX` setup hotspot), and enrolls via flow A. If
enrollment fails
the claim token is kept in the `0600` state file and retried with backoff
until its expiry, then the portal shows a "get a new code" hint. Downloads
with embedded WiFi credentials must be short-lived links and labeled as
containing secrets.

### What the panel shows before a scene arrives

Every board draws the same **FrameOS status screen**
(`frameos/src/frameos/utils/status_screen.nim`): the mark and wordmark, one
status line ("Checking network…", "Connected to FrameOS Cloud. Add a scene
from the workspace to get started."), then label/value rows — name, device
and resolution, network, who manages the frame, the frame URL, remote
control — and the version in the corner. White on black for HDMI/LCD, black
on white for e-ink.

- **Pi, HDMI (`framebuffer`)**: the driver is brought up *before* the network
  check (it is plain `/dev/fb0`, nothing that can wedge the board — the other
  drivers keep their deliberate late init) and the boot steps are drawn as
  they happen: "Starting up…", "Checking network… attempt N, T s", "Network
  connected. Loading scenes…" / "No network. Starting the setup hotspot…".
- **Pi, no scenes**: the `system/index` scene is this screen with the live
  facts. It re-renders the moment the cloud link state changes (enrollment
  completing, a disconnect) instead of at its 5-minute interval — only the
  `system/*` scenes do; a photo scene on e-ink is never refreshed because the
  provider reconnected. Where somebody can tap it (a HyperPixel, or a mouse or
  touch screen plugged in: `input_sources.nim` `pointerAttached`) it has two
  buttons: **Scenes**, the scene list, when the frame holds any, and
  **Settings**, the frame's own page, when the frame offers one
  (`frameos/status_buttons.nim`). The setup hotspot's screen
  (`system/wifiHotspot`) has **Set up Wi-Fi here** under the same rule: the
  frame's page, whose join lets the hotspot go and raises it again when it
  fails.
- **ESP32 with the Nim runtime, no scenes**: the built-in fallback scene
  (`frameos/src/embedded/embedded_scene.nim`) is the same screen;
  `fos_client.c` pushes name/panel/IP/cloud state/version into the runtime
  (`frameos_nim_set_status_info`) before a pass that has no scene to draw.
  The screen is static on purpose (no render counter), so the packed-image
  hash skips the e-ink refresh when nothing changed. A touch board's has the
  **Settings** button (a tap with no scene to take it: `EventHost.tapNoScene`).
- **ESP32 without Wi-Fi**: while the setup hotspot is up, the render task
  draws the portal screen once (`fos_client.c` `show_portal_screen`): the
  status screen's header over the QR code a phone joins the hotspot by (the
  first of the Pi's hotspot scene's two, `system/wifiHotspot`), with the
  network, its password and the setup page's address as words. One code: the
  portal answers every DNS query, so a phone that joins is sent to the setup
  page, and the address is there for one that is not. The code beside the
  words on a wide panel, over them on a tall one; black on white on e-paper,
  white on black on an LCD; on a round panel all of it inside a rectangle
  in the circle. It is the status screen's app
  (`frameos/src/system/apps/statusScreen/app.tsx`, a system app:
  docs/system-apps.md), the hotspot's facts in `app.frame.status`, in the
  runtime's font.
  It is not a render: no snapshot (the passphrase stays off `/image`), no
  OTA mark.
- **ESP32 thin client (C3, no Nim)**, and a board whose runtime did not
  draw the screen above (a panel too large for its PSRAM, a failed render):
  `fos_status_screen.c` draws the same facts as lines of 5x7 text under the
  same header, with no code. The mark is a 24×28 1-bit bitmap generated by
  `frameos/tools/gen_logo_bitmap.nim` into `fos_logo_bitmap.h`.

### The frame's HTTP access key

The cloud never sends a Pi its `frameAccessKey` (the key the frame's own web
pages, `/c` and the scene API take in `private` and `protected` mode): it
drives the frame over the hub link and needs none, and a generic release image
is everyone's, so it carries none. The frame mints its own at the runtime's
first start and writes it into frame.json (`frameos/src/frameos/frame_access_key.nim`),
the way it mints its admin session salt and its cloud identity key pair; the
install script (`scripts/frameos-setup.sh`) mints one too. That is the key the
`data/qr` "Frame Control URL" code and the status screen's link carry, and the
one a self-hosted backend takes over when it adopts the card. Through
release 2026.11.16 such a frame ran `private` with an empty key, which opens nothing:
its control QR said `…/c?k=` and every scan was a 401. A QR code also names
the frame's address in place of a host only mDNS resolves (`frame.local`) or
only the frame reaches (`localhost`): `linkHost` in `frameos/utils/url.nim`.

The owner reads the key, and makes a new one, on the frame's own screen: Local
API in its settings ([local-api.md](local-api.md)). The cloud's **Local API**
section in a frame's settings says so and gives an example with a placeholder;
it holds no key and asks the frame for none.

### Install script (existing OS)

For a device that already runs a supported Linux (Raspberry Pi OS on any Pi,
Debian, Ubuntu — the standalone installer's target matrix), the provider
serves the standalone setup script at `{provider}/install.sh` (the same
`scripts/frameos-setup.sh` published as `frameos.net/setup.sh`) and the "Add
frame" panel shows a one-liner:

```sh
curl -fsSL {provider}/install.sh | \
  sudo FRAMEOS_CLOUD_URL={provider} FRAMEOS_CLAIM_TOKEN=FRCT_… sh
```

The script installs the prebuilt release binaries and services as usual,
then writes the same `state/cloud_enroll_pending.json` handoff (mode `0600`,
dir `0700`) the SD-image flow uses, so the frame enrolls via flow A on first
start (a single-use token's enrollment is active right away; every
enrollment of a multi-use image token stays pending behind a confirmation). Setting a claim token forces the backend
connection off and refuses an explicit `FRAMEOS_BACKEND_ENABLED=true` — one
control plane at a time. Display questions stay interactive (the script
keeps its prompts); every prompt can be pre-answered with the script's
`FRAMEOS_*` environment variables for unattended installs.

### ESP32 browser flashing

The provider's flasher page uses WebSerial + esptool-js to write a prebuilt
firmware image, then provisions `cloud_url` + `claim_token` (+ optional
WiFi) into the device's NVS config partition. Either USB port a board
offers works: the console answers on the chip's built-in USB-Serial/JTAG
device ("USB JTAG/serial debug unit") and on UART0 behind an on-board
USB-UART bridge ("USB Single Serial" — Seeed's reTerminal E10xx wire USB-C
to a CH340 on UART0 and nothing to the chip's own USB pins; the PhotoPainter
13.3" shows both ports over one cable). `sdkconfig.defaults` makes UART0
the primary console and USB-Serial/JTAG the secondary; `fos_console.c`
reads commands from both. The flasher used to refuse bridge vendor ids,
which locked the reTerminal boards out entirely. Same enrollment flow A over
the device's own network connection afterwards. The firmware binaries come from
the release archive; the flasher never receives per-user builds. Since
2026-11-24 every browser flasher checks the image against its release
signature before writing it (`/api/frames/firmware?platform=…&signature=1`),
and the route answers without a session: `flash.frameos.net`
(`cloud/docs/flasher.md`) flashes from it for people with no account.

**"Generic" means credential- and panel-generic.** A published image carries
no user, account or WiFi data, and it compiles in every supported Waveshare
panel driver: the active panel is selected at runtime from the device's
config (`set panel <key>` over the serial console — the same allowlisted
channel the flasher already drives — or the setup portal dropdown, which
lists every compiled panel). The image is still built for one flash-size
profile, so the release archive publishes one artifact per (board, flash
profile) combination; the flasher page selects the flash profile and then
provisions the panel key over serial instead of picking a per-panel binary.
The generic image boots with `EPD_7in5_V2` as the default panel for backward
compatibility. Artifact file names are an implementation detail of the
release archive — read them from the release metadata rather than
constructing them. Each ESP32 platform publishes **two** images, and they are
not interchangeable: `…-esp32-s3-generic.bin` is the merged flash image
(bootloader, partition table, blank otadata, app) that a USB flasher writes at
`0x0`, while `…-esp32-s3-generic-app.bin` is the bare app image — the only
thing an OTA slot accepts, since `esp_ota_end` validates an `esp_app_desc` at
offset `0x20` and the merged image has the bootloader there. The device-authed
OTA manifest/download routes serve the `-app.bin`; the browser flasher serves
the merged one. (Transitional: the generic binary is published as
`…-esp32-s3-generic.bin`, with an identical copy under the legacy
`…-esp32-s3-epd7in5v2.bin` name for one release cycle.) A second generic
image, `…-esp32-c3-generic.bin`, targets PSRAM-less ESP32-C3 boards
(TRMNL OG/BWRY, XTEINK X4): same panel set and provisioning surface, but
thin-client only — no on-device renderer. Backend-managed C3 frames pull
rendered bitmaps over `/api/frames/{id}/embedded/render`: the backend runs
the frame's scenes inside the same emscripten wasm runtime the live preview
uses (QuickJS sandboxed in wasm, no outbound network, bounded Node
subprocess — `backend/app/utils/embedded_render.py`), falling back to a
diagnostic card when scenes or the toolchain are missing. Cloud-managed C3
frames pull from the cloud the same way, `GET {provider}/api/frames/{uuid}/
embedded/render` with the device's access token: see "Hardware the cloud
renders for" below (firmware 2026.11.7 on; older C3 firmware has no cloud
pull and shows its provisioning/status screen).

Concretely, the firmware exposes these as allowlisted keys on the
existing USB serial console (`set cloud_url …`, `set claim_token …`,
`wifi <ssid> [pass]`), the same machine-readable channel the browser-based
frame admin already drives — so the flasher provisions over serial after
flashing instead of patching the NVS partition image. The claim token is
write-only: no console, status, or HTTP surface ever echoes it (or the
device key / access token) back. Enrollment state is surfaced as
`cloud: none|pending|enrolled|error` in `status` and in the `/status` JSON.
The ESP32 `hardware` object sends the chip as `platform` (`"esp32-s3"` or
`"esp32-c3"`; older firmware sent the plain `"esp32"`, and consumers
prefix-match) with the panel driver name as both `device` and `panel`, plus
`width`/`height` and (2026.10.21+) `pixelFormat`, the panel's packed format
(`fos_pixel_format_t`: 1 black and white, 4 and 8 greys, …), from which the
render check knows the canvas the frame draws in (luma or 4-bit on a grey
panel, RGB565 on any other). 2026.8+ firmware adds the board facts the USB console's
status JSON already reported, so the cloud deploy drawer can show them
without a cable: `mac`, `chipRevision` (major×100+minor), `chipCores`,
`memory` (`internalHeapBytes`, `psramBytes` — totals; free values travel as
metrics), `storage` (partition-map byte counts: `flashBytes`, `nvsBytes`,
`otadataBytes`, `phyBytes`, `factorySlotBytes`, `otaSlots`, `otaSlotBytes`,
`otaBytes`, `stateBytes`), `ota` (`supported`, `slotBytes`) and `sd`
(`enabled`, `mounted`, `capacityBytes`). 2026.10.7+ firmware (and the Linux
runtime from the same release) adds `gpioButtons` (`[{pin, label}]`, the
button map the device runs with — the preset's from `set hardware`, or what
the last `set_settings` push left) and, on the ESP32, `hardwarePreset` (the
`set hardware` bundle name, absent on a custom build). The reference SPA
shows the reported map read-only, with an edit path that seeds a
`gpio_buttons` push, where it has never pushed one; the cloud seeds no
button map of its own, unlike the backend's preset table. A permanent
enrollment rejection (HTTP 400) erases the claim token on-device and shows
`error` until a fresh token is provisioned. `set cloud_url` refuses a
provider URL that would carry the claim token in the clear (see "The
management WebSocket").

The ESP32 firmware implements the **ESP32 profile** of the verb table, not
the full one — see "Device profiles" above for exactly which verbs it
implements and which it answers `unsupported_verb`.

**Secrets at rest on ESP32.** Unlike the Pi flows, which keep their link
state in `0600` files on a filesystem with real ownership, an ESP32 has no
users and no file permissions. The device key seed (NVS blob `cloud_sk`), the
bearer access token (`cloud_token`), the claim token before it is spent, and
the WiFi PSK all live in the NVS partition in **plaintext** unless the board
is provisioned with **ESP-IDF flash encryption**. The firmware's own
discipline is real but bounded: those values are never printed, never echoed
by the console, `status`, or the HTTP API, and are erased on demotion or
`factory-reset` — but anyone with physical access and a flash reader can dump
an unencrypted NVS partition and walk away with the device's identity and the
owner's WiFi password. Treat physical possession of an unencrypted ESP32
frame as possession of its cloud link, and enable flash encryption (plus
secure boot, if the deployment warrants it) for anything installed where that
matters. Revoking the frame in the owner's account is what invalidates a
stolen token; the provider rejects the next connection and the device demotes
itself.

### A Pico from the Add frame panel

A Raspberry Pi Pico W or Pico 2 W (the Pimoroni Inky Frames) joins the same
way, by flow A, with two differences (`embedded/pico/README.md` "FrameOS
Cloud"; firmware **2026.12.11**).

There is nothing for a browser to write: a Pico's firmware is a `.uf2` file
copied onto the drive the board shows while BOOTSEL is held. The panel
downloads the release's file for the board picked (`GET
/api/frames/firmware?platform=pico-w|pico-2w`, which lists and streams a
release's `.uf2` beside the ESP32 images), checks it against the release
signature like every image a browser flasher handles, and saves it. Then,
over WebSerial and the same framed `usb_api` console an ESP32 answers on, it
tells the board: no backend (`set backend ""`: a board that has one is drawn
for by it, and spends no claim code), the hardware preset, `cloud_url`,
`claim_token`, and the Wi-Fi (`cloud-frontend/src/components/PicoCloudSetup.tsx`).
A firmware from before the link says so (`unknown key`), and the panel says
to copy the new file first. A frame's *Link this board again* is the same
steps with a claim token bound to the frame (A2), and leaves the preset as
it is.

The board is a thin client on every plan (`localRenderSupported: false`,
`renderMode: "remote"` in what it reports), so enrollment is where the plan
is asked: an account with no frame left that the cloud draws for gets `403
cloud_rendered_frame_quota_exceeded`, the board keeps the code and asks
again, and its panel says the plan has no room. It keeps no socket open: it
checks in ("Hardware the cloud renders for", "A Pico checks in"). The Pico
profile is the smallest of the three ("Device profiles").

**Secrets at rest on a Pico.** As on an ESP32 without flash encryption: the
key seed, the access token, the claim token before it is spent and the Wi-Fi
password are in the flash in plain text, never printed or echoed, erased by
a demotion (but for the key) or a factory reset. An RP2040 has no flash
encryption to turn on.

## Virtual frames

A **virtual frame** is a frame with no hardware. The provider renders its
scenes itself and shows the picture at a private link: a browser on a spare
screen, an old tablet, a TV, a dashboard. It is the cloud's counterpart of the
self-hosted backend's virtual frame (`backend/app/api/virtual_frame.py`), and
on cloud.frameos.net it is part of the paid plans (`cloud_rendered_frames`,
none on the free plan; `cloud/docs/accounting-todo.md` §0.2).

**The provider is the device.** Nothing dials in. The reference provider runs
one device object per virtual frame inside its frame hub
(`cloud/apps/frame-hub/src/virtual-device.ts`), and that object speaks the
frame side of this document: it is handed the command frames a socket would
carry and answers with the same acks and the same `scene_ack`, `state`,
`log_batch`, `render` and `asset_chunk` messages. So the command queue, the
scene assignments, previews, the schedule, deploy progress, the activity
trail and every route below work on a virtual frame without knowing it is
one. What hardware keeps on its own disk (the pushed scene bundle, the scene
showing, every scene's state) is a row; a render is a fresh runtime each
time, and that row is its memory between two of them.

What makes a frame virtual is that row, written only when its owner creates
one. A device's `hardware` report is self-asserted, so `platform: "virtual"`
in a hello never makes hardware virtual. The frame's link exists (the owner's
log and service-key switches act on it as on any frame) but holds no
credential anybody has: its token and private key are made at creation and
kept nowhere.

**Its profile.** `hardware` is `{"platform": "virtual", "device": "virtual",
"width", "height"}`; `frameos_version` is the version of the runtime the
provider renders with.

| Verb | A virtual frame |
|---|---|
| `set_scenes`, `set_current_scene`, `scene_event`, `get_state`, `render` | as hardware. `setSceneState` is kept in the row, so it holds for every later render; any other event reaches the scene at the render that follows it, said by the `cloud` origin |
| `set_settings`, `set_schedule`, `refresh_service_settings` | acked, then a render. The settings, the schedule and the service keys are the provider's own rows, read at every render and every schedule minute; the verb is the nudge. The schedule fires in the frame's `timezone` |
| `image_get` | the last render, PNG (`no_image` before the first) |
| `asset_get` | the scene snapshots only (`.frameos/scene_images/…`, as hardware names them); `not_found` otherwise |
| `assets_list`, `get_logs` | acked, with an empty listing / batch: there is no assets directory, and log lines go out as each render writes them |
| `restart_runtime`, `reboot` | acked; the device ends its session, starts a new one and renders, which is what a deploy's bar and the telemetry switch wait for |
| `get_metrics`, `set_display_power`, `notify_update_available`, `scenes_get`, the asset write verbs, `lan_access_*` | `unsupported_verb` |

**When it renders.** On every verb that changes what it shows, and, while
somebody is looking, on its interval: its scene's own refresh interval (300 s
when the scene names none; a frame has no interval of its own), never under
the plan's floor (300 s on cloud.frameos.net). "Looking" is a read of the view link or an open
workspace page within the last three minutes. A picture nobody looks at is
not drawn again, and the first look after a quiet spell gets the picture that
is there and a new one seconds later. A render that fails keeps the previous
picture, says why in the frame's log (`render:error`) and is tried again an
interval later.

**Where its scenes run.** On the provider, not in anyone's home: private,
loopback and link-local addresses are refused at the socket (the guard of
every server-side render), so there is no local network access to switch on.
Service keys follow the frame's `settings:services` grant and the per-scene
grants like on hardware, with the difference the UI states at creation: the
provider uses them itself.

**The view link.** `{provider}/v/{token}`, where the token (`vf_…`) is the
credential, as on a photo album's share link:

```http
GET {provider}/v/{token}          # a black page showing the picture, for a kiosk browser
GET {provider}/v/{token}/image    # the picture: image/png, ETag, 304 on If-None-Match; 404 no_image before the first render
GET {provider}/v/{token}/status   # {"version", "rendered_at", "interval_seconds", "width", "height"}; `version` changes when the picture does
```

Whoever holds the link sees the picture and nothing else. All three are
`no-store` / `private`, carry `Referrer-Policy: no-referrer`, and answer one
404 for a wrong link, a replaced one and a deleted or revoked frame. The page
asks `/status` every 20 s and loads a changed picture behind the one
showing. It cannot be framed by another site (the provider's
`frame-ancestors`); embed the picture's address instead.

```http
POST {provider}/api/frames/virtual             # {"name"?, "width"?, "height"?, "timezone"?} → 201 {"frame", "virtual": {"view_url", "image_url", …}}; 403 cloud_rendered_frame_quota_exceeded {"max_cloud_rendered_frames"}
GET  {provider}/api/frames/{id}/virtual        # {"virtual": {"view_url", "image_url", "width", "height", "rendered_at", "render_ms", "render_error", "interval_seconds", "min_interval_seconds", "viewed_at"}}; 404 not_virtual
POST {provider}/api/frames/{id}/virtual        # {"width"?, "height"?} → drawn again at the new size; {"reset_link": true} → a new link, the old one dead with that request
```

Width and height are whole pixels, 16 to 4096 each and at most 8 MP
together (`invalid_size`, `size_too_large`). A virtual frame is created
active (its owner is the one creating it) and is deleted like any other
(`DELETE {provider}/api/frames/{id}`). It counts against the plan's
cloud-rendered frames and not against its frames: those are for hardware
the account owns.

Not there yet: assets (a scene that reads the frame's own files finds none)
and a palette to quantize the picture to. The same entitlement covers the
hardware the cloud renders for (below), a Pico among it.

A self-hosted backend's virtual frame can also show on a Samsung EMDX color
e-paper display on the owner's network (the frame's `device`
`samsung.em32dx` / `samsung.em13dx`; `backend/app/api/virtual_display.py`,
the worker's `app/tasks/virtual_display.py`): each picture is handed to the
display over MDC and tried every minute while it sleeps, for as long as the
frame's wait. The cloud has no such display, by nature: it cannot reach the
owner's network.

## Hardware the cloud renders for

`docs/server-rendering.md` is the spec, shared with the self-hosted backend.
On the cloud it covers an ESP32-C3 or a classic ESP32 (no runtime of its own:
a report with `localRenderSupported: false`), a Raspberry Pi Pico W or
Pico 2 W (the same report, platform `pico-w` / `pico-2w`; firmware
2026.12.11 on, "A Pico checks in" below) and any ESP32 whose owner set
`render_mode` to `"remote"` in Settings → Power ("Render scenes"), firmware
2026.11.7 on. The Add frame flasher offers a classic ESP32 as a bare panel on
its VSPI pins, and only the panels whose picture fits beside its Wi-Fi (96,000
bytes, the 7.5" B's: `EMBEDDED_CLASSIC_ESP32_MAX_PICTURE_BYTES`, each panel's
`pictureBytes` in `cloud-frontend/src/lib/generated-devices.ts`). A board
without PSRAM (a C3, a classic ESP32) enrolls with one HTTPS `POST`, keeps
the token, pulls its pictures and checks in on the management WebSocket
between them, one TLS session at a time ("A board without PSRAM checks in"
below). The device keeps Wi-Fi, its panel and its deep sleep;
the cloud runs the scene and hands over the panel's bytes. What its keys,
touch, own schedule and own HTTP API would have told its scene comes with the
pull as a `POST` body, and the cloud runs it in the same render
(`docs/server-rendering.md` "Keys, touch and the schedule").

```http
GET {provider}/api/frames/{uuid}/embedded/render?scene=…&width=…&height=…&format=…&rotate=…
Authorization: Bearer <the device's access token>
If-None-Match: "<etag of the picture the panel shows>"
POST, the same, with {nowMs, edges?, events?} (at most 16 KiB) when the device has input
  -> 200 FOSB, ETag, Cache-Control: no-store
  -> 304 when the panel already shows it
  -> 400 invalid_panel                       (width/height/format missing or not a panel)
  -> 400 invalid_input, 413 input_too_large  (a POST body that is not that shape, or too big)
  -> 403 not_server_rendered                 (the plane has the frame rendering itself)
  -> 403 cloud_rendered_frame_quota_exceeded {max_cloud_rendered_frames}  (account over its plan)
  -> 409 no_scenes, 429 render_rate_limited, 502 render_failed {message},
     503 renderer_unavailable / renderer_busy (Retry-After)
```

- **The plan.** Such a frame counts against `cloud_rendered_frames`, like a
  virtual frame (`frameIsCloudRendered` in `src/lib/cloud-rendered.ts`; the
  count's SQL reads `frames.settings->>'render_mode'`), and against the
  account's frames, since it is hardware the account owns. `POST
  …/settings {render_mode: "remote"}` is refused past the plan's number with
  `403 cloud_rendered_frame_quota_exceeded {max_cloud_rendered_frames}`,
  counted behind the same per-account lock virtual frames are created under.
  What the cloud draws for it is paced by the scene, held to the floor in the
  render route's `X-FrameOS-Next-Render`. Only
  the plane's setting makes a frame one of these: a board set to remote over
  its own console is refused at the pull and renders that pass itself. An
  account over its plan (a downgrade) keeps its frames and gets `403` at the
  pull: the frame keeps the picture it shows. Only a change of plan takes an
  account there, never a frame: wherever a frame becomes one the cloud draws
  for, the plan is asked first, and that includes what a device says of
  itself after it enrolled (a hello, a `state` or a re-enrollment whose
  `hardware` names a board with no renderer). One module decides it,
  `reportedHardwareToKeep` in `src/lib/usage.ts`, behind the same lock: with
  no place left the report is not kept, the frame stays the hardware the
  plane had it as, and its own pull is the one refused
  (`not_server_rendered`). A new writer of `frames.hardware` from a device
  goes through it.
- **What a pull costs.** The pull reuses the last picture while the scene,
  the revision and the panel are the same and the plan's floor has not
  passed since it was drawn; takes the picture the hub drew before the wake
  (below); and only then renders, at most 30 renders per frame per 15
  minutes. A pull with input always renders, from its own bucket (180 per
  frame per 15 minutes, `frames:server-render-input`), so pressing keys
  never spends the timed renders; the device keeps its input through a
  `429` and sends it with the next pull. A render runs under the account's render queue (one in flight)
  with the account's granted service keys, like a virtual frame's.
- **`frame_server_renders`** (migration 0078) is one row per such frame: the
  active scene, each scene's state, the state verbs sent (`pending_states`,
  folded in at the next render, public fields only), the scene events
  waiting (`pending_events`, at most 32), a `revision` every one of those
  moves, the last picture handed out and the kept pre-render.
- **Verbs.** `enqueueFrameCommand` writes them into that row before they are
  queued (`src/lib/server-render-state.ts`): a `set_current_scene` (or a
  `set_scenes` naming a scene) sets the active scene and holds its state; a
  `scene_event` is held and the device is sent `render` instead
  (`setSceneState` is held as state for the scene drawn last); a
  `set_scenes` moves the revision. Which scene a pull draws follows the
  spec: a scene switch still pending or sent on the queue wins, then the
  device's `scene`, then the row's.
- **Drawn before the wake.** When such a frame sends `sleep`, the hub sets a
  timer for `lead` before `next_render_at` (else the wake), with `lead` from
  the frame's last render (`prerenderLeadMs`), and draws the picture as of
  that time (the renderer's `nowMs`). The pull within 120 s of it, for the
  same scene, panel and revision, takes it and commits its state. A hub
  restart forgets the timers; the pull renders then.
- **Logs.** A render puts `render:server` (or `render:error`) and the
  scene's error lines on the frame's log, `source: "cloud"`, where the frame
  has `telemetry:logs`. A picture drawn before a wake puts its error lines
  there as it is kept, and the pull that takes it adds nothing.
- **A board without PSRAM checks in.** An ESP32-C3, a classic ESP32 (and any
  ESP32 without PSRAM) does its TLS on its internal RAM, which holds one session at a time,
  so it keeps no management socket open beside its pulls
  (`embedded/esp32/main/fos_checkin.h`). After each pass, its pull done, the
  render task opens the socket; the hub says `ready` with what it queued and
  delivers it; once that is through and 1.5 s pass quietly (or 30 s at most),
  the board sends `sleep` with `reason: "checkin"` and `wake_in_seconds` the
  wait to its next pull, and closes. A pass closes a check-in still open
  before its pull, once what is queued is through (5 s at most: a verb that
  asks for a render, a switch, starts that pass with more behind it). At
  most one a minute while it stays awake (a key or a tap is a
  pass too) and none while it is pressed; a pass that ends in a deep sleep
  checks in every time, and its own `sleep` goes on that socket. An update's
  fetches take the same turn (`fos_cloud_link_turn_take` in `fos_ota.c`), so
  a `notify_update_available` heard in a check-in runs once its socket is
  down. Logs reach the cloud only during a check-in (a runtime's log ring is
  replayed at its `ready`); the C3's thin-client stub keeps no ring, so its
  lines, `cloud:checkin` included, are on its console alone. Firmware before this dialed the socket only
  with 128 KB of free PSRAM, so such a board enrolled and pulled and never
  heard a command, a settings push or an update notice. The internal-RAM
  floors it dials on (48 KB free, 20 KB in one block) are a starting point:
  measure them on a board (`docs/esp32-memory.md`).
- **A Pico checks in.** The same turn, by the same clock (the Pico's build
  compiles `fos_checkin.c` itself): one TLS session at a time on a heap with
  room for one, so the pull, then the socket. It dials after a pass (every
  time before it cuts its power on battery, where its `sleep` says when the
  RTC wakes it; else at most once a minute), once a minute while it waits
  awake, and at once after a picture a verb asked for, so that picture's
  `render:done` is on the log before the next minute and a push's progress
  ends when the panel has drawn. In the session it answers the challenge,
  takes what was queued (each verb acked; a `render`, a scene switch or a
  settings push asks for the next picture, taken once the socket is down),
  sends its log ring as `log_batch` and one `metrics` sample where the
  scopes are granted, says `sleep` with `reason: "checkin"` (`battery` or
  `always` before a power cut) and closes. Its buttons ride the pull as the
  backend's Pico sends them (`{nowMs, edges: [{label, action, atMs}]}`); what a key
  means is the preset's button map, which the cloud reads off the board's
  `hardwarePreset` unless the owner saved an `event_map` of their own
  (`presetEventMap` in `server-render.ts`). Its pull says `rotate` and the
  panel's own `width` and `height`, as an ESP32's. It keeps the picture's
  ETag in RAM: a cold boot's first pull is a whole picture, and the hash it
  keeps in flash still spares the panel the refresh of one it shows.

## Provider-side HTTP API (account-authenticated)

These are the endpoints the management UI uses; they are provider-internal
but documented so the shared frontend's cloud adapter is reimplementable:

```http
POST {provider}/api/frames/claim-tokens        # mint a claim token ("Add frame"); {"frame_id": …} binds it to an existing frame (re-enrollment); {"scene_source_frame_id": …} starts every frame it enrolls with that frame's scenes; {"scene_ids": […]} with those store scenes; {"timezone": "Europe/Brussels"} seeds the enrolled frame's time zone (and queues the set_settings push)
GET  {provider}/api/frames                     # list the account's frames
GET  {provider}/api/frames/{id}                # one frame, state + sync status
GET  {provider}/api/frames/{id}/metrics        # retained metrics + `reboots` markers (telemetry:metrics)
GET  {provider}/api/frames/{id}/metrics/recent # the same, from ?since=
POST {provider}/api/frames/{id}/confirm        # pending → active
POST {provider}/api/frames/{id}/revoke         # revoke link; device demotes itself on next 401; 403 reauth_required unless the session proved its credentials within 15 min (cloud/docs/auth.md)
GET  {provider}/api/frames/{id}/logs           # retained logs (telemetry:logs)
GET  {provider}/api/frames/{id}/activity       # the frame's audit trail, newest first; ?limit= (≤200), ?before=&before_id= cursor from next_cursor
GET  {provider}/api/frames/{id}/scenes         # assigned scenes
POST {provider}/api/frames/{id}/scenes         # assign scene versions → enqueues set_scenes
POST {provider}/api/frames/{id}/scenes/add     # add (or re-pin) ONE scene, keeping the rest
POST {provider}/api/frames/{id}/scenes/update  # {"scene_id"} → that scene's newest version (see "Scene updates")
POST {provider}/api/frames/{id}/panel/scenes   # DEVICE-authed: {"action": install|preview|update|remove|discard, "scene_id", "show"?} asked by the Scene store scene on the frame (docs/scene-store.md): public store scenes only, nothing granted, refused while frame_settings_on_screen is off; the push that follows is the answer
POST {provider}/api/frames/{id}/panel/code     # DEVICE-authed: {"action": "ask", "prompt", "scene"?} → {"ok", "scene", "summary"} (the scene AI on a typed request, nothing saved) | {"action": "save", "scene", "show"?} → the scene as a new version of the account's own private scene, else a new private scene (a copy in a public scene's place), pushed; never widens a grant (needs_owner); asked by the Code editor scene (docs/code-editor.md)
GET  {provider}/api/store/device/scenes?q=&category=&page=&limit=&prefer=&exclude=&version=&categories=1   # public: the store as a frame lists it, {id, name, category, version, by, about, image, thumb, icon?} a scene
GET  {provider}/api/store/device/scenes/{id}   # public: one of those, with a longer description and its newest version (?version=<the frame's FrameOS>: the newest that runs there)
GET  {provider}/api/frames/{id}/device-scenes  # what the frame ran before it joined (names only), or null
POST {provider}/api/frames/{id}/device-scenes  # {"action": "import" | "dismiss"} (see "Importing a frame's own scenes")
POST {provider}/api/frames/{id}/settings       # declarative settings → persists them, enqueues set_settings
POST {provider}/api/frames/{id}/schedule       # {"schedule": {…}, "utcOffsetMinutes"?: N} → persists the schedule, enqueues set_schedule (disabled events stripped from the push)
POST {provider}/api/frames/{id}/command        # {"type": "render" | "reboot" | "restart_runtime" | "set_current_scene" | "scene_event", …}; scene_event takes {"name", "payload"?} and is held to the event route's rules
POST {provider}/api/frames/{id}/event/{name}   # the backend's event dialect onto the queue: render, metrics, setCurrentScene, uploadScenes, turnOn/turnOff, and — as `scene_event` — button, setSceneState and a custom event a scene on the frame declares with the `cloud` origin. 404 unsupported_event; 409 frame_update_required {"min_frameos_version"} when only the firmware is in the way (setSceneState alone has a stand-in for older Linux frames: set_current_scene aimed at the scene showing)
GET  {provider}/api/frames/{id}/commands       # what is still QUEUED for this frame (see "Queue observability")
DELETE {provider}/api/frames/{id}/commands/{command_id}  # cancel one, while it is still undelivered
GET  {provider}/api/frames/{id}/service-settings          # DEVICE-authed, not session: see "Service settings"
POST {provider}/api/frames/{id}/service-settings/enabled  # {"enabled": bool} → grants/revokes settings:services, nudges on enable
POST {provider}/api/frames/{id}/voice/{session}?seq=N&done=0|1  # DEVICE-authed: raw 16 kHz PCM chunks of what was said while the voice key was held; the done chunk answers with the transcript, the AI chat's reply and the tools it ran (docs/voice-chat.md)
POST {provider}/api/frames/{id}/telemetry/enabled         # {"enabled": bool} → grants/revokes telemetry:logs + telemetry:metrics, restart_runtime on change
POST {provider}/api/frames/{id}/voice/permissions         # any of {"change_settings", "use_scenes", "create_scenes", "use_albums": bool} → what the voice chat may do on this frame (docs/voice-chat.md "What the voice chat may do"); plane-side, nothing queued; read back as voice_permissions on GET /api/frames/{id}
WS   {provider}/api/frames/{id}/updates        # browser socket: update_frame / new_log / new_metrics / frame_activity events
WS   {provider}/api/frames/updates             # browser socket, all the account's frames (fleet view)
```

The settings push persists what it validated (`name` into the frame row, the
rest into the frame's `settings`, merged onto what was pushed before) and
`GET /api/frames/{id}` returns them as top-level fields in the device's own
spelling, so the Settings panel renders current state rather than blanks
after a reload — and an edit made while the device is offline survives until
the device reconnects.

**The panel shows only these keys.** A cloud-managed frame's Settings panel
renders an editable field for the allowlisted settings and nothing else — no
network, mountpoints, driver wiring or log configuration, even though the same
shared component draws all of them for a self-hosted frame (the display driver,
palette and GPIO buttons are allowlisted on Linux, gated on firmware).
That is not tidiness: `set_settings` refuses the *whole* push on a key the
device does not know, so an editable field for something outside the allowlist
cannot be made to work by trying harder — it either silently drops what was
typed or takes the rest of the push down with it. A provider adding a key must
therefore ship it to the devices first (or gate it on a reported version), and
only then let the surface offer it.

The extended batch is what that gate looks like in practice. The reference
SPA and the settings route both read the frame's reported `frameos_version`
(`frameSupportsExtendedSettings` in auth-web, its mirror
`cloudFrameSupportsExtendedSettings` in the shared SPA, pinned to agree by
test): a version at or past 2026.8.30 unlocks the fields; an older one renders
them *disabled with the reason* — never hidden — and the route answers
`400 settings_need_newer_firmware` (with `min_frameos_version`) if a client
sends them anyway; a non-empty but unparseable version (`unknown`, a dev
build) is trusted; a frame that has never reported one is not. The next batch
of keys should copy this shape: add to the device allowlist and validators
first, bump the floor, then let the surface offer them.

The frame summary those routes (and the hub's `update_frame` event) return
also carries the service-settings picture, so the workspace can explain a
scene that wants a key it does not have:

- `service_setting_groups` — the group NAMES the owner has granted this
  frame's assigned scenes, as a union (`[]` when nothing is granted): what
  the device pull ships. Never a field or a value. What each scene
  *declares* vs *was granted* is per assignment on `GET /api/frames/{id}/scenes`
  (`declared_settings_groups`, `granted_settings_groups`).
- `service_settings_enabled` — whether the frame's link still holds
  `settings:services`. Omitted, never `false`, when the caller could not
  answer (a hub broadcast without the link row); the SPA merges summaries
  over the frame it holds, so an absent field keeps its last known value.

**Scene updates.** An assignment names a store scene and, optionally, a
pinned version. One without a pin starts at the newest published version and
then *stays at the version the frame was sent*: every push carries the whole
scene set, and each unpinned scene goes out again at the version the frame
holds (`frames.assigned_scene_state`) unless that push moves it explicitly —
the update below, a re-install (`POST …/scenes/add`), or an entry of
`POST …/scenes` with `"latest": true` (the workspace's Save sets it on the
scene it just edited, with the version it saved as `"saved_version"`: that
one goes out or the push is refused, never an older one the frame could run
in its place). A held version that was yanked falls through to the
newest one. A yanked version is still read by number
(`/api/store/scenes/{id}/scenes.json?version=N`, `…/download?version=N`) by
its owner, a moderator's browser session and an account one of whose frames
holds it (the pin or `assigned_scene_state`), never cached, and by nobody
else. `GET /api/frames/{id}/scenes` says where each scene is:
`scene_version` (the pin, or null), `assigned_version` (the version the frame
was last sent, from the per-scene deploy ledger; null only on an unpinned
scene of a frame that predates the ledger), `latest_version`, and
`update_available` — the store has a version newer than the frame's that the
frame runs (its minimum FrameOS, below; `latest_version` is then that one) AND
the account can still install the scene (not pulled, not taken private by its
publisher). The
workspace shows the *assigned* version's content, lays an "Update" flag over
the scene's image and offers "Update to latest" in the scene menu; both ask
first, and the dialog stays up (its button spinning, the flag reading
"Updating…") until the call below has answered and the scenes are re-listed.
Both call

```http
POST {provider}/api/frames/{id}/scenes/update
{"scene_id": "<store scene uuid>", "active_scene_id"?: "<runtime scene id>"}
```

— or `"scene_ids": ["<uuid>", …]` for the dialog's second button, "Update all
scenes (N)", offered when more than one scene has an update: every named
scene moves in ONE push, and the answer's `scenes` says per scene what
happened (`scene_id`, `previous_version`, `scene_version`, `updated`). The
call moves the named scenes to the newest published version and enqueues the
`set_scenes` push: a pinned assignment is re-pinned there (it stays a pin),
an unpinned one is the only scene the push resolves to the newest version.
Every other assignment stays at the version the frame holds (its own pending
update is not taken), and the order and every service-settings grant are kept — a version that newly
declares a group is not granted it. `active_scene_id` is the scene the push
should leave on screen. The answer carries `scene_version`,
`previous_version`, `command_id` and `status`: `queued`, or `up_to_date` with
no push at all when the frame was already sent the newest version (a battery
frame is not woken for nothing). `404 scene_not_assigned` when the scene is
not on the frame; the assignment gates (`invalid_scene`, `scene_not_allowed`,
`scene_version_missing`, `frame_not_active`, `frame_update_required`) apply
unchanged. No other push
— a Save, a grant change, an activate on an out-of-sync frame, the hub's
empty-store resync — moves a scene: until 2026-09-20 they all resolved every
unpinned assignment to the newest version, so "Update" on one scene updated
every scene on the frame.

**A version's minimum FrameOS.** Every store version declares the oldest
FrameOS it runs on (`store_scene_versions.frameos_version`, from its
template.json; the scene row mirrors the latest version's). The store's
JSX scenes need 2026.10.21 or later, and a runtime older than that draws
nothing for them. A scene's older versions stay in the store, so **a frame
gets the newest version it runs** (`cloud/apps/auth-web/src/lib/store-offered.ts`):
the listings asked with a FrameOS version say that one, an install or an
update that names no version sends it, and `update_available` /
`latest_version` speak of it. What no choice of version can help is refused:
every assignment push checks the version it MOVES the
frame to (an install through `POST …/scenes/add` or the chat's install
card, an update, a `POST …/scenes` entry at a new version or with
`"latest": true`) against the frame's reported `frameos_version`, and
refuses it with `409 frame_update_required` (`min_frameos_version`,
`frameos_version`, `scene_id`, `scene_version`, and a `detail` sentence the
workspace shows as it is). A version the frame already holds is not checked
again, so an old install never blocks a reorder or a grant; a frame that
reports no version, or a version that declares no minimum, passes.
`GET …/scenes` says what a still newer version needs:
`update_requires_frameos_version` on a scene whose newest version the frame
cannot run, and `POST …/scenes/update` refuses with the same when the frame
is already at the newest it runs. A frame whose FrameOS went back keeps the
version it holds. The self-hosted backend gets the same rule another way: it
tracks `/api/store/{its version}/repository.json`, which lists each scene at
the newest version its FrameOS runs and links that version's zip, and its
panel route asks the store with the frame's version. A scene with no version
for a FrameOS is in none of its listings.

**Importing a frame's own scenes.** `GET /api/frames/{id}/scenes` carries
`device_scenes` next to the assignments — `null` for a frame that reported
nothing, else `{"status": "ready" | "importing" | "imported" | "dismissed",
"scene_count", "scenes": [{"id", "name"}…], "skipped_compiled",
"received_at", "result"}`: names and the verdict, never a scene body (the same
object is `GET …/device-scenes`). While it is `ready` the workspace shows the
import banner.

```http
POST {provider}/api/frames/{id}/device-scenes
{"action": "import"}        # the default; or {"action": "dismiss"}
```

Import runs the dedupe and publish steps under "Scenes the frame already
had" and answers per scene: `imported` and `reused` (each `{device_scene_id,
name, scene_id, version, assigned, not_assigned_reason?, needs_settings_groups?}`
— the last names the service-key groups the scene declares, none of which an
import grants; a draft that could
not go onto the frame says `frame_full` or `scene_not_allowed`, the
shell-risk refusal every cloud push carries), `skipped` (`{device_scene_id,
name, reason}` with the store's own refusal code — `scene_requires_compilation`,
`content_rejected`, a quota), `skipped_compiled`, `assigned`, `command_id` and
`status`: `imported`, or `partial` when something was refused for a reason a
later attempt can get past (the daily new-scene budget, a full account, a
moderation outage) — the report then stays `ready`, the same call finishes the
job, and the ledger makes it skip what already landed. More scenes than a frame
may have here are all saved, and then nothing is pushed: the call answers
`409 frame_has_own_scenes` with `count` (would leave the frame), `fits`, `max`,
`saved` and `unsaved`, and the same call with `replace_own_scenes: true` puts
the ones that fit on the frame, the scene on screen and the layout it wears
first. Each keeps the button map and layout the frame's copy had. One import per frame
at a time (`409 import_in_progress`; a claim older than ten minutes is a
crashed import and is taken over); `404 nothing_to_import` without a waiting
report; `409 frame_not_active` before the owner confirmed the frame. Dismiss
drops the report and ends the asking, and touches nothing on the device. Audit events: `frame.device_scenes_imported` /
`frame.device_scenes_dismissed`, plus the ordinary `store.scene_published`
and `frame.scenes_assigned`.

The metrics routes return `{"metrics": [...], "reboots": [...]}`, matching the
self-hosted backend. Markers are derived from the device's own
`{"event": "bootup"}` log lines (and the `reboot` object the Linux runtime
attaches to them: boot ids, systemd service result, OOM/watchdog kind). The
backend additionally guesses a reason from the shell output preceding a boot;
the cloud has no shell verbs, so a cloud marker carries only what the device
reported.

Frame log retention and any stored previews count toward the account's
storage usage figure, itemized per frame.

## Device-side state and demotion

`state/cloud_link.json` gains `"mode": "managed"` alongside the existing
direct-link fields, plus `"frame_id"`, `"ws_path"` and `"scenes_checksum"`
(the checksum of the last accepted `set_scenes` push, reported back in
`hello`). Two sibling files complete the managed state, all `0600`:

- `state/cloud_device_key` — the base64 Ed25519 private-key seed, generated
  on-device at first enrollment. Nothing reads it back out except the
  challenge signer; disconnecting keeps it (a revoked frame still needs a
  fresh claim token to re-enroll).
- `state/cloud_enroll_pending.json` — the claim-token boot handoff:
  provisioning (SD personalization file, ESP32 flasher, setup portal) writes
  `{"claim_token", "provider_url", "name"?, "expires_epoch"?}` and the
  runtime enrolls at startup with backoff until the token is exchanged,
  rejected, or expired, then deletes the file.

Local enrollment surfaces call `POST /api/cloud/enroll` (admin-session-gated)
with `{"claim_token", "provider_url"?, "name"?}` for flow A; flow B rides the
existing `/api/cloud/connect` + `/api/cloud/poll` device flow with the
`frame:managed` scope. Both are refused with `409` while `frame.json` names a
self-hosted backend (`serverHost`) — one control plane at a time. Loopback
values (`localhost`, `127.0.0.1`, `::1`) do not count as a backend: they are
placeholders left by generic images and never a reachable control plane, so
they must not block enrollment.

While managed:

- the local admin page stays fully functional (it is the escape hatch and the
  local-presence surface), and shows a "managed by {provider}" banner;
- a persistent `401 invalid_link_token` on the WS or HTTP APIs — the device
  demotes after 3 consecutive authentication rejections — resets the link,
  returns the frame to standalone, and keeps rendering the last pushed
  scenes. Both WS rejection signals count: an HTTP `401` on the upgrade and a
  `4401` close of an established socket. The streak resets when a session
  reaches `ready`. Demotion discards the access token, `frame_id` and
  `ws_path`, and keeps the device key — a revoked frame still needs a fresh
  claim token to re-enroll — and it never touches local admin access, so a
  provider (or an attacker who reached one) can never lock an owner out of
  their own device. On ESP32 the same rule drops the NVS `cloud_token` /
  `cloud_fid` / `cloud_ws` keys and keeps `cloud_sk`;
- leaving managed mode (to standalone or to backend-managed) is a local admin
  action only (`POST /api/cloud/disconnect`). Enrolling with a backend while
  managed — or vice versa — requires that local demotion first;
- an ESP32 is the exception: `set backend` over its console (a bench setup)
  adds a backend to an enrolled frame without demoting it. The device then
  refuses every content verb `backend_managed` and reports the backend's
  origin (scheme, host, port; never a path or userinfo) as
  `hardware.backend` on every hello. The hub queues nothing on its behalf
  while it does (no empty-store or firmware resync), the frame summary
  carries it as `owning_backend` and the workspace says who holds the frame
  and how to hand it back, and the audit trail records
  `frame.backend_attached`. The first hello without one replays what the
  cloud holds: settings, schedule, then scenes
  (`frame-backend-release.ts`), recorded as `frame.backend_released`. The
  Linux runtime refuses no content verb for a backend; it refuses the
  enrollment instead, so this is ESP32-only.

### Local network access

Cloud-installed scenes run *inside the owner's LAN*, so while a frame is
managed its HTTP stack denies requests whose target resolves to a private or
local address — loopback (`127/8`, `::1`), RFC1918 (`10/8`, `172.16/12`,
`192.168/16`), link-local (`169.254/16`, `fe80::/10`), CGNAT (`100.64/10`),
`0.0.0.0/8`, broadcast, IPv6 ULA — whether the URL names the address
literally or a DNS name (redirects included) resolves to one. Blocked
requests fail with `Local network access is off for this frame, so <host>
(<address>) cannot be reached. Turn on local network access in the frame
settings.` in the scene logs (the logs panel links that to the setting). A name that does not resolve is not a block: the request
still fails (nothing to classify, and the connect would resolve the name
again), but as `could not resolve <host>`, on both runtimes; the ESP32 asks
its resolver three times, a quarter second apart, before it says so, because
the first lookup after a wake from deep sleep can fail while DHCP's DNS
server is still settling. Two exceptions:

- the provider's own API endpoint (exact `host:port` from the stored
  `provider_url`) stays reachable, so development providers on the LAN work —
  the local admin linked that endpoint deliberately;
- the owner can lift the deny per frame by turning on its **local network
  access** (`docs/lan-access.md`), for scenes that legitimately need the LAN
  (e.g. Home Assistant). A frame linked by hand after it was in use keeps the
  access it had, so it enrolls with it on. Otherwise turning it on takes a six-digit code the frame draws
  on its panel, typed into the frame settings on the cloud
  (`lan_access_challenge`, then `lan_access_set {enabled, code}`) or on the
  frame's own admin page; turning it off takes nothing. It is not a
  `set_settings` key (a fixture pins it), so no provider verb can flip it
  without someone who can see the panel. The device reports it as
  `hardware.lanAccess` in hello and every `state`.

Standalone and backend-managed frames are unaffected. The deny keys on
*provider-origin scenes*, not on the link alone: the device stamps every
`set_scenes` payload with a runtime origin as it stores it (Pi/Linux:
`"source": "cloud"` persisted with `state/uploaded.json`; ESP32: a top-level
`"source"` in `/state/scene-index.json`), and a frame demoted out of the
managed state keeps the deny for as long as those scenes remain resident.
Replacing them — a local upload, a backend deploy — lifts it; local network
access above overrides in either state. The
origin stamp is also re-checked at scene load time against the refused-app
list, so a persisted cloud payload can never reach a process-spawning app by
being replayed at boot.

## Compatibility

Providers must drop unknown fields, frames must ignore unknown optional
response fields, and both sides version through `frameos_version` /
`hello` — there is no separate protocol version until a breaking change
forces one.
