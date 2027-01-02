# The phone apps

Two native apps, for both control planes: **iOS** (`ios/`, SwiftUI,
`docs/ios-app.md`) and **Android** (`android/`, Kotlin and Compose,
`docs/android-app.md`). They do the same things. Each signs in to **FrameOS
Cloud** by default and, below that, to a **self-hosted backend**, and keeps
several accounts side by side. It does on a phone what the workspace does,
without the diagram editor: no node graphs, no code, no app editing. (The
Android **frame**, `android-frame/`, is another app: it makes an Android
device a frame.)

The apps are clients of the same HTTP API as the shared SPA (`frontend/src`)
on the backend and on the cloud. The rule that keeps them in step is the
repo's rule for every other copy: **one source, many readers.** An app calls
the routes the SPA calls, reads the tables the SPA reads, and the logic the
SPA decides in shared code is either generated for it or pinned to the SPA by
a corpus they all replay. A change that one side does not follow turns a test
red, on the side that did not follow.

What is here holds for both. What one app has alone is in its own doc.

## How the apps stay in step

The ports have one name on both sides: `ios/FrameOSKit/Sources/FrameOSKit/`
`Core`, `Contracts` and `Services` are `android/kit`'s `core`, `contracts` and
`services`, and a Swift file named below is a Kotlin file of that name unless
it says otherwise.

| What | Source of truth | How the apps read it | Pinned by |
| --- | --- | --- | --- |
| Which paths a backend scopes to a project | `isProjectScopedApiPath` (`frontend/src/utils/projectApi.ts`) | `ApiPaths.isProjectScoped` (`Core/APIClient.swift`, `core/ApiPaths.kt`) | `docs/api-path-fixtures.json` |
| The deploy bar (stages, labels, stale rules) | `docs/deploy-progress-contract.json` | generated (`DeployProgressContract.gen.swift`, `deploy-progress-contract.json`), read by `Contracts/DeployProgress` (the SPA's `frameDeployProgress`) | `generate_deploy_progress_contract.py --check` (backend suite); the `stale` and `percent` sections of `docs/deploy-progress-fixtures.json`; `docs/frame-status-fixtures.json` |
| A frame's status word, the line under its name, the firmware word | `frontend/src/decorators/frame.tsx` | `Contracts/FrameStatus`, `FrameTime` | `docs/frame-status-fixtures.json` |
| The frames list's order: Active, Inactive, Archived, each by name (also the frame pickers) | `groupFramesByStatus` (`scenes/workspace/frameStatusGroups.ts`), `frameIsActive` | `Contracts/FrameGroups`, `FrameStatus.isActive` | the `groups` section and `expect.active` of `docs/frame-status-fixtures.json` |
| The store's shelves and their order | `frontend/src/utils/storeCategories.ts` (checked against the cloud's `categories.ts`) | `Contracts/StoreCategories` | `StoreCategoryTests`, `StoreCategoriesTest`: both read the SPA's file |
| Which settings a cloud frame takes, and which verbs its profile serves (`linux`, `esp32`, `pico`: a cloud Pico takes ten settings and no update, no schedule, no files) | `docs/cloud-frames-contract.json` | generated (`CloudFramesContract.gen.swift`, `cloud-frames-contract.json`), read by `Contracts/CloudSettingsContract` (`takes(key, frame)`, `serves(verb, frame)`; the SPA's `cloudFrameSettings.ts`, `workspaceSurfaces.ts`) | `generate_cloud_contract.py --check` |
| A scene's settings form (the implicit refresh interval, `showIf`) | `frontend/src/utils/refreshInterval.ts`, `showIf.ts` | `Contracts/SceneFields.swift`, `contracts/SceneForm.kt` | `docs/scene-form-fixtures.json` |
| "Button actions" rows and the rules they write | `frontend/src/utils/frameEventMap.ts` | `Contracts/ButtonBindings` | `docs/button-map-fixtures.json` |
| Layout starters | `frontend/src/generated/layoutStarters.ts` | `ios/…/Generated/LayoutStarters.json`, the same script writes both (`frontend/scripts/generateLayoutStarters.mjs`); the Android build packs the iOS app's file | `LayoutTests`, `SceneLayoutsTest` check it against `repo/scenes/samples` |
| What scenes wear (`layout: {sceneId, state?}`), one for every scene | `frontend/src/utils/sceneLayouts.ts` | `SceneLayouts` (`Contracts/LayoutStarters.swift`, `contracts/SceneLayouts.kt`) | the same two; `LayoutRoundTrip` on both planes |
| A typed backend address | `docs/server-address-fixtures.json` | `Contracts/ServerAddress` | the same corpus |
| What Add frame sends and takes: an adoption's address, port and code (pasted from the frame's QR code too), the address a new frame reaches its backend at, which frame of the list is the one just linked, a virtual frame's sizes and colors | `scenes/frames/adoptFrame.ts`, `defaultNewFrameServerHost` (`utils/backendAddress.ts`), `virtualColorModes` (`devices.ts`), the cloud's `findEnrolledFrame` (`enrollmentWatch.ts`) and `sizeChoices` (`VirtualFrameForm.tsx`) | `Contracts/AddFrame`, `ServerAddress` | `docs/add-frame-fixtures.json` |
| Where "Render scenes" is offered, and what it shows (and whether the battery sheet offers it: its `couldRenderOnServer` section) | `frontend/src/utils/renderOnServer.ts` | `Contracts/RenderOnServer` | `docs/render-on-server-fixtures.json` |
| The battery sheet (the charge on a frame's status line, tapped): misreads dropped, the discharge since the last charge, the stretch of it at the pace the frame keeps now (`settledPace`), the wakes and their cadence, the drain, the forecast at each wake interval, rendering on the server's gain, and their words; and the charge itself where the row has none (a backend's: the newest reading, `newestPercent`) | `frontend/src/utils/batteryForecast.ts`, `batteryMisreads.ts` (the SPA's battery popover, `FrameBatteryPopover.tsx`; the newest reading is `batteryMisreads.ts`'s `latestBatteryPercentWithFallback`) | `Contracts/BatteryForecast` (`BatteryModel`); the history is `metrics/recent`, two weeks | `docs/battery-fixtures.json`, written by the SPA's own functions (`pnpm battery:fixtures` in `cloud/apps/auth-web`) |
| What an update installs first: a required upgrade stop (docs/upgrade-stops.md), and the sentence before Update | `frontend/src/utils/upgradeStops.ts` | `Contracts/UpgradeStops` (the table is the listing's `upgrade_stops`) | `docs/upgrade-stops-fixtures.json` (its `notice` cases are the sentence) |
| Which request updates a frame, whether one is waiting or on its way, what "Update all" asks | `fleetUpdateVerbForFrame`, `fleetUpdateInFlight`, `updateAllTitle` (`scenes/workspace/fleetUpdateLogic.ts`), `pendingFrameosUpgrade` (`scenes/frame/frameLogic.ts`) | `Contracts/FrameUpdate` | `docs/frame-update-fixtures.json` |
| The words for queued commands | `commandLabels` in `framePendingCommandsLogic.ts` | `PendingCommand.labels` | `PendingCommandLabelTests`, `ServicesTest`: both read the SPA's file |
| Which boards have a microphone | `EMBEDDED_HARDWARE_PRESETS` (the backend) | `Microphone` (`Services/SettingsService.swift`, `services/Voice.kt`) | `test_microphone_presets.py` (backend suite) reads every copy |
| Installing scenes and albums on a backend (fresh ids, references rewritten) | the backend's `duplicate_scenes` and its MCP tools | `frame_scene_install`, `photo_album_install` over `POST /api/mcp` | the backend's own tests: the apps add no copy |

The SPA runs the corpora in `cloud/apps/auth-web/src/test/shared-spa/`
(`*-fixtures.test.ts`), the iOS app in `ios/FrameOSKit/Tests/`, the Android
app in `android/kit/src/test/`; all read the files in `docs/` directly. The
**iOS app** and **Android app** workflows (`.github/workflows/ios.yml`,
`android.yml`) run an app's side whenever a corpus, a contract or the app
changes.

Both apps also run against real planes, signed in, when one is named:
`BackendIntegrationTests` / `BackendIntegrationTest` walks the backend path
end to end (`ios/bin/test-backend` starts a throwaway one with a user for
it), `CloudIntegrationTests` / `CloudIntegrationTest` the same on a cloud you
may write to, and the `CloudProbe` tests check a cloud read-only. The apps'
READMEs have the recipes.

## Every action and its route

`B` is the self-hosted backend (paths written canonical, sent as
`/api/projects/{p}/...`), `C` FrameOS Cloud. Where the planes differ an app
branches in one place (its services), the way the SPA does, and the comment
there names the SPA file.

| Action | B | C |
| --- | --- | --- |
| Sign in | `POST /api/login` (form), then a year-long API token (`POST /api/user/api_tokens`, revoked at sign-out) | `POST /api/auth/login`, `POST /api/auth/second-factor/code`; the session cookie; `Origin` on every write |
| Google, passkeys, and on Android Apple (the web's sign-in) | (none: a backend signs in with its own password) | the system's sign-in sheet (iOS) or the browser's Auth Tab (Android, `&return=link`: back through the cloud's App Link, never `frameos://`) on `GET /api/auth/app/authorize` (PKCE), then `POST /api/auth/app/token {code, code_verifier}`: a session of the app's own (`cloud/docs/auth.md` "Signing in to the app") |
| Sign in with Apple, on iOS | (none: cloud only, like Google) | the system's Apple sheet, then `POST /api/auth/apple/native {identity_token, authorization_code, nonce}`; `409 link_required {methods, other_ways}` proves the matched account once: its password (`POST /api/auth/link {password}`), or a sign-in to it in the system sign-in sheet (`/api/auth/app/authorize?reauth=1`, the code traded on the client holding the pending cookie) and then `POST /api/auth/link {}` (`cloud/docs/auth.md` "Account Merging") |
| Sign out | `DELETE /api/user/api_tokens/{id}`, `POST /api/logout` | `POST /api/auth/logout` |
| Frames | `GET /api/frames`, `GET /api/frames/{id}` | the same |
| Link a frame that runs, by its code | (none: adopted, below) | `GET /api/device/request?user_code=`, then `POST /api/device/authorize {user_code}` (asks for a recent sign-in) or `POST /api/device/deny`; the frame enrolls by itself |
| Adopt a frame that runs | `POST /api/frames/adopt` (its address, and the six-digit code it shows or a Pi's admin login) | (none: linked, above) |
| Make a virtual frame | `POST /api/frames/new` (`platform: "virtual"`), then its colors by `POST /api/frames/{id}` | `POST /api/frames/virtual` |
| Live updates | `/ws` (the `frameos_session` cookie from the login) | `/api/frames/updates` on the hub (the session cookie) |
| Picture | `GET /api/frames/{id}/image?t=-1` (cached) or `?t=<now>` (from the frame) | the same; PNG or, from an ESP32, BMP |
| Scene list | `frame.scenes` | `GET /api/frames/{id}/scenes`, then each row's `GET /api/store/scenes/{id}/scenes.json?version=` |
| Values of the scenes' fields | `GET /api/frames/{id}/states` | the same |
| Activate / Apply | `POST /api/frames/{id}/event/setCurrentScene {sceneId, state?}` | the same |
| Remove a scene | save `scenes` without it, then deploy | `POST /api/frames/{id}/scenes` without its row |
| Start on boot | `default` on that scene alone, saved, then deploy | (none: not offered for a cloud frame) |
| Update a scene | (on the web: the backend has no route for it) | `POST /api/frames/{id}/scenes/update` |
| Install a scene | MCP `frame_scene_install` (saved scene, catalog entry, or scenes; `settings_groups` grants a store scene the keys it declares), then `POST …/scene_images/{id}/copy` with the entry's cover (the SPA's `saveTemplateSceneImages`: the scene's picture until the frame draws it) | `POST /api/frames/{id}/scenes/add` (`settings_groups` the same way) |
| Catalog | `GET /api/templates`, `GET /api/repositories` | `GET /api/store/browse`, `GET /api/account/scenes` |
| Preview row | `GET`/`DELETE /api/frames/{id}/scene_preview` | `GET`/`DELETE /api/frames/{id}/scene-preview` |
| Render, restart, reboot | `POST …/event/render`, `…/restart`, `…/reboot` | the same |
| Screen on / off | `POST …/event/turnOn`, `…/turnOff` | the same |
| Update FrameOS / firmware | `POST …/embedded/firmware/ota` (ESP32), `POST …/device/upgrade` (a card it has no shell on), `POST …/deploy` (any other Linux frame) | `POST …/command {"type": "notify_update_available"}` |
| What there is to update to | the version the backend was built with (MCP `account_info`, `backend_version`) and `GET /api/frames/firmware` | `GET /api/frames/firmware` |
| Deploy | `POST …/fast_deploy` or `…/deploy` | (none: the cloud pushes as it saves) |
| Waiting for the frame | `GET`/`DELETE …/commands` | the same |
| Logs, metrics | `GET …/logs`, `…/metrics`, `POST …/event/metrics` | the same |
| The battery sheet's history | `GET …/metrics/recent?limit=1000&since=<two weeks ago>` (the SPA's `frameBatteryLogic`) | the same |
| A frame's charge on a backend (its row has no `last_metrics`) | `GET …/metrics/recent?limit=10`, once its status line shows and at most every five minutes, then the socket's `new_metrics` (the SPA's `frameMetricsPreviewLogic`) | the row's `last_metrics` |
| Settings | `POST /api/frames/{id} {key: value}` then deploy | `POST …/settings {settings}`, keys from the contract |
| Schedule | `schedule` in the same save | `POST …/schedule` |
| Button actions | `event_map` in the same save | the `event_map` setting |
| Layouts (docs/scene-layouts.md) | `layout` on each `frame.scenes` entry, a starter appended with a new id, saved, then deployed | the row's `layouts` by runtime scene id in `POST …/scenes` (left out = kept, `null` clears); a starter is a private scene first (`POST /api/account/scenes`), then a row |
| Voice chat switches | `device_config` (`voiceChangeSettings`, …) | `POST …/voice/permissions` |
| Rename, delete | `POST /api/frames/{id} {name}`, `DELETE /api/frames/{id}` | the same (delete asks for a recent sign-in: `reauth_required` → `POST /api/auth/reauth`, or the sheet with `reauth=1` for an account without a password or code) |
| Assets | `GET …/assets?folder=`, `GET …/asset?path=`, chunked `POST …/assets/upload`, form `POST …/assets/{mkdir,rename,delete}` | the same |
| Photos | `/api/photos/...` (`docs/photos.md`) | the same |
| Play an album | MCP `photo_album_install` | `POST /api/photos/scene`, `POST /api/account/scenes`, `POST …/scenes/add` |
| AI chat | `POST /api/ai/chat` (NDJSON, `editor: false`), `GET /api/ai/chats` | the same; a `proposal` is approved with `…/scenes/add` |
| API keys for scenes | `GET`/`POST /api/settings` | the same |
| Confirm a claimed frame | (none) | `POST /api/frames/{id}/confirm` |
| Scenes a frame brought with it | (none) | `GET`/`POST /api/frames/{id}/device-scenes` (`import` / `dismiss`) |
| Local network access | (none: a backend's frames have no block) | `POST …/lan_access/challenge`, then `POST …/lan_access {enabled, code}` |
| API keys and telemetry switches | (none) | `POST …/service-settings/enabled`, `POST …/telemetry/enabled` |

**Where the credentials go.** A backend's bearer and the cloud's cookies are
sent to the account's own origin alone: the same scheme, host and port
(`Account.isSameOrigin`). A catalog names any address for
a scene's picture; one on the same host but another port, or over plain http,
is fetched without them. And when a typed backend address is plain http to a
host that is not on the local network (`LocalNetwork`: the frames' rule for
an `http://` provider, plus the names a home network gives its hosts), the
sign-in screen says so under the field; how the address is read stays the
shared rule (`docs/server-address-fixtures.json`).

## Add frame

The plus on the frames list (and the button in the middle of an empty one)
opens what a phone can add, and no more:

- **Link a frame that already runs**, on the cloud: the eight characters the
  frame shows (its frame page → Managed by → Link to cloud,
  `docs/scene-settings.md` "Connecting the frame"), typed as they are read or
  pasted as the link of its QR code. The app shows what is waiting with that
  code before anything is approved, approves it, and opens the frame's page
  when it has joined (it looks at the list every few seconds while the page is
  open, like the web's Add frame).
- **Adopt a frame that already runs**, on a backend: the frame's address with
  the six-digit code it shows (Link to backend), or a Pi's admin login; and
  this backend's address as the frame sees it, which starts as the one new
  frames get. The form warns of one no frame can reach (`localhost`), as the
  web's does; the backend refuses it.
- **A virtual frame**, on both: its name and size (and on a backend its
  colors), then its link, to share or copy. The cloud's plan decides how many;
  its refusal is shown as it is, with no way to buy anything.

Each is a form that says its own refusal above its button. Anything that needs
a cable, a card or a shell is the web's.

## Updates

A frame that is behind has an **update** tag beside its name on the list and
an **Update available** section at the top of its own page: the version it
runs, the one waiting, a required release on the way, and the button. While
active frames are behind, **Update all** stands above the list, names what it
is about to do and asks them one after another. A frame that cannot be updated
from its control plane (a virtual or Android frame, a Pico, a 4 MB board) is
offered nothing. The releases are looked up once an hour. The web's Update all
also takes each frame's scene updates along, and first asks about every new
version that gains a permission or a service key (`fleetUpdateLogic.ts`,
`FleetUpdatePermissionModal.tsx`); the apps' updates FrameOS alone, because
they have no port of that check (`utils/sceneAccess.ts`) to ask by.

## What the apps leave to the web

Deliberately, so a phone does not grow a second editor:

- the diagram editor, code nodes, app sources, scene publishing;
- setting up a new frame (flashing, the SD card builder, SSH setup) and
  hardware wiring (drivers, pins, GPIO buttons, the network);
- per-photo color profiles (an app shows that one is set; the editor's
  preview is the web's `utils/assetColors/`);
- a backend's terminal, deploy plan, SD images and build caches.

Settings → "Open the web workspace" goes there.

## Words

The apps use the verbs of `docs/ui-vocabulary.md`: a scene is **installed**
and **pushed**, settings and FrameOS are **deployed**, a show-for-now is a
**preview** that is **discarded**, a newer version is an **update**, and
**Activate** turns into **Apply** on the scene showing. "Upgrade" is never
shown.

## Adding to an app

1. Find the route the SPA calls (`apiFetch` in the SPA file) and call the
   same one from a service: `ios/FrameOSKit/Sources/FrameOSKit/Services/`,
   `android/kit/src/main/kotlin/net/frameos/kit/services/`. A new plane
   difference is a branch there, with the SPA file named.
2. If the SPA decides something in shared code (a word, a rule, a
   threshold), do not copy it by hand: generate it from its contract, or add
   a corpus in `docs/` with a runner on every side (the existing
   `*-fixtures.test.ts`, `*FixtureTests.swift` and the kit's contract tests
   are the templates), or read the SPA's file in a test.
3. A change to what one app's kit does is a change to the other's: the two
   are ports of the same thing, and only the corpora notice when one is
   forgotten.
