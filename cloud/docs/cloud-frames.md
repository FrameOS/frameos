# Cloud-Managed Frames — Design

Status: **agreed direction, all four phases shipped** (design 2026-07-31;
enrollment, hub, scene management, the cloud workspace, provisioning and
signed OTA on both device planes live as of 2026-09). This doc remains the
design reference; what is still open (the parity gap between the two device
planes, fleet extras) is tracked in `docs/convergence-todo.md` and
`docs/todo.md` at the repo root.

## Summary

Add an **"Add frame"** button to the account surface. A frame enrolls directly
with FrameOS Cloud — via a downloadable SD card image, a link code shown on the
device, or a browser-based flasher — and can then be managed from the cloud
account: install interpreted scenes, set schedules and declarative settings,
see status and screenshots-via-wasm, receive telemetry.

One word for one action: putting a scene on a frame is **install**, in the
store, the workspace, the MCP tools and here. The data model underneath is
`frame_scene_assignments` (an install is a row there), and the transport step
that carries the resulting `set_scenes` to the device is a **push** — those
two words name the mechanism, never the button.

The design rests on one architectural bet and one security posture:

1. **A cloud-managed frame is an interpreted-only frame.** The cloud ships
   node-graph JSON to the device's existing interpreted-scene runtime
   (QuickJS). The cloud never compiles Nim, never builds images per user,
   never holds SSH credentials. Compiled scenes, custom drivers, and shell
   access remain the domain of the self-hosted AGPL backend.
2. **The device is the security boundary, not the cloud.** A compromised
   cloud account (or a compromised cloud) can install sandboxed interpreted
   scenes on your frames and nothing else. It cannot reach a shell, write
   arbitrary files, pivot into the owner's home network, or push unsigned
   code. This is enforced by the device-side protocol handler having no such
   verbs, not by configuration flags the control plane could flip.

The cloud grows only a small frame control plane: a WebSocket hub, a `frames`
data model, scene assignment, and telemetry. It is a port of *roles* from the
Python backend, not a port of its code. This is deliberately the
"device-first" model: the frame is the product; the cloud is identity, store,
relay, and fleet view.

The management UI is the existing FrameOS frontend — the same SPA that
already serves the self-hosted backend and the on-device admin panel — built
as a third wrapper bundle for the cloud (see "Frontend: the fourth adapter",
"Repo layout", and "Licensing").

## Goals

- One-click onboarding: download image / enter code / flash from browser,
  frame appears in the account.
- Manage frames from `cloud.frameos.net` with no self-hosted backend.
- Install store scenes and private scenes on frames; edit them in the hosted
  editor; changes go live without a backend deploy.
- Fleet basics: online/offline, health, logs and metrics (opt-in scopes),
  scene previews.
- The self-hosted stack remains fully functional with zero cloud, forever.
- The protocol stays reimplementable by third parties (existing hard rule).

## Non-goals / hard rules

These are load-bearing constraints, in the spirit of the existing "no image
proxies, ever" rule in `AGENTS.md` at the repo root:

- **The cloud never gains SSH access to frames.** No SSH credentials, host
  keys, or shell transport ever touch the cloud data model.
- **The cloud never compiles scenes or builds images per user.** No Nim
  codegen, no per-user buildroot builds, no Docker build farm. Generic
  images are prebuilt and served from `archive.frameos.net`.
- **No image proxies for frame content** (inherited rule). Frames fetch and
  render images directly from source. Fleet previews are rendered in the
  browser via `frameos-wasm`, not screenshotted through the cloud.
  A **virtual frame** is not a proxy and not an exception to this: it has no
  hardware at all, and the cloud is its device (see "Virtual frames" below).
- **Frames must keep working when the cloud is down.** Rendering, schedules,
  and the local admin page never depend on cloud reachability. Cloud is
  additive.
- **No dangerous verbs behind flags.** Any capability the cloud must never
  have is absent from the cloud-profile protocol handler on the device — not
  disabled by a setting, because settings arrive from the control plane.
- Hosted full backends (compiler + SSH, the current Python stack as a
  service) are explicitly **out of scope**. Interpreted scenes plus cloud
  mode are expected to solve ~99% of the need; hosted backends can be
  revisited later as a separate product without changing this design.

## Architecture

```
┌────────────────────────────┐        ┌──────────────────────────────┐
│ FrameOS Cloud (this repo)  │        │ Frame (Pi / buildroot / ESP) │
│                            │  WSS   │                              │
│  identity + accounts       │◄───────┤  in-binary hub client, CLOUD │
│  scene store               │ out-   │  profile (restricted verbs)  │
│  frames table + assignment │ bound  │                              │
│  WebSocket hub             │ only   │  frameos runtime             │
│  telemetry sink (opt-in)   │        │   ├ interpreted scenes (JS)  │
│  wasm previews (browser)   │        │   ├ compiled scenes (local)  │
└────────────────────────────┘        │   └ local admin (full power) │
                                      └──────────────────────────────┘
```

- The device dials out (WSS), reusing the pattern of the existing remote
  agent (`frameos/remote/`) and the `remote:access` slot
  already reserved in `docs/cloud-link.md`. There is no inbound
  connectivity requirement and no port forwarding.
- The cloud side is a new, small control plane inside `apps/auth-web` (or a
  sibling service if WS lifetimes demand it): `frames` rows hang off
  `linked_clients` with `client_kind = "frame"`, which already exists.
- The Python backend is **not** ported. Self-hosted backends keep their
  existing link (`connected_backends`); cloud-managed frames bypass backends
  entirely. A frame is managed by exactly one control plane at a time
  (backend or cloud); switching is an explicit local action on the device.

### Virtual frames

A frame with no hardware (`docs/cloud-frames.md` "Virtual frames" is the
contract; this is why it is built the way it is). The paid plans sell it as
`cloud_rendered_frames` (`docs/accounting-todo.md` §0.2).

- **A device, not a special case.** The hub runs one `VirtualDevice` per
  virtual frame (`apps/frame-hub/src/virtual-device.ts`) behind an in-process
  socket, and from `hello` on it is a session like any other: the same
  activation, the same drain, the same handlers for what it sends back.
  The alternative was an `is this frame virtual` branch in every route, the
  way the self-hosted backend does it (`is_virtual_frame`, fifteen call
  sites): each new frame feature would then have to remember the branch.
  Here a route that works on a frame works on a virtual one.
- **The hub renders**, with the wasm runtime auth-web ships
  (`src/lib/scene-render.ts`, the server-side renderer of the AI chat's
  `render_scene`): a worker thread per render, two at a time and one per
  account (`createVirtualRenderQueue`), the PNG compressed off the event
  loop that holds every device socket. The hub is the one long-lived single
  instance; a render loop in auth-web would run twice during a blue/green
  deploy.
- **`virtual_frames` is the device's disk**: the pushed scene bundle
  (previews included — the queue spends a `set_scenes` payload on ack), the
  scene showing, scene state between two renders, the view link's secret.
  The picture is the frame's ordinary image (`frame_asset_files`,
  `.frame/image`), so the workspace's preview, the scene tiles and the view
  link all read one object.
- **Cost is bounded by attention and by the floor.** Verbs render at once;
  the interval only runs while somebody looked in the last three minutes
  (`viewed_at`, stamped by the view link; `preview_watched_at`, by the
  workspace), and never under `FRAMEOS_CLOUD_RENDERED_MIN_INTERVAL_SECONDS`.
  One statement per tick finds every frame that is due.
- **Trust.** The view link's token is the only thing that leaves the
  account, and it shows the picture alone. `hardware.platform` is
  self-asserted and never consulted: a frame is virtual because the create
  route wrote its row. Scene code runs under the same socket-level SSRF
  guard as every server-side render. Service keys reach a virtual frame's
  scenes only with the frame's `settings:services` grant, and only when the
  hub was given `FRAMEOS_CLOUD_ENCRYPTION_KEY` — without it they render
  keyless and the log says so.

### Single-host constraint

The cloud currently runs as one instance on one host. A WS hub is fine on one
box, but connection registry and command queueing must be keyed through
Postgres (or Redis if introduced) from day one so a second instance is
possible later. No in-memory-only state for frame connectivity.

## Trust and security model

### Threat model

Primary scenario to defeat: **attacker controls the cloud account** (stolen
session, phished password) or, worse, **controls the cloud itself**. In both
cases the blast radius on the owner's frames and home network must be limited
to: installing interpreted scenes that run inside the device sandbox with
render + restricted-HTTP capabilities.

### Cloud agent profile (device-side)

The device agent gains a second profile. Which profile runs is decided by
local state on the device that the cloud profile has no verb to modify.

| | `full` profile (existing) | `cloud` profile (new) |
|---|---|---|
| Peer | self-hosted backend | FrameOS Cloud |
| Enabled by | local backend pairing | enrollment ceremony (local) |
| Shell / PTY | yes (flag-gated today) | **verb does not exist** |
| Arbitrary file write | yes | **verb does not exist** |
| Scene install | compiled + interpreted | **interpreted JSON only** |
| Settings | full config | allowlisted declarative keys |
| Updates | backend-driven | device-initiated, signature-verified |

Cloud-profile verb set (complete):

- `set_scenes` — interpreted scene JSON, validated on device, hot-reloaded
  via the existing uploaded-scenes path.
- `set_schedule`, `set_settings` — declarative allowlist only (rotation,
  flip, timezone, error handling, control code, metrics interval,
  asset saving, tz-updater on/off, scene schedule; from 2026.8.31 the panel
  palette, the partial-refresh policy and the GPIO button map — all three
  driver-init settings that restart the runtime; from 2026.9.22 the display
  driver key itself, applied with driver setup on the frame, which may
  reboot it; brightness once the runtime has it). Never SSH config, admin credentials, network config, panel wiring
  (VCOM, pins, upload URLs), update URLs, or agent/profile state. The full key list and its firmware gating live in
  `docs/cloud-frames.md` (`set_settings`).
- `get_state`, `get_logs`, `get_metrics` — gated by the `telemetry:*` scopes
  the owner granted.
- `reboot`, `restart_runtime`.
- `notify_update_available` — carries no URLs and no binaries; the device
  fetches and verifies its own signed release independently (see OTA
  below). On buildroot/Pi it triggers the signed upgrade flow in
  `frameos/upgrade.nim`; on ESP32 the signed boot-slot OTA.
  The device narrates the update as log lines (`ota:<plane>` on the ESP32,
  `cloud:upgrade` on buildroot/Pi); the hub folds the newest one of every
  `log_batch` into `frames.firmware_update` (`frame-hub/src/protocol.ts`
  `firmwareUpdateFromLogEntries`: one vocabulary — `waiting`, `downloading`,
  `progress "<written>/<total>"`, `verified`, `error`, `up-to-date`) and
  broadcasts the row, which is what lets the frames list, the deploy drawer
  and the "…" menu say "updating firmware 42%" instead of offering the nudge
  again. The hello after the reboot ends it (a verified install, or any new
  version) as `done` with the version the frame now runs, which the deploy
  drawer shows as "updated to 2026.10.8 · 3 minutes ago" for a day; a failure
  stays until a hello reports a different version, and a `bootup` on the old
  version while the row still says downloading folds into `error:
  interrupted …` (the ESP32 cannot forward its own error while its socket is
  down). The self-hosted backend keeps the same column and vocabulary
  (`backend/app/utils/firmware_update.py`, folded by `models/log.py`
  `process_log`, ended by the bootup line), so the shared workspace reads
  one field on both planes.
- `refresh_service_settings` — advisory only, empty payload; the device
  fetches the account's service API keys over device-authed HTTPS (see
  "Service settings: a pull, not a push" below). No credential ever rides
  this queue.

Anything else the socket receives is rejected and audit-logged on-device.

Not every device need implement all of it — a device answers
`unsupported_verb` for a verb outside its profile. Which planes implement a
verb is not prose: every verb in `docs/cloud-frames-contract.json` carries
`profiles`, the list of device planes (`linux`, `esp32`) that implement it,
the same way every `set_settings` key does. Today all 20 verbs list both.
The rule, enforced by `frameos/tools/generate_cloud_contract.py` and again
by the cloud's contract test:

- A verb listed for one plane only must also carry `parity: {only, why}` —
  the plane that has it and a sentence on why the other cannot. The generator
  refuses the file otherwise, so a single-plane verb never ships silently;
  the count of `parity` entries across keys and verbs *is* the measured
  parity gap (`docs/convergence-todo.md` item 6).
- A verb both planes list must not carry `parity`, and must be issued by
  some cloud code path: the contract test scans the provider's sources for
  each verb name, so a verb every device implements and nobody sends fails
  the build instead of sitting in the table unused (`get_state` and
  `get_logs` did, for weeks).

The generator writes the verb table into all four walkers — the Linux
runtime (`contract_gen.nim`), the ESP32 firmware
(`fos_cloud_contract_gen.h`), the cloud (`cloud-frames-contract.gen.ts`) and
the SPA (`cloudFramesContract.gen.ts`) — and `docs/cloud-frames-fixtures.json`
holds the conformance cases all three verb-layer implementations run. The
device tables carry only the verbs and their scopes (a device knows what it
implements); `profiles` is read on the provider side, where the cloud uses it
to gate what it sends a frame of a given plane and the management UI
disables-with-reason any control whose frame profile lacks the verb.

### One set of rules for both clients

There are two clients of this protocol: the ESP32 firmware's
(`embedded/esp32/main/fos_cloud.c`, on esp_websocket_client and cJSON) and
the Linux runtime's (`frameos/src/frameos/cloud/*.nim`, a thread on Nim's
sockets and std/json). They were written apart and had drifted: the same
status of the provider ended a link on one and was asked again on the other.

What the protocol says, as opposed to what a host does about it, is now one
file that both compile, `frameos/src/frameos/cloud/fos_cloud_link.h` (a
header and nothing else, like `schedule/fos_schedule_due.h`), beside the
provider URL rules in `fos_url_guard.c` (the firmware has the folder on its
include path and lists the `.c` in `main/CMakeLists.txt`; the runtime
reaches both through `cloud/link_rules.nim`, which also compiles
`fos_cloud_link.c`, a file that only includes the header: a release is
cross-built from the C files a Nim module names and the headers those
include, so a header no C file includes is not found there). Values go in and a decision
comes out: no socket, no JSON tree, no allocation, no log line, so a host
keeps its transport, its JSON, its storage and its words.

| Rule | Function | Before |
|---|---|---|
| The redial window: a delay from its upper half, the window doubling to a ceiling, an attempt's end counted once | `fos_cloud_redial_delay` | written out in each client |
| What is a rejection of the link token: a `401` or `403` on the upgrade, a `4401` close (never `4408`) | `fos_cloud_dial_rejected`, `fos_cloud_close_rejected` | the same on both |
| Three rejections in a row demote | `fos_cloud_rejected`, `fos_cloud_accepted` | the same on both |
| A challenge's nonce is 32 to 256 bytes once decoded | `fos_cloud_nonce_ok` | the ESP32 signed one of 1 byte; the runtime had no upper bound |
| The `id` of a message that does not parse, read off its bytes, so it is acked `invalid_json` now | `fos_cloud_message_id` | the runtime answered `invalid_message` with no id, and the command waited out its timeout |
| `POST /api/frames/enroll`: a claim token is dead at a `400` alone, a link token at any `4xx` but a `429` | `fos_cloud_enroll_answer` | the runtime dropped a claim at a full account's `403` |
| `POST /api/device/poll`: no answer, `428`, `429` and `5xx` leave the code up | `fos_cloud_poll_answer` | the runtime ended the link on a `429` or a `502` |
| The poll interval is the provider's where it is 1 to 60 s, else 5 | `fos_cloud_poll_interval_s` | the runtime had no upper bound |
| `http://` and `ws://` only to a local host; the host that is checked is the host that is dialed | `fos_url_transport_ok`, `fos_url_host_port` | a second copy in Nim that read `010.0.0.1` as private (the resolver reads 8.0.0.1) and `fd.example.com::` as an IPv6 literal; the C read `[::1]@example.com` as local |
| the socket is dialed at the enrollment's `ws_url` where it holds: the same transport rule, and a loopback one only while the provider is loopback | `fos_ws_url_matches_provider`, the runtime's `wsUrlOk` | the runtime ignored every `ws_url` and dialed `{provider}{ws_path}` (until 2026.12.10), so a hub on another origin or port never saw a Linux frame |

What stays each host's, on purpose, and is an argument or the caller's own
code:

- **The numbers of the redial window**: 5 s to 5 min on the ESP32, 3 s to
  60 s on the Linux runtime.
- **When the window starts over**: at `ready` on the ESP32, after a session
  that lived a minute on the Linux runtime.
- **When the row of rejections ends**: at `ready` on the ESP32 (the wire
  spec's words). The Linux runtime ends it at any session that did not end
  in a rejection, because it also counts a `401` of the HTTP API met after
  `ready` (the service settings fetch), and ending the row at `ready` would
  let that one never demote.
- **A message over the size limit**: the ESP32 (512 KiB) acks
  `message_too_large` under the id it read; the Linux runtime (4 MiB, the
  hub's own limit) closes the socket. Both are what the wire spec allows.
- **Liveness, batching of logs, the claim's retry pace**: the transport's
  and the host's.
- **What a verb does**, and the verb table's walker, which is still two
  (`fos_cloud_contract.c` over cJSON, `contract.nim` over std/json), held
  together by `docs/cloud-frames-fixtures.json`.

A new rule that both clients follow is a function there and a call in each,
with a case in `embedded/esp32/main/tests/test_fos_cloud_link.c` (which runs
under the sanitizers and ends in a fuzz of the one reader of bytes the frame
did not make) and in the runtime's `cloud/tests/test_cloud_link_rules.nim`.
`backend/app/tasks/tests/test_esp32_cloud_link.py` reads both clients for a
rule written out again.

### Device identity and enrollment secrets

- Today's model (backend mints `agentSharedSecret`, stores it in its DB) is
  inverted: on first boot the **frame generates its own keypair**; the cloud
  stores only the public key. The control plane can no longer impersonate
  the device, and a cloud DB leak yields no device credentials.
- SD images and personalization files contain **no long-term secrets** —
  only the cloud URL and a single-use, short-lived **claim token** that is
  exchanged during enrollment and then dead. A leaked or shared image file
  is harmless after (and mostly before) enrollment.
- Link tokens for the WS session follow the existing `linked_clients`
  machinery (hashed at rest, rotation grace, revocation from the account UI).

### Service settings: a pull, not a push

Scenes need third-party credentials (Unsplash, OpenAI, Home Assistant,
Immich, GitHub, the FrameOS gallery). On a cloud-managed frame those live in
the owner's account (`account_settings`) and have to reach the device. The
obvious move — one more `set_*` verb on the command queue — is the wrong one,
for three independent reasons:

1. **`frame_commands` rows are never deleted.** A pushed key would sit in
   Postgres, and in every backup, forever — long after the owner rotated or
   deleted it in their account. Retention for a credential store you did not
   design as one.
2. **The hub's log redaction does not match these field names.** It redacts
   `token|secret|password|authorization|cookie|signature`
   (`apps/frame-hub/src/log.ts`); `apiKey` and `accessKey` sail straight
   through. That is one careless `console.log` away from keys in the hub's
   logs, and the fix is not "add two more words to the regex" — it is not
   putting the keys on that path at all.
3. **Delivery is at-least-once.** A queued command written to a socket that
   died is redelivered on the next session. A revoked key could therefore be
   handed to a device *after* the revocation.

So the socket carries a **zero-payload `refresh_service_settings` nudge**
("come and get them") and the keys travel over a device-authed HTTPS GET the
device makes itself (`/api/frames/{id}/service-settings`, wire contract in
`docs/cloud-frames.md`). A pull is computed fresh per request, answered
`Cache-Control: no-store` (the cloud, unlike a self-hosted backend, sits
behind nginx and possibly a CDN), ETag'd so an unchanged answer costs a 304
instead of re-shipping credentials, and — the part that matters most — it
**stops the instant the scope is revoked**. There is nothing in flight to
recall.

**Sealed at rest, masked on the way out.** Every secret field in
`account_settings` (the keys and tokens; not the Home Assistant / Immich
URLs or the model tuning) is encrypted with the deployment key before it is
written (`account-settings.ts`, the same AES-GCM the TOTP secrets use), and
only two readers ever open it: this pull and the AI credential resolver.
`GET /api/settings` answers a masked hint (`••••••••cdef`), and a settings
form that posts the mask back keeps the stored key — so the shared SPA and
the account page round-trip whole groups without holding a key. A browser
session may ask for `?reveal=1` (the wasm preview runs the scene in the
browser and needs the bytes); an API token never gets the real values, and
the account export never did. Rows written before this shipped are plain
JSON; they are re-sealed in place the first time they are read.

**Narrowed by what the owner granted, not by what the scenes declare.** A
scene's apps declare the groups they want (`settings` in `config.json`,
derived the same way the live preview derives them —
`frontend/src/sceneWorkspace/lib/preview-settings.ts`), but a published scene is anyone's code, so
that declaration is a *request*. The 2026-09 security review found the old
model — ship every declared group — let a store scene decide for itself
which of the account's keys it received. Now each assignment
(`frame_scene_assignments`, migration 0048) records two lists: what the
assigned version **declares** (`declared_settings_groups`, computed by
`buildScenesPayloadForFrame` while the bytes are open) and what the owner
**granted** (`granted_settings_groups`, settled in `assignScenesToFrame`
from the caller's `settings_groups` ∩ declared). The rules
(`resolveGrantedSettingsGroups`): an explicit list is stored narrowed to
the declaration; a scene already on the frame keeps its grant when the
caller says nothing; a *new* assignment that names no groups gets none —
so an agent's or a script's install never hands out a key by default; a
re-push of an unpinned assignment that resolved to a newer version refreshes
the declaration but never widens the grant. The workspace pre-ticks a
scene's declared groups when the owner installs it (that click is the
consent) and shows per-scene toggles under the frame's service settings;
the store page's install dialog shows the same checkboxes. `NULL` granted is
a row from before the column existed: it reads as "granted = declared" so no
frame went dark on the next push, and it becomes explicit the next time the owner
saves the scene list. A frame running a clock scene never sees the account's
OpenAI key, and neither does a weather scene the owner did not grant it to.

The frame's own **event map** — what its buttons do whatever scene shows, a
long press of a reTerminal's LEFT being the previous scene — is a
`set_settings` key, `event_map` (`docs/events.md`, "Event map"; the rule
list `[{event, match, as, emit}]`, the whole list replaced, `[]` clears it),
on both profiles from 2026.10.20. It is not seeded by the cloud: the firmware
applies its board preset's map and reports what it runs with in the hello's
`hardware.eventMap`, which the Settings panel's "Button actions" shows as
"on the frame" until the owner pushes a list of their own.

A third per-install column, `event_maps` (migration 0067), is the owner's
**button map** for the scene on this frame (`docs/events.md`, "Event map"):
`{ [runtime scene id]: [{event, match, as}, …] }`, written onto each pushed
scene as `eventMap` beside `nodes` by `buildScenesPayloadForFrame`
(`scene-event-map.ts`). A frame with LEFT, RIGHT and REFRESH keys runs a
store scene written for A, B, C and D because the install says a press of
REFRESH is A and a long press B. It is the install's, never the published
bytes': an `eventMap` inside a version's scenes.json is dropped, a save that
omits `event_maps` keeps the row's (scene updates, reorders and grants never
touch it), `null` clears it, and the workspace posts the current maps with
every save. The GET lists it as `event_maps`; the workspace hydrates each
runtime scene's `eventMap` from it, and "Map buttons" in the scene's menu
edits it.
The response also lists the granted groups that are *not* configured, so the
UI can say "this frame needs an Unsplash key". On the device every service is
cloud-owned: a group absent from `settings` is deleted
on-device rather than left stale. A declared-but-ungranted group appears
nowhere in the answer.

**Why the granted union is denormalized onto `frames`.** Deriving it means
unzipping every assigned scene version (`buildScenesPayloadForFrame`;
the store caps a scene zip at 32 MiB), which is unthinkable on a route
devices poll. `frames.service_setting_groups` — now the union of the grants
across the frame's assignments — is written wherever scenes are assigned or
re-pushed, from the payload that route already assembled; `NULL` means
"never computed" and the pull route computes and backfills it once (the
per-assignment declarations with it). The column holds group *names* only —
no credential is ever stored on a frame row.

**Consent.** `settings:services` is a real scope, listed on the device
approval screen and never in `autoGrantedDeviceScopes`; claim-token
enrollments grant it at mint time (the owner minted the token to run their
own scenes on their own frame), and already-enrolled frames get it only
through the owner's explicit per-frame switch. Revocation removes the scope
from the linked client outright — a device's own scope list is additive and
never shrinks, so the provider's `403` is the enforcement point, not the
device's opinion of what it was granted.

### Interpreted scenes are still code — sandbox posture

"Only interpreted scenes" is only safe if the QuickJS runtime's bindings are
narrow. The capability audit of `frameos/src/frameos/js_runtime/` has been
done; what it found, and where each answer lives, is below. Read this as the
current posture, not a wish list — where something is weaker than it sounds,
it says so.

**Two binding surfaces, not one.** Code nodes and inline expressions
(`runtime.nim`) get state reads, node args, context, logging and date
formatting: no filesystem, no network. Full JS apps (`app_runtime.nim`) get
those plus HTTP, asset file I/O, streams and `getSetting`. QuickJS's own
`std`/`os` modules are never initialized (`defaultConfig()` in `burrito.nim`),
so the registered Nim procs are the entire native surface — no process
spawning, no arbitrary paths, no device control.

**`getSetting` is gated by declaration, not by consent.** An app reaches
`frameConfig.settings[namespace]` only for the namespaces its own
`config.json` lists. That makes credential access *auditable* — you can read
what an app will touch before installing it — but a hostile app simply
declares what it wants. On a cloud-managed frame the declaration no longer
decides anything by itself: the control plane only serves the groups the
owner granted that scene on that frame ("Narrowed by what the owner
granted" above), so an undeclared-then-declared key never arrives. On the
device the declaration gate stays as the second layer, and the audit trail
is the mitigation for a self-hosted frame.

**Filesystem access is what each app asks for, and the scene shows the sum.**
A JS app names what it needs in its `config.json` `permissions` (`assets`
reads the frame's assets folder, `assets-write` also changes it, `frame`
reads and changes what the frame's settings page does, `docs/terminal.md`,
`code` reads and changes the frame's scenes, `docs/code-editor.md`, `store`
installs and removes them as the Scene store does, `docs/scene-store.md`;
`files` and `shell` belong to the built-in Local Image and the two
process-spawning apps). The file is read one way everywhere
(`docs/app-config-fixtures.json`: strict JSON, an object): one that is not
is refused at every save and publish (`invalid_app_config`), the frame gives
its app nothing, and a version stored before that rule shows as asking for
everything a JS app can be given. The editor sets the list from the app's code on every save. The frame
enforces it per app (`JsAssetGrant`, `js_runtime/app_runtime.nim`), and asking for nothing gets
nothing: an app with no list, or one that asks for none of them, keeps its
files in the scene's own `<assets>/scenes/<sceneId>/`,
one that asks to read cannot write, and every path is still checked against
the real path so a symlink planted inside the folder is not a way out.
Scenes stored before the lists existed get them from the control planes: the
cloud stamps every store app that lacks a list when it builds the push for a
firmware that reads them (`withStoreSceneOrigin`, `APP_PERMISSIONS_FROM`),
so a frame's firmware update across 2026.10.16 changes its payload and the
hub's firmware-change resync re-pushes the same assignments on the scene it
is showing; the self-hosted backend's migration `5e2a9c71d4b8` writes them
into every stored frame and template. A
scene's tags (and the store's `risk_flags` at publish) are the union of its
apps' permissions plus the API keys they use (`key:<namespace>`), from one
detector shared by the SPA and the store (`frontend/src/utils/sceneAccess.ts`,
corpus `docs/scene-access-fixtures.json`); installing a flagged scene is the
approval. `saveAsset` (a `fetchImage` download kept as an asset) is the
frame's own caching and stays in `saved/`. The frame's `js.assetSandbox:
"scene"` still confines every JS app to the scene's folder.

**Runaway scenes are bounded.** Scene JS runs on the render thread, so an
infinite loop used to mean a frame that never drew again. Every entry into the
interpreter now carries a time budget enforced by a QuickJS interrupt handler,
and the JS heap and stack are capped (`js.executionTimeoutMs`,
`js.memoryLimitMb`, `js.maxStackKb` in `frame.json`; defaults in
`burrito.nim`). Time spent inside a native binding — an HTTP fetch, an asset
read — does not count against the budget, so a slow-but-honest scene is not
mistaken for a spinning one. A blown budget is logged as a scene error and the
node's value is defaulted, exactly like any other failing node.

**RFC1918 / link-local HTTP is blocked by default** on cloud-managed frames,
on both the native and the ESP32 builds. A malicious scene is *inside the
owner's LAN*; without this, a compromised account becomes an SSRF pivot onto
routers and IoT devices — exactly the outcome this design exists to prevent.
The check is on the resolved address rather than the hostname, so a
DNS-rebinding answer does not slip past, and every redirect hop is re-checked.
Native: `isPrivateNetworkAddress` / `enforceLocalNetworkPolicy` in
`utils/http_client.nim`. ESP32: `fos_netguard.c`, enforced in
`frameos_nim_glue.c` around each `esp_http_client_open()`. Keep the two
classifiers in step.

**Elevation requires a local-presence ceremony.** A scene that legitimately
needs LAN access (Home Assistant, say) needs the frame's local network access
on (`docs/lan-access.md`), and that switch is deliberately hard to reach. It is
absent from `CLOUD_SETTINGS_ALLOWLIST`, so `set_settings` cannot set it; it is
stripped from the bulk config save, so neither that verb nor the admin page's
frame save can carry it. The frame itself turns it on once: when its owner
links a frame already in use by hand, it keeps the access it had
(`docs/lan-access.md` "A link made by hand keeps it"). From then on it moves
only through the ceremony in
`frameos/local_access.nim` (`fos_lan_access.c` on ESP32): a challenge puts a
six-digit code on the panel for five minutes, and the change applies only if
that code comes back. The owner starts it from the frame settings on the cloud
(`lan_access_challenge`, then `lan_access_set {enabled, code}`, through
`POST /api/frames/{id}/lan_access[/challenge]`) or, on a Pi, from the frame's
admin API (`POST /api/network/local-access/challenge`, then
`POST /api/network/local-access`). The code is never in an API response, a
command listing or an image the frame sends, is single-use, capped at five
attempts per code and ten wrong ones an hour — someone who cannot see the
screen cannot complete it. Turning it off takes no code. On ESP32
`set allow_local_network 1` on the USB console also turns it on, which is
physical presence by construction.

The same ceremony carries a second, Pi-only fact: whether
`data/chromiumScreenshot` may run its browser unsandboxed on a frame where
FrameOS runs as root — `POST /api/network/local-access` with
`{"scope": "shellApps", "enabled": true, "code": …}`. Off by default.

**Shell apps and the LAN deny follow the scene's content and the installer,
not its provenance.** Until 2026.10.16 a scene stamped with a store id
(`origin.storeSceneId`) needed that ceremony before it could run either
process-spawning app (`data/chromiumScreenshot`, `data/rstpSnapshot`), and
its presence armed the private-network deny on any frame, self-hosted ones
included. A stamp is not something the frame can keep true across copies,
forks and imports, so neither check reads it any more. A scene that uses
either app says so in its own JSON, every surface shows it as "runs shell
commands", and installing it is the approval; cloud-managed frames still
refuse both apps outright. Whatever the scene, the URL such an app hands to
its child process passes the same private-network policy as the HTTP client
(`frameos/spawn_guard.nim`). The deny itself is armed by who installed the
scenes: a cloud-managed frame, or scenes the cloud pushed.

Both are persisted in `state/local_access.json`, deliberately not in `frame.json`.
A backend deploy uploads a freshly generated `frame.json` over SSH and never
round-trips the device's copy, so a setting stored there is quietly reset by
the next unrelated deploy — fail-safe, but baffling to debug a week later when
the Home Assistant scene stops working. Under `state/` it also says the right
thing about what this is: a device-local fact established by someone standing
in front of the frame, not fleet configuration the backend has an opinion
about. `frame.json` is still read as a fallback so frames elevated before the
setting moved keep working; on ESP32 the equivalent store is NVS, which deploys
do not touch either.

Scene origin is now tracked at runtime, on both platforms, and the device
stamps it itself — a payload key is never trusted. On Pi/Linux the hub
client's `set_scenes` handler marks the uploadScenes event `source: "cloud"`;
the payload persists verbatim to `state/uploaded.json`, so the stamp survives
reboots, and every rehydrate funnels through the same
`updateUploadedScenesFromPayload` chokepoint. On ESP32 the scene index
(`/state/scene-index.json`) records a top-level `source` of
`local` / `backend` / `cloud`. Two things key off it:

- **The private-network deny follows the scenes, not the link.** A frame
  demoted out of the managed state keeps rendering the provider's last-pushed
  scenes, and now keeps the deny with them (`refreshLocalNetworkPolicy` on
  Pi, `apply_network_policy` on ESP32). Replacing the scenes locally or via a
  backend deploy is what lifts it; the local elevation ceremony still
  overrides.
- **The refused-app check runs at load time, not only at transport time.** A
  persisted cloud-origin payload is re-checked against
  `CLOUD_REFUSED_APP_KEYWORDS` (`cloud/scene_guard.nim`) on every load, so a
  file edited on disk — or written before a keyword joined the list — cannot
  reach those apps by being replayed at boot. (On ESP32 the two refused apps
  are not compiled into the firmware at all, so transport/load refusal is
  structural there.)

### Signed OTA

Both halves are in place.

- Releases are signed with minisign's prehashed form (Ed25519 over
  BLAKE2b-512, `tools/sign_firmware.py`): ESP32 images in the firmware job,
  `.tar.gz` release archives in the release job. The private key is held
  offline and is never in the cloud DB; the public key is baked into images
  (`embedded/esp32/main/fos_ota_pubkey.h`,
  `frameos/src/frameos/ota_pubkey.nim`, both generated from the same
  committed `firmware-signing.pub`).
- ESP32 verifies before switching boot slots (`main/fos_ota.c`). Buildroot
  and Pi verify the downloaded archive before unpacking it
  (`frameos/src/frameos/upgrade.nim`) — before `tar -xzf`, because extracting
  an unverified archive already lets an attacker choose file contents and
  paths on the device.
- A signature is good for ONE asset (2026-09-19). The file signature covers
  bytes only, and which version and target those bytes are comes from
  GitHub metadata — so by itself it would let anyone with release-upload
  rights (no signing key) attach an older, or another architecture's, signed
  archive under a new tag. `sign_firmware.py` writes `trusted comment:
  frameos <asset file name>` (`frameos-<version>-<target>.tar.gz`,
  `…-<platform>-app.bin`, `…-buildroot.img.gz`) and minisign's global
  signature covers signature || comment. Every verifier checks the global
  signature and that the comment names the asset IT worked out — the Pi from
  the release version and its own os-release (`verifyReleaseSignatureBinding`
  in `upgrade.nim`, again as root behind the privileged door), the ESP32 from
  the manifest version and `fos_ota_platform()` before it downloads a byte
  (`fos_minisig_verify_binding`), the backend from the URL it built
  (`app/utils/release_signing.py`), the install scripts with openssl, the
  cloud and the browser flasher from the release tag and the board
  (`release-signing.ts`). A `.minisig` with no signed comment is refused, not
  treated as an older format; the release job's own `verify` step makes the
  same check, so an asset renamed after signing fails the release.
- A dropped ESP32 download resumes (2026-10-21): the device asks for the
  rest with `Range: bytes=<written>-` and carries its BLAKE2b hash and OTA
  slot over (`main/fos_ota_download.c`). Both planes answer 206 (the cloud's
  `firmware/download` forwards the range to GitHub, the backend's
  `/embedded/ota/download` relays it), and a 200 to a resume is read past.
  The signature still covers every byte, so a resumed image verifies exactly
  like an unbroken one. Each resume is one more request against the route's
  per-frame budget; the firmware stops a run at 8 connections.
- The manifest names the release an update installs, which is not always
  the latest: a required upgrade stop between the release the frame said it
  runs (`frames.frameos_version`) and the latest is offered first
  (docs/upgrade-stops.md). Its `downloadUrl` carries `&version=`, so the
  image is the one the manifest's signature is for even when a release ships
  between the two requests; the backend's `/embedded/ota/manifest` does the
  same.
- **A frame no plane holds** (an ESP32 flashed standalone: no account, no
  backend) updates itself from its own Updates page (docs/scene-settings.md
  "The frame page"). It asks the cloud it would link to, as nobody, for
  the public twins of the two device routes:
  `GET /api/frames/firmware/manifest?platform=…&version=<what it runs>` and
  the `downloadUrl` that answers, `GET /api/frames/firmware/download`. Both
  routes give what a frame the cloud holds is given
  (`src/lib/firmware-ota.ts`), which is what a release publishes: no
  sign-in, a budget per address, nothing of the request kept. The version is
  the frame's own word and only picks a required stop over the latest. The
  public download serves the latest release and the `esp32` stops, the
  versions a manifest can name, and looks up no other number at GitHub on a
  stranger's word. The frame checks the signature against its baked key as on
  every other path, and asks only when somebody at the frame does (the page
  opening, Check for updates, Install, the console's `ota`), never by a
  timer. Cloud-only by nature: such a frame knows no backend.
- The cloud can only *suggest*: `notify_update_available` carries no URL,
  and the device fetches release metadata from its own configured archive.
  Since 2026-08-13 the buildroot/Pi client acts on the nudge by launching
  its own signed upgrade (`hub_client.nim` → `scheduleFrameOSUpgrade`,
  single-flight, up-to-date is a no-op) — before that it only audit-logged.
  Cloud compromise therefore cannot become native code execution through
  the update channel — the worst it can do is ask a frame to check for an
  update it will verify and refuse.

The buildroot `.img.gz` SD-card images are signed in the same release job.
They were once left out ("flashed by hand from a machine that already trusts
what it downloaded"), but the self-hosted backend's SD-card builder and the
cloud's "Download SD card image" flow fetch and patch them automatically, so
every reader verifies the `.minisig` against the same release key: the
backend on download and on every cache hit (`app/tasks/buildroot_image.py`),
the cloud's `api/frames/sd-image` route before it streams a byte, and the
browser flasher before it writes the card. The image itself stays a plain
disk image — nothing on the device verifies its own root filesystem, which
is why the check sits with whoever writes the card.

### Account hardening

An account that controls physical devices needs more than email + password:

- Passkeys and TOTP 2FA — **shipped** (optional, `/account/security`; design
  and routes in `cloud/docs/auth.md`, "Two-Factor Authentication"). Both
  session-minting routes gate on it; a passkey with user verification also
  signs in passwordlessly.
- Re-authentication for sensitive actions — **shipped.** Revoking a frame
  or a linked backend needs a session that proved its credentials within
  the last 15 minutes; approving a device link / scope change rides a wider
  2-hour window (`403 reauth_required` → `/login/reauth`; design in
  `auth.md`, "Re-authentication"). Scene assignment is deliberately not gated: it is
  the workspace's save path. The account-weakening routes (removing a
  second factor, deleting the account) keep their own in-body proof.
- Per-frame audit trail surfaced in the UI — **shipped.** Every
  `audit_events` row that concerns a frame carries `target.frameId`
  (indexed, migration 0035); `GET /api/frames/{id}/activity` serves the
  frame's slice newest-first with a keyset cursor, and the workspace's
  **Activity** panel (`?tool=activity`) renders it. Account-side writes
  (pushes, commands, asset writes, rename old→new, scene assignment) are
  recorded by auth-web; the frame hub records the device side itself —
  `frame.connected` / `frame.disconnected` (debounced to one pair per
  minute per frame), `frame.firmware_version_changed`,
  `frame.scenes_applied` (the ack of the assigned checksum) and
  `frame.session_kicked` — and broadcasts `frame_activity` to the frame's
  browser sockets so an open panel updates live. The panel is cloud-only:
  backend-managed (self-hosted) frames have no audit table, so the shared
  SPA hides it outside cloud mode (`workspaceSurfaces.ts`).

## "Add frame" flows

One button, three tiles, one shared enrollment endpoint.

### 1. Download SD card image

- Generic per-device images are prebuilt and served from
  `archive.frameos.net` (already the precompiled-image path for buildroot).
  The cloud never builds images on demand.
- Personalization is a small file on the FAT boot partition — written by the
  user after flashing, or injected by the cloud into the downloaded image
  with a cheap offset patch (no rebuild). Contents: cloud URL, claim token,
  optionally WiFi credentials the user typed into the download form.
- If WiFi is embedded, the download link is short-lived and the UI states
  the image contains network credentials. Default flow leaves WiFi out and
  relies on the existing captive portal (the `FrameOS-XXXX` setup hotspot).
- Boot sequence: flash → boot → portal if no network → dial cloud with
  claim token → keypair enrollment → every enrollment of the image's
  multi-use token lands **pending** until the owner confirms it (an image
  can be copied or leaked, so its first redeemer is not proof of ownership);
  only a single-use token's enrollment is born active.
- Initial hardware support is whatever buildroot supports (today: Raspberry
  Pi Zero 2 W); `rpios` users can enroll via flow 2 instead.

### 2. Link an existing frame (code / QR)

The RFC 8628 device flow already implemented for backends, initiated from
the frame: the setup portal or the local admin page — or, best, **the e-ink
panel itself** — shows a short code and QR pointing at
`cloud.frameos.net/device`. Displaying the code on the physical panel
doubles as proof of possession. This reuses `client_kind = "frame"`,
which the device-flow tables already support.

**A frame linked this way usually already runs scenes**, and the cloud's
model — a scene LIBRARY whose scenes are assigned to frames — has no record of
them: until 2026-09-20 such a frame arrived empty while it kept rendering what
it had. Now its hello says how many scenes it holds, the hub asks for them
(`scenes_get`, the protocol's one device → cloud scene path) and keeps the
answer in `frame_device_scenes`, and the workspace offers "Import scenes from
this frame". The split is deliberate: the hub only STORES the report — it has
no moderation, no object-store writes and no quotas — and auth-web imports it
through `createAccountScene`, the same publish path as "save to my account",
so an imported draft skips none of the store's gates. It is the owner's click,
never automatic: it mints scenes in their library, spends their daily
new-scene budget and re-renders their panel. `store_scene_imports` is the
dedupe ledger — (account, content digest) → the draft it became — so a frame
that enrols again is handed the drafts it already has instead of a second copy
of each. Wire details, the dedupe order and what happens to the frame's own
copy: `docs/cloud-frames.md`, "Scenes the frame already had".

### 3. Flash from browser (ESP32)

esptool-js over WebSerial: plug in USB, click Flash in Chrome, firmware from
the existing `embedded/` pipeline with the claim token passed at flash time.
No SD card involved. This is the flagship onboarding demo when embedded
frames are ready.

### Re-enrollment (an existing frame onto a board)

A fourth flow, reached from a frame rather than from "Add frame": the deploy
drawer's Firmware section offers **Re-enroll over USB** for a board whose
NVS is gone (factory reset, full `0x0` flash) or one being pointed at a frame
the account already has. It is the same browser flasher in a mode where the
claim token is minted BOUND to that frame id (`POST /api/frames/claim-tokens`
with `frame_id`), so redemption re-keys the row rather than creating one.

Why it has to exist as its own flow: `Esp32CloudFlasher`'s ordinary path
watches the frames list for an id it has not seen before, which is exactly
wrong here — nothing new appears. Point the enrollment flow at an already
owned board and the account ends up with two rows for one device, the older
one orphaned but still counting against `maxFramesPerAccount`.

Invariants (enforced in `app/api/frames/enroll/route.ts`, `rebindEnrollment`):
the token is single-use with a one-hour expiry, never consumes frame quota,
and re-keying touches only the device public key, the reported
hardware/version, and the link's token — never the frame's id, name, scenes,
assets, logs, status, or the link's scopes. The previous link token is
dropped with no grace window, and the hub kicks a socket whose session key no
longer matches the frame row.

The frame's settings take what the token carries, as a fresh enrollment's
do: the minting browser's `timezone` (pushed), and the `settings` the picked
hardware says (a USB disk device's folder, size and `render_mode`,
`docs/usb-disk.md`; the board was told them over its console, so they are
mirrored, not pushed). A `render_mode` of `remote` on a frame the cloud did
not draw is asked for room at mint, and if the plan filled since, the frame
keeps drawing its own scenes and the board is told `render_mode: local`.

Not covered: moving a board to a DIFFERENT account. That is a delete plus a
fresh enrollment, and deliberately so — a bound token is minted by the owner
of the frame it names, so it can never hand a row to a third party.

## Projects and sharing

Who a frame belongs to, where it is filed and who else may use it. Cloud
only: a self-hosted backend has organizations and projects in its tables and
one of each in practice, and no sharing.

### The model

- **An organization owns frames.** It has one owner account, and the frames
  are that account's in every sense the rest of this document uses:
  `frames.account_id` is the organization's owner, and the plan, the quota,
  the service keys and the activity trail a frame runs under are the
  owner's. Every account gets one organization of its own (`personal`), made
  the first time it needs one. The tables allow more; nothing makes a second
  yet.
- **A project is a folder of frames** inside an organization. It groups and
  shares nothing. A frame is always in exactly one project, and that
  project's organization is always its owner's: the database holds both
  (`frames.project_id NOT NULL`, the `frames_project_guard` trigger), so no
  route can file a frame under somebody else. A frame inserted without a
  project (an enrollment by device code, an older writer) is put in its
  owner's first project by the same trigger, through
  `frameos_personal_project()`, the one place that makes a personal
  organization. A frame moves only between projects of its organization:
  another organization is another owner, which is not a move.
- **A member** of an organization uses every frame in it, in every project,
  the ones added later included. The business case, and a household's.
  There are no roles beyond owner and member: a member may do everything but
  remove the owner.
- **A guest** is on single frames (`frame_shares`). The person-to-person
  case: three frames, one of them lent to a friend. A guest sees those
  frames under "Shared with me" and nothing else of the organization, not
  its name, its projects, its other frames or its people.
- **Projects are not shared.** Sharing a folder would hand over every frame
  later filed in it, which is the surprise the guest model exists to avoid.
  Sharing one project with one person is a likely follow-up (a third row
  kind beside member and guest) and is not built.

`src/lib/frame-access.ts` is the one answer to "may this account use this
frame, and as what": `usableFrame` behind `frameForAccount` (every frame
route), `framesUsableBy` for lists, `frameForMemberOr` for what a guest is
refused.

### What a guest may not do

A guest uses the frame as its owner does: installs, edits and switches
scenes, changes settings and the schedule, reads its logs, reboots it.
What is the owner's is refused with `403 guest_not_allowed`, by
`frameForMemberOr`:

- delete the frame or revoke its link, confirm a pending one, mint a
  re-enrollment token for it (`claim-tokens` with `frame_id`);
- move it to another project, share it on, see who else it is shared with
  (the sharing routes, and the frame's activity, which a guest reads without
  its `frame.share*`, `invitation.*` and `frame.moved` entries);
- turn "Deliver keys to this frame" on or off;
- what runs on the owner's account or says what the frame's link may send:
  what the voice chat may do (`voice/permissions`: the owner's AI budget and
  albums), log shipping (`telemetry/enabled`), and making a board one the
  cloud renders for (`render_mode: remote`, one of the plan's places);
- a virtual frame's view link: a guest is told neither link (`view_url` and
  `image_url` are `null`) and cannot replace it (`reset_link`). The link
  shows the frame to whoever holds it, which is sharing it on;
- the scenes found on the device (`device-scenes`): a guest is offered none
  and can neither import nor dismiss them.

And one thing is clamped without an error, because it rides an ordinary
scene push (`assignScenesToFrame`): **a guest cannot make new code receive
the owner's service keys.** The keys are the owner's account's, a scene is
code, and a grant is the owner's say that this code may read them. So from
a guest a scene new to the frame is granted nothing, a scene already there
keeps at most what it had, and a scene the guest moves to another version
loses its grant (a store version is immutable, so same scene and same
version is the same code; the per-scene checksum also covers button maps
and layouts and is not the test). The owner or a member grants again. The
SPA says so where it would offer the grant.

Every other way code reaches a frame is held to the same rule:

- **A preview** ("Preview on frame", `uploadScenes`) is whatever its sender
  wrote a moment ago, under any id. A guest's goes out with the empty key
  list on every scene, one with no `origin` too (a scene without a list is
  held to none, `scene-preview-grants.ts`). The list a preview first went
  out with is kept beside it (`preview.settings`) and stamped on again when
  a later push carries the preview along (`withKeptPreviewGrants`), for
  everybody's previews: before, a scene previewed without keys had them all
  from the next push on.
- **A frame below FrameOS 2026.12.8** holds no scene to its list at all. A
  guest's preview, and a guest's push that brings or moves a scene, is
  refused there with `409 guest_needs_newer_frameos`; switching scenes,
  state, settings and a list that changes no code go through. Update the
  frame, or the owner adds the scene.
- **Taking a version back** (a yank) moves every unpinned install that held
  it to the newest version at the next push, with nobody asking. On a frame
  of somebody else's, where the author put the scene or uses the frame as a
  guest, the yank clears that install's grant in the same transaction
  (`withholdKeysOfYankedVersion`); the next save of the list by anybody goes
  through on the version there is, and the owner grants again. A member's
  scene keeps its keys: a member grants anyway.

What stays each person's own, whoever's frame it is: their private scenes,
photos, AI budget, API tokens and backups. A Photos share link is its
maker's alone (`docs/photos.md`): in a scene or a preview somebody else put
on the frame, the others who use it read a placeholder where the link is
(`PhotoLinkRedactor`, on the `scenes.json?version=` route's frame-holds path
and the `scene-preview` route). The frame itself has the link and plays the
album.

### Private scenes on a frame somebody else uses

A private scene is its author's. Put on a frame the author uses, it has to
keep working for the others who use that frame, and it must not become a
way to read a stranger's private scene:

- The assignment row remembers that its author put it there
  (`frame_scene_assignments.placed_by_author`). `buildScenesPayloadForFrame`
  sends another account's private scene only for such a row.
- Whoever uses the frame may read that scene at the version the frame holds
  (`sessionFrameHoldsVersion`, the `scenes.json?version=` route: such a row
  only) and keeps it in the list on a save. Nobody but the author can move
  it to another version (`checkScenesAssignable`: accessible, or already
  sent; the author taking the held version back is the one other move).
- A newer version is sent only while the author still uses the frame
  (`accountsUsingFrame`). Take the guest off and the frame keeps what it
  holds and gets nothing newer of theirs.
- A scene that was public when it was installed and went private later is
  not this: it was never placed by its author, and it is refused
  (`scene_private`) as before.

An edit by somebody who is not the author is a fork into their own scenes,
as an edit of a store scene is.

### Invitations

A link, made by the owner or a member and sent by hand: `/invite/<token>`.
FrameOS mails nothing and stores no address for it. A link works once, for
seven days, and is kept as its SHA-256 (`invitations.token_hash`); the
answer of `POST /api/invitations` is the only time it is readable.

- `{kind: "member", organization_id}`: whoever opens it joins the
  organization.
- `{kind: "guest", frame_ids}`: whoever opens it is put on these frames, all
  of one organization. A person already a guest of one of the
  organization's frames can be put on another without a link
  (`POST /api/frames/{id}/sharing {account_id}`); nobody is ever added by an
  address or an id somebody typed.

`GET /invite/<token>` puts the token in an httpOnly cookie
(`frameos_invite`, one day) and redirects to `/invite`, so the token is in
no page's address: not in the analytics, not in a `return_to` through
sign-in or sign-up, not in a referrer. The page says who invites and to
what, and accepts on a button (`POST /api/invitations/accept`), never on
the visit. Somebody who signs up through a link gets no organization of
their own until they add a frame or make a project.

A link taken back is deleted at once, an accepted or expired one after the
bookkeeping retention (`scripts/db-cleanup.sh`); the membership or the
share it made is what remains.

A link is its maker's word for the organization, and so is a code that adds
a frame to it (a claim token a member mints is the owner's account's;
`frame_enrollment_tokens.minted_by_account_id` says which member). Both end
with the membership: removing a member deletes the links they made that
nobody took and the codes they minted (`removeMember`), and a link opens
only while its maker is the organization's owner or a member
(`invitationByToken`).

### Routes

| Route | What |
| --- | --- |
| `GET /api/projects` | The organizations the account is in, their projects (the backend's shape: `id`, `name`, `organization`, plus `frame_count`) and how many frames are shared with it. |
| `POST /api/projects`, `PATCH`/`DELETE /api/projects/{id}` | Make, rename, delete (empty, and never an organization's last). |
| `GET`/`PATCH /api/organizations/{id}` | Members, guests, pending links; rename. |
| `DELETE /api/organizations/{id}/members/{account\|me}` | Remove a member, or leave. Never the owner. |
| `POST /api/invitations`, `DELETE /api/invitations/{id}`, `POST /api/invitations/accept` | Make, take back, accept. |
| `GET`/`POST /api/frames/{id}/sharing`, `DELETE …/sharing/{account\|me}` | Who is on a frame (a guest is told whose it is and nothing else), add a known guest, remove one or leave. |
| `POST /api/frames/{id}/project` | Move a frame. |

`GET /api/frames` and `GET /api/frames/{id}` add `project_id`, `access`
(`owner`, `member`, `guest`) and, for a guest, `shared_by: {name}`. Additive:
the phone apps read frames by the fields they know.

A claim token and a virtual frame take `project_id`, and the frame is the
project's organization owner's: a member adding a frame to the
organization's project adds it to the owner's quota, not their own.

### Who is told what

- **The hub** sends a frame's events to its owner's sockets and to everybody
  else who uses it (`framesSharedWith`, read again at each sweep and when a
  fleet socket attaches), and closes a browser socket whose account lost the
  frame (`closeBrowserSocketsWithoutAccess`). One summary for everybody, so
  `access` is the list's to say, not a broadcast's.
- **The activity trail** of a frame is filed under its owner whoever acted
  (`recordAuditEvent`), and everybody who uses the frame reads it. A guest
  sees other people's entries without their email address or IP.
- **Members and guests see each other's name and email** where the people
  of a frame or an organization are listed, which a guest never is shown.
  The privacy page says so.

### In the workspace

The frames home lists a project switcher once there is more than one thing
to pick between: All frames, each project, Shared with me
(`models/projectsModel.ts`, the rules in `utils/cloudProjects.ts`). A frame
added from there goes in the project being looked at. A frame's menu has
Share (a guest link, who is on it), Move to project and, for a guest, Leave
frame in the place of Delete. Settings has Projects & sharing: projects,
members and member links, guests, links not used yet.

## Cloud data model (sketch)

New tables, hanging off existing machinery:

- `frames` — 1:1 with a `linked_clients` row (`client_kind = "frame"`).
  Device public key, hardware model, display size/type, firmware version,
  `last_seen_at`, `pending`/`active`/`revoked`.
- `frame_scene_assignments` — frame ↔ scene (store scene version or private
  account scene version) plus order/schedule. Assignment writes enqueue a
  `set_scenes` push; the device's ack updates sync state.
- `frame_commands` — durable queue of pending pushes per frame (survives
  restarts; drained on reconnect), with TTL and audit linkage.
- `virtual_frames` — a virtual frame's device half, one row per virtual
  frame (migration 0074): view token, pushed scenes, active scene, scene
  state, last render. Cascades with its frame.
- `frame_device_scenes` — the latest `scenes_get` reply of a frame that
  joined with scenes of its own, one row per frame: the bytes as sent until
  the owner imports or dismisses, then only the verdict (which is what stops
  the hub asking). `store_scene_imports` — the import's dedupe ledger,
  (account, content sha256) → store scene; rows die with their scene.
- `frame_telemetry` — recent health/log/metric samples, opt-in per scope,
  aggressively capped and pruned (single Postgres, 8 MB-blob-era budgets).
- `organizations`, `organization_members`, `projects`, `frame_shares`,
  `invitations`, `invitation_frames` (migration 0098) — who owns a frame,
  where it is filed and who else uses it; `frames.project_id`. See
  "Projects and sharing" above.
- `enrollment_tokens` — hashed single-use claim tokens with expiry, minted
  by "Add frame". A `bound_frame_id` (distinct from the `frame_id` that
  merely records which frame a token created) turns one into a
  **re-enrollment** token: redemption re-keys that frame instead of
  inserting a row. Two columns, not one, because a multi-use SD-image token
  picks up a `frame_id` on its first redemption — reading that back as
  "bound" would re-key the first board's frame on every card flashed after.
  See "Re-enrollment" below.

Scenes themselves need no new storage: store scenes and private account
scenes (`store_scenes` + versions) are already the unit of content. "My
frames" becomes a sibling of the account's **Backends** page (the linked
self-hosted backends; `/account/backends` in the workspace,
`/account/installs` and `/backends` as the old URLs that redirect there,
`connected_backends` + `linked_clients` in the schema — one page, four
names).

The account pages themselves — Backends, Projects & sharing, Service keys, SSH keys, Usage,
Backups, Activity, Security, Developer — are pages of the frames workspace
SPA since 2026.10 (`frontend/src/scenes/settings/account/`, listed in
`accountPages.ts`), behind the rail's gear like the self-hosted settings,
but at the `/account/<page>` addresses the Next.js pages had: the SPA's
shell is served at `/account/**` as well as `/frames/**`
(`app/account/[[...section]]/route.ts` delegates to the frames route), and
its router registers `/account` and `/account/:page` next to the `/frames`
routes. They read JSON routes under `/api/account/*` (`installs`,
`backups`, `security`, `usage`, `ai`, `activity`, `two-factor`,
`api-tokens`) and `/api/settings`. The sections that were renamed on the
way (`/account/installs` → `backends`, `/account/settings` → `services`,
`/account/ai` → `usage#ai`, the bare `/account` → the first page) and the
clean split-host spellings (`/backends`, `/developer`, …) redirect through
`getAccountPath` (`src/lib/env.ts accountSectionRedirects`) and the
surface router; nothing shortens `/account/*` any more. Sudo-mode refusals
(`403 reauth_required`) send the browser to the auth origin's
`/login/reauth` (injected as `cloud_reauth_url`) and back.

## Frontend: the fourth adapter

The FrameOS frontend is already multi-context by design.
`docs/api-triality.md` defines a canonical management API —
feature code calls logical `/api/...` paths — with three adapters: the
Python backend (project-scoped), the Pi device (served directly by the Nim
server), and the ESP32 subset. The on-device admin panel is not a separate
UI: `frameos/frontend/` is a ~700-line wrapper package that
deep-imports the main frontend (`FrameWorkspace`, `SceneWorkspace`,
`socketLogic`, the kea models), builds its own esbuild bundle, and flips
behavior via `window.FRAMEOS_APP_CONFIG` flags (`frameMode`,
`frameAdminMode`).

The cloud is the **fourth adapter** of that API and the **third wrapper
bundle** of that SPA:

- A `cloud-frontend/` wrapper package, modeled on `frameos/frontend/`, sets
  `FRAMEOS_APP_CONFIG = { cloudMode: true }`, imports the workspace shell
  and the scenes it needs, and esbuilds a static bundle.
- Next.js serves that bundle at `cloud.frameos.net/frames/**` as a
  first-class route (HTML shell + static assets) — **not an iframe**.
  Since the 2026-08 React 19 unification the whole workspace shares one
  React major, so the wrapper bundle is a packaging choice (esbuild SPA vs
  Next), not a version-isolation necessity — and importing SPA components
  directly into Next pages is open as a future option.
- API: the cloud implements the canonical `/api/frames...` subset. The SPA
  has a single transport chokepoint (`src/utils/apiFetch.ts` plus the path
  scoping in `src/utils/projectApi.ts`); the cloud adapter is one more
  rewrite rule. Auth is the existing session cookie — the SPA already sends
  `credentials: "include"`, and the shared cookie domain covers
  `cloud.frameos.net`.
- WebSocket: the frame hub emits the same event names `socketLogic` already
  dispatches (`update_frame`, `new_log`, `new_metrics`, `frame_rendered`,
  …), so the live UI works unchanged.
- On 401 the SPA redirects to cloud login; its own `login/` / `signup/`
  scenes never render in cloud mode — Next.js owns auth.
- Enrollment lives in the workspace, once. The three "Add frame" flows above
  are `cloud-frontend/src/components/AddFramePanel.tsx`; the workspace's own
  Add-frame button opens it because `workspaceSurfaces.addFrameFlows` says
  cloud mode uses `cloudPanel` (the self-hosted form posts to
  `/api/frames/new`, which the cloud does not implement). `frontend/` must
  never import `cloud-frontend/` — the same sources build the self-hosted and
  on-device bundles — so the cloud bundle registers the panel at startup via
  `frontend/src/scenes/workspace/addFramePanelRegistry.ts`. `/account/frames`
  is gone (it redirects to `/frames`): the workspace confirms pending
  enrollments itself (banner) and revokes via delete.
- Server-side config reaches the client-only bundle through named
  whole-line anchors in `cloud-frontend/src/index.html`, replaced by
  `app/frames/[[...path]]/route.ts`: `//__FRAMEOS_CLOUD_WS_ORIGIN__` (dev hub
  origin) and `//__FRAMEOS_CLOUD_APP_CONFIG__` (account/scenes/logout URLs for
  the account header, the enrollment origin written into SD images and ESP32
  NVS, and the claim-code TTL). `build.mjs` fails the build if an anchor goes
  missing, and the route 503s rather than serving a shell wired to the wrong
  origins.

Panel and scene availability in cloud mode, gated the same way
`frameAdminMode` gates panels today:

| Existing surface | Cloud mode |
|---|---|
| `FramesHome` fleet grid | ✅ enrolled frames, online/offline, wasm previews |
| `SceneWorkspace` + `Diagram` editor | ✅ interpreted scenes only |
| `Scenes`, `Schedule`, `Templates` (store) | ✅ core of the product |
| `FrameSettings` | ✅ reduced to the declarative allowlist |
| `Logs`, `Metrics`, `Image` | ✅ behind `telemetry:*` scopes |
| `Terminal`, `Debug`, `SceneSource`, deploy drawer, SSH settings | ❌ never rendered — mirrors the protocol having no such verbs |
| `login/`, `signup/` scenes | ❌ cloud auth pages own this |

Per-frame capability gating reuses the existing
`src/utils/embeddedCompatibility.ts` pattern: shell-flagged apps and
compiled-only features are filtered for cloud frames exactly as they are for
`frame.mode === "embedded"`.

## Repo layout

The cloud lives in this monorepo as `cloud/` (sibling of `backend/`,
`frontend/`, `frameos/`), in one unified pnpm workspace — `frameos-wasm` and
`frameos-editor` are `workspace:` dependencies, with Turborepo orchestrating
the cross-package builds. The frontend sharing model above is relative deep
imports inside that workspace — there is no published component library; the
monorepo *is* the sharing mechanism, the same way the on-device admin
consumes the frontend today. `cloud-frontend/` will sit beside
`frameos/frontend/` as the two thin SPA wrappers.

**Monorepo ≠ mono-deploy.** Device releases stay `versions.json`-driven; the
cloud ships continuously from its subdirectory; CI splits by path filters.

## Changes required outside `cloud/` (device + shared frontend)

This doc records the contract; the work lands there (post-merge: same repo,
different subtrees):

1. Cloud profile in the remote agent (restricted verb dispatcher, local
   profile state, on-device audit log).
2. Device-generated keypair enrollment + claim-token exchange.
3. JS runtime capability audit; per-origin scene capability enforcement;
   RFC1918 fetch blocking with local-presence elevation.
4. Signed release verification in `upgrade.nim`.
5. Boot-partition personalization file support in the buildroot image +
   portal claim-token handoff.
6. Panel-displayed link code for flow 2 — **done**: pending device flows
   render the user code + QR on the panel, the hub thread polls them, and
   the setup portal can queue one without a claim code
   (`frameos/cloud/device_flow.nim`).
7. Local ceremony to switch a frame between backend-managed and
   cloud-managed (exactly one control plane at a time).

Shared-frontend work:

8. `cloudMode` flag plus panel/scene gating in the main frontend (the
   `frameAdminMode` pattern), and the `cloud-frontend/` wrapper package.
9. Cloud adapter rewrite rule in `apiFetch` / `projectApi.ts`; the matching
   WebSocket event emission is cloud-side work.
10. Extend `embeddedCompatibility`-style app/template gating to cloud
    frames (interpreted-only, no shell-flagged apps).

`docs/cloud-link.md` there should gain the frame-link protocol, filling in
its reserved `remote:access` placeholder; the wire protocol spec stays public
documentation (see Licensing) so third-party clouds can implement it.

## Licensing

Everything in this repo, `cloud/` included, is AGPL-3.0 — one license
everywhere. The wire contract stays public documentation (this doc plus the
`cloud-link.md` successor): it keeps device and cloud loosely coupled and
versionable, keeps the "reimplementable by third parties" promise credible,
and keeps the capability boundary honest. The spec states explicitly that
independent implementations of the documented protocol require no permission
or license from us. Trademark/branding ("FrameOS", "FrameOS Cloud",
`frameos.net`) stays reserved. The business moat is the hosted service, the
store network, the archive, and the trademark — not the source (see
Monetization).

## Monetization

Free tier is the product's credibility; paid tiers are convenience and
capacity, never security or lock-in. The plans themselves (Free, Private,
Business) are `docs/accounting-todo.md` §0.1.

- **Free, forever**: account, enrolling and managing frames, installing
  public store scenes, basic status. Self-hosting everything remains free
  by license.
- **Paid (subscription)** — candidates, roughly in order of likely value:
  - Backups beyond a small quota (scene/frame config history, restore).
  - Private and org-shared scene hosting beyond the free quota; team
    workspaces (the Organization/Project tenancy in the Python backend is
    the model to eventually mirror).
  - Extended telemetry retention, offline alerting/notifications.
  - Larger fleets (free tier covers a household, e.g. 3–5 frames).
- **Explicitly deferred**: hosted full backends (compiler + SSH as a
  service). Possible later as a separate isolated product; nothing in this
  design may depend on it.

Nothing security-relevant (2FA, revocation, signed updates, sandbox
enforcement) is ever paywalled.

## Phasing

All four phases have shipped; the list stays as the record of the order they
landed in.

1. **Protocol + profile (foundations)** — cloud agent profile in
   the device runtime, keypair enrollment, claim tokens, WS hub + `frames` table
   here, "Add frame" flow 2 (link code). No scene pushing yet; a frame can
   enroll, appear in the account, show status, and be revoked.
2. **Scene management** — `set_scenes` push of interpreted scenes, the
   `cloud-frontend` wrapper bundle (fleet grid, scene assignment, wasm
   previews, declarative settings + schedule). Requires the JS capability
   audit and RFC1918 blocking to land first.
3. **Provisioning** — SD image tile (personalization file + archive-served
   images), portal claim handoff. ESP32 web flashing when embedded is ready.
4. **Fleet extras** — telemetry scopes, alerting, backups integration,
   paid-tier gating.

Signed OTA (device-side) landed alongside provisioning — widely distributed
images would otherwise have made the unsigned update channel the weakest
link. See "Signed OTA" above for what both planes verify.

## Open questions

- ~~WS hub placement~~ — decided: the sibling `apps/frame-hub` service
  sharing the DB.
- **Fleet previews doctrine**: is browser-side wasm rendering the permanent
  answer (extending the no-image-proxy rule to previews), or is an opt-in,
  end-to-end-encrypted screenshot path ever acceptable?
- **Promotion/demotion UX**: exact local ceremony for moving a frame between
  backend-managed and cloud-managed without resetting it.
- **Free-tier quotas**: frame count, backup size, private scene count —
  pick numbers when provisioning starts, not before.
- **QuickJS hardening budget**: memory/CPU/time limits per scene are partly
  device-stability features and partly sandbox features; scope during the
  capability audit.
