# FrameOS Cloud link protocol

FrameOS (AGPL) can link a backend — or a frame directly — to a "cloud
provider": by default `https://cloud.frameos.net`, but the URL is
user-editable and the protocol below is the complete contract, so anyone can
run their own compatible provider. FrameOS works fully without any provider;
the link only adds optional services.

Related reading: `docs/cloud-principles.md` (principles and permission scopes),
`backend/app/api/cloud.py` and `backend/app/utils/cloud_link.py` (backend
implementation), `frameos/src/frameos/server/routes/cloud_api_routes.nim`
(on-frame implementation).

## Principles

- **Outbound-only.** The FrameOS side initiates every request. A provider can
  never reach into an installation; even revocation only takes effect when the
  installation next syncs.
- **Scoped tokens.** Linking uses the OAuth 2.0 Device Authorization Grant
  (RFC 8628). The user approves a short code in their provider account, in a
  browser, and sees exactly which permission scopes are requested. The
  resulting bearer token carries only those scopes.
- **Local-first.** Local login and local data always keep working. Disabling
  local password login requires a verified working cloud session first, and
  losing the link always re-enables it.

## Configuration

Environment variables on the backend (`backend/app/config.py`):

| `FRAMEOS_CLOUD_URL` | Meaning |
|---|---|
| unset / empty | use `https://cloud.frameos.net` |
| an `https://` origin | use that provider |
| an `http://` origin | only for localhost, RFC1918 and `.local` hosts — everything the link carries (the token, grants, identity claims) is forgeable by an on-path attacker over plain HTTP |
| `disabled` | hide the cloud link feature entirely |

A frame holds its provider to the same rule, wherever the address comes from
(the admin page, the setup portal, a claim on the SD card): the Linux runtime's
`providerTransportProblem` (`frameos/src/frameos/cloud/link_state.nim`) and the
ESP32's `fos_url_transport_ok` take `http://` only for localhost, `.local`, a
private, link-local or CGNAT address, and a link stored for any other
`http://` host sends nothing: no claim token, no bearer, no socket.

Behind a reverse proxy, also set the two variables below. Every WebSocket handshake (the live log stream, the Terminal panel) is refused unless the browser's `Origin` matches the host the backend sees, and so is every change made with the session cookie (a save, a deploy, a reboot: 403 `cross_site_request`) when the browser reports another origin: `Sec-Fetch-Site` where the browser sends it (https and localhost), else `Origin` against that same host (`backend/app/utils/same_origin.py`). So a proxy that rewrites `Host` to the upstream must either pass it through (`proxy_set_header Host $host` in nginx) or send `X-Forwarded-Host` from an address listed in `FRAMEOS_TRUSTED_PROXIES`; a `FRAMEOS_PUBLIC_URL` origin is always accepted. Bearer callers (API tokens, the MCP clients, the iOS app, frames) are not asked.

| Variable | Meaning |
|---|---|
| `FRAMEOS_PUBLIC_URL` | The origin this install is reached at, e.g. `https://frameos.example`. It becomes the login `redirect_uri` and the logout `return_to`, so setting it explicitly is what stops a caller choosing them through `X-Forwarded-Host` |
| `FRAMEOS_TRUSTED_PROXIES` | Comma-separated proxy addresses whose `X-Forwarded-*` headers are honoured. Empty means loopback and private-range peers are trusted for *attribution* (log lines, most rate limits) — but anything the address *decides* (following an embedded frame's `bootup` to a new `frame_host`, the per-IP login and cloud-login limiters) honours forwarded headers only from an address listed here (or the Home Assistant ingress proxy). Behind a reverse proxy, list it, or the login limiter sees every user as the proxy |
| `FRAMEOS_SETUP_ALLOWED_HOSTS` | Comma-separated hostnames on which the unauthenticated first-run setup (`/api/cloud/setup/*`, before any user exists) answers. IP literals, single-label names and local suffixes (`.local`, `.lan`, `.home.arpa`, …) always do; a public DNS name is refused unless listed, which is what a DNS-rebinding page cannot present |

(`FRAMEOS_AUTH_PROVIDER_URL` is accepted as a fallback name.) The provider URL
can also be edited in the UI while disconnected; the edited value is stored
with the link and wins over the environment default.

On a frame, link state (including the URL) lives in `./state/cloud_link.json`
next to the FrameOS binary; there is no environment toggle.

### Encryption of the stored link token, and rotating `SECRET_KEY`

The backend stores the link token encrypted. By default the encryption key is
derived from `SECRET_KEY`, which means **rotating `SECRET_KEY` would otherwise
make the stored token undecryptable — the link keeps reporting "connected"
while every cloud request silently stops working.** Two variables exist so a
rotation never costs you the link:

| Variable | Meaning |
|---|---|
| `CLOUD_SECRET_KEY` | Encrypt cloud secrets with this instead of `SECRET_KEY`. Set it once and `SECRET_KEY` can be rotated freely afterwards. |
| `PREVIOUS_SECRET_KEYS` | Comma-separated old keys, tried on decrypt only. |

To rotate `SECRET_KEY` on an install that is already linked:

1. Put the old value in `PREVIOUS_SECRET_KEYS`, set the new `SECRET_KEY`, and
   restart the backend **and** the worker.
2. The next grant sync (immediately on worker start, then every 15 minutes)
   re-encrypts the token with the new key and logs
   `🔵 re-encrypted the link token with the current key`.
3. Once that has run, drop `PREVIOUS_SECRET_KEYS`.

Set `CLOUD_SECRET_KEY` to avoid the dance entirely next time.

If a token cannot be decrypted with any configured key, the sync worker logs a
red error and sets `poll_error = "secret_key_changed"` on the link instead of
failing silently. Recovery is either naming the old key in
`PREVIOUS_SECRET_KEYS` or reconnecting the link.

## Permission scopes

Requested at link time, shown on the provider's consent screen, and returned
with the token. Unknown scopes must be dropped by the provider; an empty list
falls back to the provider's default.

| Scope | Allows the holder to |
|---|---|
| `backend:link` | register a backend, sync inventory/health, rotate its token |
| `backend:read` | read basic backend connection details |
| `frame:link` | register a frame that links directly, without a backend |
| `frame:managed` | manage a cloud-managed frame: scenes, declarative settings, state, reboot (base scope of every frame enrolled per `docs/cloud-frames.md`) |
| `settings:services` | serve the frame the account's service API keys (Unsplash, OpenAI, Home Assistant, Immich, GitHub, gallery) — the store-scene "service settings" pull |
| `auth:login` | sign users in to this installation via their cloud account |
| `store:read` | browse/install from scene & app repositories |
| `store:publish` | publish scenes/apps to the user's collections or the store |
| `gallery:read` | access curated photo galleries |
| `backup:scenes` | store scene template collections |
| `backup:frames` | store frame metadata + scene backups |
| `backup:assets` | store client-side-encrypted frame asset backups |
| `remote:access` | relay inbound connections to this installation |
| `telemetry:logs` | ship logs for retention |
| `telemetry:metrics` | ship metrics for retention |

Backends link with the base scopes plus the features included with every
cloud account (`backup:scenes`, `backup:frames`, `store:publish`) in one
approval; frames link with `frame:link` (+ `auth:login`). Security-sensitive
scopes (`auth:login`, `remote:access`, telemetry) are only requested when the
user explicitly toggles the matching feature on. Some scopes may map to paid
plans on cloud.frameos.net; the consent screen must say so before approval.

## Linking (device authorization)

All bodies are JSON; all responses are JSON.

### 1. Start

```http
POST {provider}/api/device/start
```

```json
{
  "public_display_name": "FrameOS backend (https://frameos.example)",
  "local_origin": "https://frameos.example",
  "reported_frameos_version": "2026.7.4",
  "capabilities": { "localFallback": true },
  "client_kind": "backend",
  "scopes": ["backend:link", "backend:read"]
}
```

`client_kind` is `"backend"` or `"frame"`; when omitted, the provider derives
it from the base scope (`frame:link` → frame). It is shown on the consent
screen and stored with the link.

`local_origin` is where the install is reachable on its owner's network. A
provider must treat it as a claim, not a fact — `/api/device/start` is
unauthenticated, so it is whatever the caller wrote — and should reject
anything that is not an address a self-hosted install can have (loopback,
RFC1918, link-local, `.local`). It is not decoration: it ends up as the
allowlist for the login handoff's `redirect_uri`, so a public origin accepted
here is a phishing target that later collects login codes. The consent screen
should label it as reported by the device, and should not let a request opened
from a link be approved without a deliberate confirmation.

Response `200`:

```json
{
  "device_code": "…",
  "user_code": "ABCD-1234",
  "verification_uri": "https://cloud.frameos.net/device",
  "verification_uri_complete": "https://cloud.frameos.net/device?code=ABCD-1234",
  "expires_in": 600,
  "interval": 5
}
```

The FrameOS UI shows `user_code` and links to `verification_uri_complete`.
The user signs in to the provider and approves (or denies) the request there,
seeing the requested scopes.

### 2. Poll

```http
POST {provider}/api/device/poll
{ "device_code": "…" }
```

- Pending: `{"error": "authorization_pending", "interval": 5}` (HTTP 428)
- Denied: `{"error": "access_denied"}` (HTTP 403)
- Expired: `{"error": "expired_token"}` (HTTP 400)
- Anything that says nothing about the code (no answer, a `429`, a `5xx`)
  leaves it pending: a frame polls again at its interval until the code's own
  expiry (`fos_cloud_poll_answer`, one rule for the ESP32 and the Linux
  runtime; the latter ended the link on a `429` or a `5xx` before
  **2026.12.11**). The interval a frame keeps is the provider's where that
  is 1 to 60 seconds, else 5.
- Approved (once — the device code is single-use):

```json
{
  "access_token": "…",
  "token_type": "Bearer",
  "scope": "backend:link backend:read",
  "linked_client_id": "…",
  "token_reference": "…",
  "approved_by": {
    "account_id": "…",
    "email": "owner@example.com",
    "email_verified": true,
    "name": "…",
    "provider_issuer": "…",
    "provider_subject": "…",
    "sub": "…"
  }
}
```

`approved_by` identifies the account that approved the link, in the same
claim format as the login handoff. Since the approver is the person doing the
connecting, FrameOS maps it to the connecting local user right away
(`cloud_identity`), so cloud login works without a separate linking step. It
is released once, with the token.

The FrameOS side stores the token encrypted at rest (backend: Fernet keyed off
`SECRET_KEY`; frame: `0600` state file) and never exposes it over its own API.

## Linked endpoints (Bearer token)

```http
POST {provider}/api/backends/inventory     # report version/capabilities/health
GET  {provider}/api/backends/grants        # who owns this link + granted scopes
POST {provider}/api/backends/rotate-token  # atomic credential rotation
POST {provider}/api/backends/scopes        # change enabled features in place
POST {provider}/api/backends/unlink        # self-revoke on disconnect
```

### Changing enabled features (`/api/backends/scopes`)

`{"scopes": ["backend:link", "backend:read", "auth:login", …]}` — the full
desired set. Removing scopes is applied immediately (`{"status": "updated",
"scope": "…"}`): the token holder reducing its own privileges needs no
consent, and the base link scope can never be dropped. Adding any scope
returns
`{"status": "approval_required", "device_code", "user_code",
"verification_uri(_complete)", "expires_in", "interval"}`: the owner approves
the change on the provider's device screen (only the account that owns the
link may approve it), and the FrameOS side polls `POST /api/device/poll` as
usual. The approved poll response carries the new `scope` and **no**
`access_token` — the link credential never changes. No scope is ever added
without this owner approval: a linked client must not be able to escalate
its own privileges silently.

The rule holds in the other direction too: **a provider grants from what was
asked for and never adds to it.** The `scope` in a token answer, an approved
poll or an `updated` answer is cut down to the scopes that request named
before it is stored (the backend keeps them beside the pending device code,
`cloud_backend_link.requested_scope`), so a provider cannot switch on cloud
login or a telemetry scope by answering with it. A Linux frame keeps the same
rule for its own link (`scopesTakenFromProvider`,
`frameos/src/frameos/cloud/link_state.nim`) on a device-flow poll, an
enrollment answer and a hub `ready`, with one allowance: the provider that
manages the frame may add `settings:services`, `telemetry:logs` and
`telemetry:metrics`, the per-frame switches its owner turns on in the cloud.

`grants` response shape:

```json
{
  "grants": [
    { "account_id": "…", "account_email": "owner@example.com", "role": "owner", "updated_at": "…" }
  ],
  "linked_client_id": "…",
  "usage": {
    "scenes": { "private_bytes": 0, "private_max_bytes": 262144000, "public_bytes": 0 },
    "backups": { "bytes": 0, "max_bytes": 262144000 },
    "frame_logs": { "bytes": 0, "max_bytes": 262144000 },
    "photos": { "bytes": 0, "max_bytes": 262144000 },
    "storage": { "bytes": 0, "max_bytes": 262144000 }
  }
}
```

`usage` (optional) is the account's storage usage and quota snapshot —
public store scenes are quota-free, hence the private/public split. The
limits ride along so clients never hardcode them (a provider may raise them
per account, e.g. for a paid tier). Clients should treat the whole block as
informational display data. `storage` (optional) is one number that private
scenes, backups, frame logs and photos share; a provider that has it gives the
same limit in each of the others.

`account_email` is a display snapshot, not an identity key. FrameOS may cache
grant state across short provider outages, but must honor revocation as soon
as it can reconnect (an unlinked token gets `401 invalid_link_token`). The
backend runs a periodic grants sync (`backend/app/cloud/sync.py`); a 401
resets the local link, re-enables local password login, and ends the local
sessions that were created through the cloud handoff — otherwise revoking a
link on the provider would leave local access valid until those sessions
expired on their own.

## Login handoff (scope `auth:login`)

Signs a browser user in to a FrameOS install with their provider account. The
provider only completes a handoff for the account that owns the link, so a
redeemed code is proof of ownership. Flow (all provider calls carry the link's
Bearer token and require the `auth:login` scope, else `403 insufficient_scope`):

```http
POST {provider}/api/frameos/login/start
{ "redirect_uri": "{local_origin}/api/cloud/login/callback", "state": "…", "intent": "login" }
```

`redirect_uri` must be on the `local_origin` reported at link time. Response:
`{"authorization_url": "…", "expires_in": 600}`. FrameOS sends the browser to
`authorization_url`; the provider authenticates the user, checks they own the
link, and 30x-redirects to `redirect_uri?code=…&state=…` (or `?error=…&state=…`).

```http
POST {provider}/api/frameos/login/token
{ "code": "…" }
```

The code is single-use and bound to the linked client. Response:

```json
{
  "claims": { "account_id": "…", "email": "…", "email_verified": true, "name": "…", "provider_subject": "…", "sub": "…" },
  "provider_issuer": "…"
}
```

FrameOS-side behavior (`backend/app/api/cloud.py`, frame:
`cloud_api_routes.nim`):

- Identity mapping is keyed on `(provider_issuer, provider_subject)` and stored
  in `cloud_identity`. A matching email is never proof of ownership: an
  existing local user must link their cloud account explicitly (logged-in
  handoff via `POST /api/cloud/identity/link`).
- First-run setup: while no local user exists, the open `/api/cloud/setup/*`
  endpoints mirror status/provider/connect/poll/disconnect, and a completed
  login handoff creates the first user from the cloud principal.
- Scope checks are re-run when a handoff is redeemed, not only when it starts:
  the request token lives 10 minutes and the code 2, so a provider that checks
  `auth:login` only at `/start` keeps honouring both after the scope is
  removed.
- Local fallback: `POST /api/cloud/local-fallback {"enabled": false}` disables
  local password login. It requires a connected link with `auth:login`, the
  current user's identity matching the link's owner account, and a live grants
  check. Losing or disconnecting the link always re-enables local login.
- Frames run the same handoff against their own open
  `/api/cloud/login/{options,start,callback}` routes; a successful callback
  mints the on-device admin session.
- Logout: signing out of a FrameOS install that uses cloud login also ends the
  provider session, or the login screen's cloud button would sign the user
  straight back in. `POST /api/logout` returns a `cloud_logout_url`
  (`{provider}/logout?return_to={origin}/login`) when the user has a linked
  identity; the provider validates `return_to` against the account's linked
  client origins (loopback hosts are allowed for development) and bounces
  back to the install's login page.

## Config backups (scopes `backup:scenes` / `backup:frames`)

Small replace-in-place blobs owned by the provider **account** (not the linked
client), so a reinstalled backend that relinks to the same account can restore
them. All endpoints carry the link's Bearer token and enforce the matching
scope per kind (`templates` → `backup:scenes`, `frames` → `backup:frames`):

```http
GET    {provider}/api/backends/backups                 # list (kinds the scopes allow)
POST   {provider}/api/backends/backups                 # save/replace one blob
GET    {provider}/api/backends/backups/{id}            # metadata + content_base64
DELETE {provider}/api/backends/backups/{id}
```

Save request:

```json
{
  "kind": "frames",
  "item_key": "frame-7",
  "name": "Kitchen frame",
  "content_base64": "…",
  "content_type": "application/json"
}
```

One live copy exists per `(account, kind, item_key)`; a new save replaces it.
Providers should cap blob size (cloud.frameos.net: 8 MB) and count per
account, and answer `413 backup_too_large` / `403 backup_quota_exceeded`.

Payload formats (defined FrameOS-side, opaque to the provider). Every upload
is an **end-to-end encrypted envelope** the provider cannot read:

```json
{
  "format": "frameos-encrypted-backup-v1",
  "key_fingerprint": "AB12-CD34",
  "saved_at": "…",
  "meta": { "name": "Kitchen frame", "device": "…", "scenes": ["…"] },
  "sealed_base64": "…"
}
```

`meta` is a curated plaintext manifest (enough to know what you would
restore, never configuration); `sealed_base64` is the inner payload sealed to
the account backup key (X25519 + ChaCha20-Poly1305, see
`backend/app/utils/backup_crypto.py`). The key is generated on first backup;
the backend keeps the private key (it already stores every secret in
plaintext) and the user saves the `FRBK1-…` recovery code — after a
reinstall, importing that code (`POST /api/cloud/backup-key/import`) makes
old backups restorable again. Envelopes from before encryption shipped
(plain inner payloads) still restore.

A provider should refuse a save that is not shaped like this envelope:
cloud.frameos.net answers `400 backup_not_sealed` unless `format` is
`frameos-encrypted-backup-v1`, `key_fingerprint` is a string and
`sealed_base64` decodes to `FRBE1` ‖ a 32-byte key ‖ at least a 16-byte tag.
It cannot tell ciphertext from noise, but a client that skipped the seal
(a plaintext frame dump carries Wi-Fi passwords and app keys) is refused
before anything is stored.

The sealed inner payloads:

- `templates`: the scene/template interchange zip (`{name}/template.json`,
  `scenes.json`, `image.jpg`) — the same file the local export produces. (The
  kind string predates the templates→scenes rename; the scope is
  `backup:scenes` and the UI says "scene".)
- `frames`: JSON `{"format": "frameos-frame-backup-v1", "saved_at", "project_name", "frame": {…}}`
  where `frame` is the frame's metadata + scene JSON. Because the payload is
  encrypted, user-level secrets (wifi passwords, mountpoint credentials, app
  API keys, upload headers) are **kept** so restores actually work; only
  per-install machine credentials (SSH, access keys, TLS material, admin
  auth, agent shared secret) are stripped and regenerated on restore — see
  `backend/app/utils/cloud_backup.py`. Frame backups are pushed automatically
  after each successful deploy while the scope is granted **and** the local
  switch is on.

The scopes are granted with the link, but they are a permission only: FrameOS
uploads nothing until the user turns the matching backup switch on (Settings →
FrameOS Cloud; `backup_scenes_enabled` / `backup_frames_enabled` on the link,
`POST /api/cloud/backup-features` locally). Connecting alone never sends data.

The do-it-yourself alternative that needs no provider: `GET /api/backup/export`
on the backend returns everything (full fidelity, secrets included — it stays
local) as a plain `.tar.gz`.

## Scene store (scope `store:publish`)

The provider may host an npm-style registry of scenes. Distribution reuses the
formats FrameOS already speaks, so **browsing and installing needs no new
protocol at all**: the public store is a plain scenes repository —

```http
GET {provider}/api/store/repository.json               # public, standard repository JSON
GET {provider}/api/store/{frameosVersion}/repository.json  # same, each scene at the newest version that release runs
GET {provider}/api/store/scenes/{id}/download          # public; ?version=N, or ?frameos=<release> for the newest it runs; the template zip
GET {provider}/api/store/scenes/{id}/image             # public; preview image
```

The versioned index lives one directory deeper, so it emits absolute image and
zip URLs (a `./scenes/…` would resolve inside the version folder). A scene
whose newest version needs a newer FrameOS is listed there at an older one,
with that version's description, flags, minimum and cover, and a `zip` that
names it (`/download?version=8`); a scene with no version for that release is
left out.

Repository entries may carry extra fields older installs simply ignore:
`author` (publisher display name, rendered as "by {name}" in the Templates
panel), `flags` (risk flags computed at publish, e.g. `["shell"]` for
scenes that configure shell-running apps or code — the UI badges these and
asks for confirmation before install), and `frameosVersion` (the FrameOS
release the scene was exported with — the backend stamps it into
`template.json` at export, the provider reads it from there; the UI shows
"newer than this install" as an upgrade nudge when applicable), and
`updated` (ISO 8601, when the scene last changed — a new version or a
listing edit; the cloud's home page lists the latest additions by it), and
`icon` (the main scene's `settings.icon`, one SVG path in a 24 box: the tiles
draw it where there is no cover, docs/scene-icons.md).

The provider may also serve the extracted scenes JSON of a scene's latest
version for in-browser live previews (same access rules as the download):

```http
GET {provider}/api/store/scenes/{id}/scenes.json
```

**Install by pasting a page URL.** Scene pages advertise their zip in a meta
tag, so people can copy a scene page's URL into the search box when adding a
new scene and install from there:

```html
<meta name="frameos:zip" content="{absolute or page-relative zip URL}" />
```

FrameOS' `POST /api/templates {url}` accepts any URL: if the response is not
a zip, it resolves `frameos:zip` from the HTML and fetches that (attaching
the link token for provider-host URLs, so the owner's private scene pages
work too — the provider lets the owner's linked backend fetch them with the
Bearer token).

frameos.net's website runs these previews with the
[`frameos-wasm`](https://www.npmjs.com/package/frameos-wasm) npm package
(built from `frameos/wasm` in this repo; its version always equals the
FrameOS release the runtime was built from).

A backend seeds `{provider}/api/store/{frameosVersion}/repository.json` as a
normal repository once per project (deleting it is respected): the linked
provider's index when a link is connected, otherwise the default provider's —
the public index needs no token, and since the scene picker stopped listing the
bundled samples it is the only catalog the picker shows (`FRAMEOS_CLOUD_URL=disabled`
seeds nothing). Upgrading FrameOS re-points that one row at the new version's
index; a store the user deleted is not brought back, and a URL the user edited
by hand is left alone. The picker groups the store by the same category shelves
as the store front (`frontend/src/utils/storeCategories.ts`, checked against
`cloud/apps/auth-web/src/lib/categories.ts` by the cloud test suite).

**Private cloud scenes** — the account's own scenes, private ones included — is the
same repository format behind the link token. In the workspace it is listed on the
Add scene drawer's **Private scenes** page next to the local backend scenes; the
public store and any other repositories sit behind **Scene store**:

```http
GET {provider}/api/store/account/repository.json   # Bearer + store:publish
```

Entries use absolute `image`/`zip` URLs plus a `sceneId` and `visibility`
field. Private downloads/images accept the owner's link token, so the backend
proxies the listing and preview images for the browser
(`GET /api/cloud/store/drive`, `GET /api/cloud/store/drive/image/{sceneId}`)
and attaches the token when fetching template zips from the provider host
(and only from the provider host — it never leaks to other repositories).
The listing's absolute URLs are on the cloud's scenes host
(`scenes.frameos.net`), which is not the host the account linked to, so the
proxied listing re-addresses each entry's `zip` to
`{provider}/api/store/scenes/{sceneId}/download` (the same deployment serves
`/api/store/*` on both hosts): that is what lets a private scene install
with the token, without the token going to a host the user did not link. A
download the store refuses (a private scene without the owner's link, a
pulled scene) comes back from `POST /api/templates` as a 4xx with a readable
`detail`, never a 500.

Publishing carries the link's Bearer token and the `store:publish` scope:

```http
POST {provider}/api/store/publish
```

```json
{
  "name": "Sunrise Clock",
  "description": "optional; falls back to the zip's template.json",
  "visibility": "private | public — optional; private on first publish, unchanged after",
  "content_base64": "…the template interchange zip…",
  "content_type": "application/zip"
}
```

Response: `{"status": "published", "scene": {"id", "slug", "name",
"visibility", "version", "url"}}` — `url` is the scene's page on the
provider's website.

Semantics the provider must honor:

- **Versions are immutable.** A publish appends version N+1; re-publishing the
  same `name` from the same account updates that scene, a new name creates a
  new one. Bytes under a published version never change.
- **Private by default.** A scene is visible only to its owning account until
  made public (on the provider's website, or by an explicit `visibility`).
- **Moderation.** Providers can *pull* a scene: it disappears from the index,
  downloads answer `410`, and republishing over it is rejected
  (`403 scene_pulled`). Structural validation at publish may reject
  `invalid_zip`, `missing_template_json`, `missing_scenes`,
  `413 scene_too_large`, or quota errors (`403 scene_quota_exceeded` /
  `storage_quota_exceeded`). Content moderation may reject
  `422 content_rejected {categories}` (name and description classified
  before anything is stored, the preview image too when the scene is or
  becomes public) or answer `503
  moderation_unavailable` when the provider's moderation backend is down —
  retry later, the publish was not accepted. Abuse controls may answer `403
  store_banned` (account-level publish ban) or `429
  daily_scene_limit_exceeded`. The ban is asked by every door, not this one
  alone (`src/lib/store-ban.ts`): a banned account makes no new scene
  (publish, upload, create, fork), changes nothing that is public (no new
  version, listing or image, and nothing goes public), and its public scenes
  are in no listing; making a scene private and working on one's own
  private scenes stay open.
- **Photos share links stay private.** A scene holding a Photos album share
  link (docs/photos.md, "Share links") cannot be public: such a publish
  answers `400 scene_contains_photo_link` (with a `detail` sentence). A
  private one is accepted, and the scene loses its sharing link.

## The FrameOS-side API

Both the backend (FastAPI, login-gated) and the frame's on-device admin server
(Nim, admin-session-gated) expose the same five endpoints, driven by the
shared settings UI:

```http
GET  /api/cloud/status      # current state, see shape below
POST /api/cloud/provider    # {"provider_url": "…"} — only while disconnected
POST /api/cloud/connect     # optional {"provider_url", "scopes"} — starts the device flow
POST /api/cloud/poll        # one poll step; the UI calls this on the advertised interval
POST /api/cloud/disconnect  # best-effort cloud unlink + local reset
```

Login, backup, and store endpoints (login endpoints are open — the user is not
logged in yet; the rest are login-gated; `/setup/*` only answer while no local
user exists):

```http
GET  /api/cloud/login/options     # {"available", "provider_url", "local_login_enabled", "setup_mode"}
POST /api/cloud/login/start       # {"next"?} → {"authorization_url"}
GET  /api/cloud/login/callback    # ?code&state → session cookie + redirect
POST /api/cloud/identity/link     # logged-in handoff that links the identity instead
POST /api/cloud/identity/unlink
POST /api/cloud/local-fallback    # {"enabled": bool} — turn the admin password off in favour of cloud login
POST /api/cloud/features          # {"scopes": […]} — change enabled features in place
POST /api/cloud/features/cancel   # forget a pending feature-change approval
GET|POST /api/cloud/setup/{status,provider,connect,poll,disconnect}
GET  /api/cloud/backups           # proxied list from the provider
POST /api/cloud/backups/templates # {"template_id"} — push one template
POST /api/cloud/backups/frames    # {"frame_id"} — push one frame
POST /api/cloud/backups/restore   # {"backup_id", "project_id"}
GET  /api/backup/export           # local tar.gz of everything (no cloud needed)
POST /api/cloud/store/publish     # {"template_id"} or {"name", "scenes", "from_frame_id"?,
                                  #  "image_scene_id"?}; "visibility"? — save a scene to the private cloud
GET  /api/cloud/store/drive       # "Private cloud scenes" listing (proxied, image URLs rewritten)
GET  /api/cloud/store/drive/image/{sceneId}   # preview image proxy (attaches the link token)
```

The frame's own admin server adds two switches that a backend has no use for
(admin-session-gated, `frameos/src/frameos/server/routes/cloud_api_routes.nim`):

```http
POST /api/cloud/managed      # {"enabled": bool} — hand this frame to cloud management, or take it back
POST /api/cloud/cloud-login  # {"enabled": bool} — offer "Sign in with FrameOS Cloud" on this frame's login page
POST /api/cloud/telemetry    # {"enabled": bool} — ship logs and metrics over the management socket
```

All three act on grants the link already carries and never ask the provider
for more: `/managed` refuses with 409 unless the link holds `frame:managed`
(and no self-hosted backend owns the frame), `/cloud-login` unless it holds
`auth:login`, `/telemetry` unless it holds `telemetry:logs` or
`telemetry:metrics` (the admin page asks for both when it starts a link that
also asks for `frame:managed`; the cloud's per-frame "Logs and metrics" switch
grants them to an older link). Turning `/managed` on runs flow B of docs/cloud-frames.md over
the existing link token; the provider keys the frame on the linked client, so
switching off and on again re-registers the SAME frame rather than making a
second one. Turning it off is purely local: the frame stops answering the
management socket and the account keeps the (now offline) frame.

`/telemetry` is local in both directions too: the status payload's
`telemetry_available` says whether the grant is there and `telemetry_enabled`
whether the switch is on (the default). Off drops the telemetry scopes from
what the hub session gates its push loops on (`effectiveLinkScopes`), and the
link-generation watch applies it without a reconnect. Logs and metrics only
travel while the frame is managed from the provider: the management socket is
what carries them.

`/cloud-login` is local in both directions — the `auth:login` grant stays on
the link either way. Off means `GET /api/cloud/login/options` stops offering
the button AND `POST /api/cloud/login/start` refuses with 403, and the admin
password comes back (see `local_fallback_enabled` below), so the two login
switches can never both end up closed.

`GET /api/cloud/status` shape (mirrored by `CloudStatus` in
`frontend/src/types.tsx`):

```json
{
  "enabled": true,
  "provider_url": "https://cloud.frameos.net",
  "default_provider_url": "https://cloud.frameos.net",
  "status": "disconnected | connecting | connected",
  "can_edit_provider": true,
  "poll_error": null,
  "connection": { "user_code": "…", "verification_uri": "…", "verification_uri_complete": "…", "expires_at": "…", "interval_seconds": 5 },
  "link": { "linked_client_id": "…", "scopes": ["…"], "account_id": "…", "account_email": "…", "connected_at": "…", "last_inventory_sync_at": "…" },
  "local_fallback_enabled": true
}
```

A frame's own admin server adds, for the two switches above: `mode`
(`"managed"` once enrolled, absent while merely linked), `backend_managed`,
`managed_available`, `managed_enroll_error`, `cloud_login_available` (the
`auth:login` grant) and `cloud_login_enabled` (the switch). The settings box
reads the first pair to say, in words, whether the cloud can drive this frame
— a link that is live but not managed used to render as nothing but
"Connected".

`connection` is set only while `connecting`; `link` only while `connected`.
The access token itself is never included. On the backend an API token reads
the same status with `user_code`, `verification_uri` and
`verification_uri_complete` null, in `connection` and in a pending `upgrade`
alike: the code is the whole approval, and approving a link is the browser
session's, as starting one is.

`local_fallback_enabled` is the **effective** answer, not the stored flag:
turning the admin password off only means anything while cloud login can take
over, so both sides report — and enforce — `true` again the moment the link
drops or `auth:login` goes away. Turning it off therefore needs a connected
link with `auth:login` and a provider round trip that proves the token still
works; turning it back on needs nothing but an admin session. Nothing about
the state of the cloud can leave an install or a frame with no way in.

## Running your own provider

Implement the five `{provider}` endpoints above (device start/poll +
inventory/grants/rotate-token/unlink) with these behaviors:

- device codes: single-use, hashed at rest, short expiry (~10 min), poll rate
  limiting with `authorization_pending`;
- user codes: short, human-typable, approval requires an authenticated user
  session on your site and must display the requested scopes;
- tokens: opaque bearer secrets, hashed at rest, revocable per link, with a
  rotation endpoint that keeps a short grace window for the previous token;
- scopes: enforce on every request; drop unknown requested scopes.

Then point `FRAMEOS_CLOUD_URL` (or the settings UI) at your origin. Later
services (asset backup, remote access relay, telemetry) will extend this
document as they are implemented; the scope table above reserves their names.
