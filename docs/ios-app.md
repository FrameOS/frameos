# The iOS app

`ios/` is a native app (SwiftUI, iOS 17 and up) for both control planes. It
signs in to **FrameOS Cloud** by default and, below that, to a **self-hosted
backend**, and keeps several accounts side by side. It does on a phone what
the workspace does, without the diagram editor: no node graphs, no code, no
app editing. Building and running it is in `ios/README.md`.

The app is a third client of the same HTTP API, next to the shared SPA
(`frontend/src`) on the backend and on the cloud. The rule that keeps it in
step is the repo's rule for every other copy: **one source, many readers.**
The app calls the routes the SPA calls, reads the tables the SPA reads, and
the logic the SPA decides in shared code is either generated for Swift or
pinned to the SPA by a corpus both replay. A change that one side does not
follow turns a test red, on the side that did not follow.

## How the app stays in step

| What | Source of truth | How the app reads it | Pinned by |
| --- | --- | --- | --- |
| Which paths a backend scopes to a project | `isProjectScopedApiPath` (`frontend/src/utils/projectApi.ts`) | `ApiPaths.isProjectScoped` (`ios/FrameOSKit/.../Core/APIClient.swift`) | `docs/api-path-fixtures.json` |
| The deploy bar (stages, labels, stale rules) | `docs/deploy-progress-contract.json` | generated `DeployProgressContract.gen.swift`, read by `Contracts/DeployProgress.swift` (the SPA's `frameDeployProgress`) | `generate_deploy_progress_contract.py --check` (backend suite); the `stale` and `percent` sections of `docs/deploy-progress-fixtures.json`; `docs/frame-status-fixtures.json` |
| A frame's status word, the line under its name, the firmware word | `frontend/src/decorators/frame.tsx` | `Contracts/FrameStatus.swift`, `FrameTime.swift` | `docs/frame-status-fixtures.json` |
| The frames list's order: Active, Inactive, Archived, each by name (also the frame pickers) | `groupFramesByStatus` (`scenes/workspace/frameStatusGroups.ts`), `frameIsActive` | `Contracts/FrameGroups.swift`, `FrameStatus.isActive` | the `groups` section and `expect.active` of `docs/frame-status-fixtures.json` |
| The store's shelves and their order | `frontend/src/utils/storeCategories.ts` (checked against the cloud's `categories.ts`) | `Contracts/StoreCategories.swift` | `StoreCategoryTests` reads the SPA's file |
| Which settings a cloud frame takes | `docs/cloud-frames-contract.json` | generated `CloudFramesContract.gen.swift`, read by `Contracts/CloudSettingsContract.swift` (the SPA's `cloudFrameSettings.ts`) | `generate_cloud_contract.py --check` |
| A scene's settings form (the implicit refresh interval, `showIf`) | `frontend/src/utils/refreshInterval.ts`, `showIf.ts` | `Contracts/SceneFields.swift` | `docs/scene-form-fixtures.json` |
| "Button actions" rows and the rules they write | `frontend/src/utils/frameEventMap.ts` | `Contracts/ButtonBindings.swift` | `docs/button-map-fixtures.json` |
| Layout starters | `frontend/src/generated/layoutStarters.ts` | `Generated/LayoutStarters.json`, the same script writes both (`frontend/scripts/generateLayoutStarters.mjs`) | `LayoutTests` checks it against `repo/scenes/samples` |
| What scenes wear (`layout: {sceneId, state?}`), one for every scene | `frontend/src/utils/sceneLayouts.ts` | `Contracts/LayoutStarters.swift` (`SceneLayouts`) | `LayoutTests`; `LayoutRoundTrip` on both planes |
| A typed backend address | `docs/server-address-fixtures.json` | `Contracts/ServerAddress.swift` | the same corpus (its fourth runner) |
| Where "Render scenes" is offered, and what it shows | `frontend/src/utils/renderOnServer.ts` | `Contracts/RenderOnServer.swift` | `docs/render-on-server-fixtures.json` |
| What an update installs first: a required upgrade stop (docs/upgrade-stops.md), and the sentence before Update | `frontend/src/utils/upgradeStops.ts` | `Contracts/UpgradeStops.swift` (the table is the listing's `upgrade_stops`) | `docs/upgrade-stops-fixtures.json` (its `notice` cases are the sentence) |
| Which request updates a frame, whether one is waiting or on its way, what "Update all" asks | `fleetUpdateVerbForFrame`, `fleetUpdateInFlight`, `updateAllTitle` (`scenes/workspace/fleetUpdateLogic.ts`), `pendingFrameosUpgrade` (`scenes/frame/frameLogic.ts`) | `Contracts/FrameUpdate.swift` | `docs/frame-update-fixtures.json` |
| The words for queued commands | `commandLabels` in `framePendingCommandsLogic.ts` | `PendingCommand.labels` | `PendingCommandLabelTests` reads the SPA's file |
| Installing scenes and albums on a backend (fresh ids, references rewritten) | the backend's `duplicate_scenes` and its MCP tools | `frame_scene_install`, `photo_album_install` over `POST /api/mcp` | the backend's own tests: the app adds no copy |

The SPA runs the corpora in `cloud/apps/auth-web/src/test/shared-spa/`
(`*-fixtures.test.ts`), the app in `ios/FrameOSKit/Tests/` (both read the
files in `docs/` directly). The **iOS app** workflow
(`.github/workflows/ios.yml`) runs the app's side whenever a corpus, a
contract, the SPA's command labels or `ios/` changes, builds the app for
the simulator and runs its UI tests there (the sign-in screen).

Against real planes (skipped unless an address is given, `ios/README.md`):

- `BackendIntegrationTests` walks the backend path end to end (sign-up or
  sign-in, the token, a frame, an install through the MCP, settings, photos,
  the socket, sign-out); `ios/bin/test-backend` starts a throwaway backend
  with a user and two virtual frames for it.
- `CloudIntegrationTests` does the same signed in to a cloud you may write
  to (a local dev server): a store scene installed, activated and removed
  on a frame, settings, schedule, photos, the live socket, sign-out.
  `CloudProbeTests` checks a cloud read-only (the sign-in's Origin and error
  shapes, the public store).
- The UI tests' tour (`TourUITests`, `ios/bin/ui-test`) taps through the
  whole app on a simulator against either plane and keeps a screenshot of
  every screen.

## Every action and its route

`B` is the self-hosted backend (paths written canonical, sent as
`/api/projects/{p}/...`), `C` FrameOS Cloud. Where the planes differ the app
branches in one place (`ios/FrameOSKit/Sources/FrameOSKit/Services/`), the
way the SPA does, and the comment there names the SPA file.

| Action | B | C |
| --- | --- | --- |
| Sign in | `POST /api/login` (form), then a year-long API token (`POST /api/user/api_tokens`, revoked at sign-out) | `POST /api/auth/login`, `POST /api/auth/second-factor/code`; the session cookie; `Origin` on every write |
| Google, passkeys (the web's sign-in) | (none: a backend signs in with its own password) | the system sign-in sheet on `GET /api/auth/app/authorize` (PKCE), then `POST /api/auth/app/token {code, code_verifier}`: a session of the app's own (`cloud/docs/auth.md` "Signing in to the app") |
| Sign in with Apple | (none: cloud only, like Google) | the system's Apple sheet, then `POST /api/auth/apple/native {identity_token, authorization_code, nonce}`; `409 link_required {methods, other_ways}` proves the matched account once: its password (`POST /api/auth/link {password}`), or a sign-in to it in the system sign-in sheet (`/api/auth/app/authorize?reauth=1`, the code traded on the client holding the pending cookie) and then `POST /api/auth/link {}` (`cloud/docs/auth.md` "Account Merging") |
| Sign out | `DELETE /api/user/api_tokens/{id}`, `POST /api/logout` | `POST /api/auth/logout` |
| Frames | `GET /api/frames`, `GET /api/frames/{id}` | the same |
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
(`Account.isSameOrigin`, `SameOriginTests`). A catalog names any address for
a scene's picture; one on the same host but another port, or over plain http,
is fetched without them. And when a typed backend address is plain http to a
host that is not on the local network (`LocalNetwork`: the frames' rule for
an `http://` provider, plus the names a home network gives its hosts), the
sign-in screen says so under the field; how the address is read stays the
shared rule (`docs/server-address-fixtures.json`).

App Store submission, TestFlight and the guidelines: `docs/ios-app-store.md`.

## Updates

A frame that is behind has an **update** tag beside its name on the list and
an **Update available** section at the top of its own page: the version it
runs, the one waiting, a required release on the way, and the button. While
active frames are behind, **Update all** stands above the list, names what it
is about to do and asks them one after another. A frame that cannot be updated
from its control plane (a virtual or Android frame, a Pico, a 4 MB board) is
offered nothing. The releases are looked up once an hour (`AppModel.loadReleases`).

## What the app leaves to the web

Deliberately, so a phone does not grow a second editor:

- the diagram editor, code nodes, app sources, scene publishing;
- adding a frame (flashing, the SD card builder, SSH setup, adoption) and
  hardware wiring (drivers, pins, GPIO buttons, the network);
- per-photo color profiles (the app shows that one is set; the editor's
  preview is the web's `utils/assetColors/`);
- a backend's terminal, deploy plan, SD images and build caches.

Settings → "Open the web workspace" goes there.

## On an iPad

One app for both, laid out by the width a screen gets
(`ios/FrameOSUI/Sources/FrameOSUI/Common/Layout.swift`), never by asking
what the device is: an iPad's Split View or sheet is a phone's width, a
phone on its side is a small iPad's, and the iPhone Duo is a phone folded
(its cover screen, 466 points) and a small iPad open (669 by 951).

- **Pictures** (a frame's, a scene's) go in a `FittedBox`: the box takes the
  width it is offered, the picture fits inside at its panel's shape, and a
  page caps the height. A portrait panel drawn at an iPad's full width was
  twice the screen's height. A grid gives every card one box shape (the
  frames' widest panel, 4:3 to 16:9), so a row of cards is one height.
- **Lists and forms** are `.readableWidth()`: rows at most 720 points wide,
  in the middle (the sign-in screen 540, the AI chat's messages 760). Logs
  keep the full width for their long lines.
- **From 600 points** (`ReadableWidth.wide`: an iPad but not its form
  sheets, the iPhone Duo open, a phone on its side, never a phone upright)
  the store is a grid of covers and the photo tiles are larger; the Add
  scene sheet is the larger "page" sheet where iOS has one.
- **The frame page** puts the picture, its status and the actions beside
  the list when it is that wide and wider than tall (any screen on its
  side); in one column the picture is at most 55% of the page's height.
- A photo opens over the whole screen.
- A sheet's one action stays on screen: an iPad's sheet is shorter than a
  phone's, and the store's install sheet had its Install button below the
  bottom (now pinned to it, the cover at most 220 points tall).

After changing a screen's layout, run the tour on an iPad and the iPhone
Duo too (`FRAMEOS_UITEST_DEVICE="iPad Pro 13-inch (M5)"`, `"iPhone Duo"`;
`ios/README.md`). The Duo simulator boots folded, on its cover screen, and
`simctl` cannot unfold it (powering a screen off or on does not). Its
cover screen draws the bar buttons, Back and the tabs in a rail down the
right edge, outside the navigation bar, and scrolls a sheet's bar away
with its content: the tour's `barButton`, `goBack`, `tapDone` and
`onScreen` (UITestSupport.swift) are for that.

## Words

The app uses the verbs of `docs/ui-vocabulary.md`: a scene is **installed**
and **pushed**, settings and FrameOS are **deployed**, a show-for-now is a
**preview** that is **discarded**, a newer version is an **update**, and
**Activate** turns into **Apply** on the scene showing. "Upgrade" is never
shown.

## Adding to the app

1. Find the route the SPA calls (`apiFetch` in the SPA file) and call the
   same one from a service in `ios/FrameOSKit/Sources/FrameOSKit/Services/`.
   A new plane difference is a branch there, with the SPA file named.
2. If the SPA decides something in shared code (a word, a rule, a
   threshold), do not copy it into Swift by hand: generate it from its
   contract, or add a corpus in `docs/` with a runner on both sides (the
   existing `*-fixtures.test.ts` and `*FixtureTests.swift` are the
   templates), or read the SPA's file in a test.
3. Screens live in `ios/FrameOSUI`, their state in an `@Observable` model
   next to them (the kea logic's place), the view a template.
4. `ios/bin/test` and `ios/bin/check-ui` run without Xcode; the **iOS app**
   workflow builds the app.
