# FrameOS convergence — the work that reduces the count of parallel systems

*Written 2026-08-30. This file carries only open work — history lives in
git. Read cold: each item says what exists before what to do.
When an item ships, delete it; the numbers of the others stay, because
code and docs name them (item 2, the hardware bench, is done). Content, cloud services, manual
test sweeps and repo-wide odds and ends live in `docs/todo.md`,
`docs/scenes-todo.md` and `docs/manual-testing-todo.md`; this file is only
the work that makes the architecture smaller or decided.*

## Standing decisions (context, not work)

- **The backend converges onto the cloud's model** (decided 2026-09-07,
  after the first real adoption of a generic Buildroot card into a
  self-hosted backend). A frame gets one "server to connect to" — a
  self-hosted backend or FrameOS Cloud — and both speak the same
  provider protocol: outbound-only management WebSocket, the limited verb
  set, the same enrollment. The backend's unique parts (SSH deploys of
  unsigned builds, the terminal, FrameOS Remote's shell) are deprecated
  as the provider path covers their real uses; the end state replaces
  `backend/` with a self-hostable build of the cloud. Backports the other
  way stay possible — SSH access as an opt-in in the cloud is the obvious
  candidate. Item 7 below is the staged work; "two products" is no longer
  the standing decision.
- Compiled scenes are **gone** (FrameOS 2026.12.0, after their
  deprecation on 2026-08-30): one execution model, the interpreter. A deploy
  installs a release binary and its driver libraries and nothing else; no job
  compiles Nim on a user's behalf. A scene that still carries Nim renders
  what the interpreter can, and every plane offers the converter
  (`docs/nim-to-js-conversion.md`; the rule is `docs/scene-nim-fixtures.json`).
- A scene `.so` mechanism is a settled **no** (built and deleted 2026-08:
  Nim refs across a `.so` under ORC crash the host).
- An ESP32 verb layer in Nim is a settled **no** (+57 KB flash, measured);
  the shared generated contract + fixtures is the dedup mechanism.
- The hardware bench is **built** (`tools/frame-bench`,
  `.claude/skills/frame-bench/SKILL.md`): releases
  2026.12.6 to 2026.12.9 each ran on 12 to 14 frames (ESP32-S3 LCDs, AMOLED
  and e-paper, a Pi 5 and a Pi Zero W), with the results in the
  `frameos-benchmarks` repository. A person starts it, and it judges the frame's own log lines and
  timings, not a photograph of the panel. What still needs a hand or an eye
  is `docs/manual-testing-todo.md`'s.
- "Both control planes" and "the cloud has no shell verbs, on purpose"
  (`docs/todo.md`) both stand.

## 1. Close the converter's open window

Compiled scenes were deleted in 2026.12.0; what is left of that item is the
way out. `POST /api/scenes/convert` on scenes.frameos.net is public and
unauthenticated, because a self-hosted backend's **Convert all** / **Convert
scene** forwards to it with no cloud account.

- [ ] Once the `scene_convert` telemetry shows conversions have died down
  (a release cycle or two after 2026.12.0), make the route CLI and
  signed-in only, and give a self-hosted backend a way to keep calling it
  (a `scenes:convert` link scope).
- [ ] Worth doing, none of it blocking: converter baseline image + judge
  loop, detached conversion jobs, zip input on the page, `via: "cli"`,
  nginx `proxy_read_timeout` checked against the route's 300 s.

## 3. The cloud renders for thin clients: the Pico is left

A board below the capability line has its scenes rendered by its control
plane: the thin-client design, not an image proxy (`docs/cloud-principles.md`),
and on the cloud a paid-plan entitlement (`cloud/docs/accounting-todo.md`
§0.2). Which side renders is a row per platform (`EMBEDDED_PLATFORMS`,
`localRenderSupported`), and a new panel is a board table and a driver. The
ESP32-C3 is done on both planes.

- [ ] The Pico's half (`docs/embedded-todo.md` "No FrameOS Cloud link"):
  enrollment, the WebSocket, the render pull pointed at the cloud, the
  contract's `pico` profile and a way to set one up from the cloud. Until
  then the self-hosted backend is a Pico's only control plane.

## 4. Preview / firmware version skew

The wasm renderer is a signed release artifact the cloud pins from
`versions.json`, and the preview says which runtime it runs. The skew is one
direction only — preview = last release, frame = whatever it runs:

- [ ] Every release note lists interpreter changes since the last; that is
  the only skew document. The notes are written for each release
  (`tools/generate_release_notes.py`), but its prompt asks for no such list.

## 5. Grow what a scene can do from what people convert

The built-in nodes are JavaScript now: functions of the graph interpreter
over calls any app has (`docs/graph-interpreter.md`). Only `data/qr`,
`render/image`, `render/split` and `render/text` keep a Nim app beside it.
What is left is demand:

- [ ] Each primitive that clears a real cluster (the `scene_convert`
  event's `manual_port_primitives` counts them) gets a bridge call or a
  JS app — demand-ordered, one at a time, never a bulk port.
- [ ] Exit is directional, not total: the next ten scenes people actually
  convert or build need zero Nim changes.

## 6. Keep the contract discipline ahead of the drift

The cloud-frames contract works (26 verbs, 24 of them on both device planes;
one generated table, shared fixtures, four thin validators). The rule for a
scene that carries Nim is pinned the same way (`docs/scene-nim-fixtures.json`;
new cases go in the JSON first), and so is the settings-key split: every
single-plane key in `docs/cloud-frames-contract.json` carries
`parity: {only, why}`, and the tests cap the count, at 10 linux-only / 36
esp32-only today. Raising the cap is a decision, with its reason in that
key's `parity.why`. Standing rule rather than a task:

- [ ] `fos_cloud.c` beside `hub_client.nim` is the accepted cost of the C
  decision — hold the line: new verbs land as contract entry + fixtures +
  every walker in one PR, and a rule both clients need is one C file
  (`frameos/src/frameos/cloud/fos_cloud_link.h` has the link's own) or a
  generated table, never hand C and hand Nim.

## 7. The backend becomes a provider (the cloud model)

What exists: the runtime's in-binary cloud client (`hub_client.nim`,
`fos_cloud.c`) is already the "remote lite" — outbound-only, enum verbs,
no shell, signed self-upgrade on a nudge, scenes/settings/schedule/assets/
logs/metrics/reboot/restart — with the contract in `docs/cloud-frames.md`
and fixtures every device walker runs. The privileged door does the
root-only work. What is missing is the provider side on the self-hosted
backend: it manages Buildroot frames over SSH and the Remote's `shell`,
which is why backend-personalized images still run as root and why an
adopted generic card (no Remote, no SSH) could not be deployed to at all.

Stage 0 is in place ("remote lite", `docs/api-triality.md` "Admin-API-only
frames"): a frame the backend only reaches over its admin API gets scenes,
settings, assets, fonts, service keys, scene activation, snapshots and the
device's own signed self-upgrade, with the shell verbs refused and hidden.
Deliberately NOT an escalation path: nothing installs a Remote or an SSH key
on such a card.

Stage 1 is in place too (2026-12-29, `docs/api-triality.md` "Linked
frames"): the backend hosts the management WebSocket in the FastAPI app
(`backend/app/ws/frame_hub.py`), enrolls frames by claim token, serves their
service keys and passes the contract fixtures as the fourth walker. A Linux
frame given a claim token and this backend's address where it would have the
cloud's is managed over its own socket, with no change on the frame (tried
with the released 2026.12.10 runtime). What it left:

- [ ] ESP32 and Pico boards are refused at enrollment
  (`unsupported_platform`): a set over 512 KiB has to go out in the cloud's
  parts and patches (`lib/scenes-patch.ts`), and a board has its pulls.
- [ ] There is no UI: a claim token is minted over the API
  (`POST …/frames/claim_tokens`), and the device flow (the code on the
  frame's own screen) is the cloud's alone. Both are stage 2's.
- [ ] Local network access. The runtime holds any provider's scenes off the
  LAN until it is turned on (`docs/lan-access.md`), and a backend's owner
  expects no such block. The verbs that turn it on with the panel's code are
  not sent by this backend; the frame's own admin page has the switch. And a
  frame that still runs a provider's scenes cannot enroll with another
  provider on the LAN: the exemption is the linked provider's address, not
  the one it is about to enroll with (`hub_client.nim` `policyCacheExempt`).

- [ ] Stage 2: adoption is enrollment. The device mints its keypair, the
  backend mints the token, the write-back sets the provider URL — the
  same write-back adoption does today with `serverHost`. The setup portal,
  SD-image personalization and the flasher get one "server to connect to"
  field; the `controlMode` cloud/backend/none choice goes.
- [ ] Stage 3: the deploy drawer for Buildroot frames is provider verbs
  only (`set_scenes`, `set_settings`, `set_schedule`, assets,
  `notify_update_available`); backend-managed frames stay on the
  unprivileged unit; backend-personalized images stop shipping the
  Remote (`docs/buildroot-privileges.md` §4 "backend-personalized images
  stay root" ends here).
- [ ] Stage 4: deprecate the Remote and the backend-only surfaces the
  per-frame source build left behind when it went (2026.12.0): the
  build environments, the terminal, `shell`. Before each goes, decide whether the cloud wants it
  back as an opt-in (SSH access first; the HA add-on packaging and
  virtual frames are the other candidates).
- [ ] Stage 5: `backend/` is replaced by a self-hostable build of the
  cloud; the HA add-on ships that. `docs/api-triality.md`'s three planes
  become one protocol on two hosts.
- Idea to evaluate on the way (2026-09-07): the backend's per-frame UI is
  the frame's own admin SPA; for a shell-less frame, proxying the frame's
  admin page through the backend may replace most per-frame backend
  routes rather than re-implementing them.

## Parked — decided later, deliberately

Roughly in the order they would come back:

- **Canonical `/api/frames/:id/*` routes everywhere / settings parity** —
  the contract stays the seam; the four control planes (155 backend
  routes, 74 Pi paths, 27 ESP32 paths, 120 cloud routes;
  `docs/api-triality.md`) shrink through item 7, not through a rewrite.
- **SSH / terminal in the cloud** — a backport candidate once item 7
  stage 4 retires them from the backend (opt-in, never a default verb).
- **The cloud's scope** (is this a canvas or a company) — unanswered; no new cloud surface until it is.
