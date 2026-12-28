# FrameOS for iOS

A native SwiftUI app (iOS 17 and up, iPhone and iPad) for FrameOS Cloud and
self-hosted FrameOS backends. What it does, which routes it calls and how it
stays in step with the web workspace: `docs/mobile-apps.md`; what is the iOS
app's alone: `docs/ios-app.md`.

## Run it

You need Xcode and [XcodeGen](https://github.com/yonaskolb/XcodeGen):

```sh
brew install xcodegen
ios/bin/open          # generates FrameOS.xcodeproj from project.yml and opens it
```

Pick a simulator or your phone and run. To run on a phone, choose your team
under Signing & Capabilities (the bundle id is `net.frameos.app`; change it
if your team cannot use it).

The project file is generated and not committed: edit `project.yml`, never
the `.xcodeproj`.

## Layout

| | |
| --- | --- |
| `FrameOS/` | the app target: `FrameOSApp.swift` (the entry point) and the assets (icon, logo, accent color) |
| `FrameOSKit/` | a Swift package with no UI: the two control planes' clients (`Core/APIClient.swift` is the app's `apiFetch`), the models, the contract readers (`Contracts/`), the generated tables (`Generated/`, written by `frameos/tools/generate_*_contract.py`) and the services (`Services/`, one per area of the workspace) |
| `FrameOSKit/Tests/` | the runners of the repo's shared corpora (`docs/*-fixtures.json`) and the client's own tests |
| `FrameOSUI/` | a Swift package with the screens, one folder per tab; each screen's state is an `@Observable` model next to it |
| `project.yml` | the XcodeGen spec |
| `FrameOSUITests/` | the UI tests: the sign-in screen, Add frame on a plane of the test's own (`AddFrameUITests`), and a tour of the whole app against a backend |
| `project.yml` | the XcodeGen spec |
| `bin/` | `open`, `test`, `check-ui`, `ui-test`, `simulator` (the one the UI tests use), `test-backend` |

## Tests

```sh
ios/bin/test        # FrameOSKit's tests: the corpora, the contracts, the client
ios/bin/check-ui    # type-checks every screen for macOS
ios/bin/ui-test     # the UI tests on an iPhone simulator (needs Xcode)
```

`ios/bin/test` and `ios/bin/check-ui` need only the Command Line Tools. The
screens are written to compile for macOS too (`Common/Platform.swift` wraps
what is iOS-only), which is what makes `check-ui` possible.

Against a real backend, `ios/bin/test-backend` starts a throwaway one from
this checkout (its own SQLite and Redis, port 8997, a first user, two
virtual frames and a Pi with an update waiting; Ctrl-C removes it all). Then,
in another shell:

```sh
# The whole app, tapped through on a simulator, with a screenshot of every
# screen in ios/ui-test-shots/ (it installs a scene from the cloud store):
FRAMEOS_UITEST_BACKEND=http://127.0.0.1:8997 ios/bin/ui-test
# The services, without the screens:
FRAMEOS_IT_BACKEND=http://127.0.0.1:8997 ios/bin/test --filter BackendIntegrationTests
# A cloud, read-only (a wrong-password sign-in, the public store):
FRAMEOS_IT_CLOUD=http://localhost:3000 ios/bin/test --filter CloudProbeTests
```

Signed in to a cloud, on a cloud you may write to (a local dev server, never
production) and an account without two-factor sign-in that has a frame (a
virtual frame works when the hub runs; the install wants a store scene,
`scripts/import-store-scenes.mjs` fills a local store):

```sh
FRAMEOS_IT_CLOUD=http://localhost:3000 FRAMEOS_IT_CLOUD_EMAIL=… FRAMEOS_IT_CLOUD_PASSWORD=… \
  ios/bin/test --filter CloudIntegrationTests
FRAMEOS_UITEST_CLOUD=http://localhost:3000 FRAMEOS_UITEST_CLOUD_EMAIL=… FRAMEOS_UITEST_CLOUD_PASSWORD=… \
  ios/bin/ui-test
```

CI's **iOS app** workflow (`.github/workflows/ios.yml`) runs FrameOSKit's
tests, builds the app for the simulator and runs the UI tests without a
backend (the sign-in screen), on every change under `ios/` and to the corpora
and contracts it reads. The repository's own pull requests and pushes run on
the Mac mini's runners (`runs-on: mini`, a fresh macOS VM with Xcode per job):
FrameOSKit's tests, and the build and the UI tests as one job, a plain
`bin/ui-test` that boots the simulator while it builds; the image has that
simulator booted once already. Set the repository variable `IOS_RUNNER` to
`macos-15` to send those jobs to GitHub while the mini is away. Pull requests
from forks run on GitHub's macOS runners as three jobs side by side:
FrameOSKit's tests; the build, once, for testing (`bin/ui-test --build-only`),
uploaded as an artifact; and the UI tests, whose VM boots its simulator while
the build job compiles and then runs `bin/ui-test --without-building` on that
build (the `.xctestrun` in `DerivedData/Build/Products`, so no project is
needed there). The boot gets a VM of its own because on the three-core macOS
VM a first boot is minutes of CPU, and overlapping it with the build on one
VM made both slower by more than it saved.

GitHub has no Mac for a job now and then: after 15 minutes it is marked
cancelled and the run failed, with nothing tested. **iOS app, again**
(`ios-rerun.yml`, the rules in `.github/ci/rerun_unstarted_jobs.py`) runs those
jobs again after 5, 15 and 30 minutes, and never one that did run and failed.

## Signing in

- **FrameOS Cloud**: email and password, then the code from your
  authenticator when the account has two-factor sign-in. **Continue with
  Google** and **Use a passkey or another way** open the cloud's own sign-in
  page in the system's sign-in sheet; the cloud hands the app a session of
  its own through a one-time code bound to a secret only the app holds (PKCE),
  `cloud/docs/auth.md` "Signing in to the app". The session cookie is kept in
  the Keychain and slides like the web's (30 days idle). An action the cloud
  keeps for a recent sign-in (deleting a frame) asks for the password or code
  again, or, for an account without either (Google, passkeys), goes through
  the same sheet. Signing up and a password reset open the web.
- **Self-hosted backend**: its address (`frames.local:8989`,
  `https://frames.example.com`; read like every plane reads a typed address,
  `docs/server-address-fixtures.json`), email and password. A backend
  without an account yet offers to create the first one. The app keeps a
  year-long API token, named "FrameOS iOS app" on the backend's API tokens
  page, and revokes it at sign-out. A backend behind Home Assistant ingress
  cannot be reached by an app: use its own address.
