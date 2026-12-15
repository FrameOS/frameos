# The Android app

`android/` is the native Android app (Kotlin and Jetpack Compose, Android 8
and up) for both control planes: the iOS app's twin. What the two apps do,
which routes they call and how they stay in step with the workspace is in
**`docs/mobile-apps.md`**: read that first. This page has what is the Android
app's alone. Building and running it is in `android/README.md`.

It is named **FrameOS**, id `net.frameos.app`. **FrameOS Frame**
(`net.frameos.frame`, `android-frame/`, `docs/android-frame.md`) is another
app with another job: it makes an Android device a frame. They share no code
and no signing key.

## Where it stands

1. The project, the kit with every corpus passing, CI. **Done.**
2. Sign-in and accounts on both planes ("Signing in", below). **Done.**
3. Frames: the list, a frame's page, live updates, FrameOS updates.
4. Scenes, layouts, frame settings, logs and files.
5. Photos, the AI chat, the app's settings, deleting an account.
6. A tour that photographs every screen, the Play listing, a release job.

Until 3 a signed-in app shows its accounts: which one is shown, the others,
adding and signing out.

## Signing in

The iOS app's screen, word for word (`SignInScreen.kt`, its state
`SignInModel.kt`): FrameOS Cloud with a password and, when the account has
one, the code of its second factor; or a self-hosted backend's address, which
offers to make the first account of a backend that has none, and says when
the address sends the password in the clear beyond the local network.

**Google, Apple and passkeys** are the cloud's web sign-in in the browser's
**Auth Tab** (Chrome 137 and later; a Custom Tab in other browsers), handed to
the app as a session of its own (`cloud/docs/auth.md` "Signing in to the
app"). The way back is the cloud's own **App Link**,
`https://cloud.frameos.net/api/auth/app/signed-in`, never `frameos://`: any
app can claim a scheme, and Android hands an App Link only to the app the
cloud names in its `/.well-known/assetlinks.json` (the certificates in
`FRAMEOS_ANDROID_APP_CERT_SHA256`, `cloud/docs/deployment.md`). So:

- the release build offers the web sign-in on `cloud.frameos.net` alone
  (`APP_LINK_HOST` in `app/build.gradle.kts`, which the manifest's filter
  reads too), and a password everywhere else;
- a development build also comes back through `frameos://sign-in`
  (`src/debug/AndroidManifest.xml`), for a cloud on a laptop;
- until the cloud names the app's signing certificate, Android refuses the
  App Link and the app says to sign in with a password.

A web sign-in in flight survives Android ending the app while the browser
shows: its verifier is in the screen's saved state. Credentials are encrypted
with a key of the Android Keystore that never leaves the phone
(`SecretStore`); the account list is plain preferences. Neither is backed up.

## Where things are

- **`kit`** is everything that is not a screen: the two planes' client
  (`core`, whose `ApiClient` is the app's `apiFetch`), the readers of the
  repo's contracts (`contracts`), the models, and one file of services per
  area of the workspace (`services`). It is plain Kotlin with no Android in
  it, so it builds and tests in seconds on any machine. It is compiled
  against Java 8's library, all of which Android 8 has: a newer call fails to
  compile instead of crashing an old phone.
- **`app`** is the screens, and what only a phone has: the encrypted store
  for credentials, the browser's sign-in tab, the photo picker.
- The contracts' tables are JSON files in the kit, written by the generators
  that write the Swift ones. The layout starters are the iOS app's file,
  packed by the build (`kit/build.gradle.kts`): 1.2 MB is kept once.
- JSON is `JsonValue`, not data classes: scene fields, states and settings
  are the planes' and the scenes' to define, so what the app does not know it
  sends back as it came. An absent key and a JSON `null` are two values
  ("keep", "clear").

## What differs from iOS

- **Apple and Google sign-in** both go through the cloud's web sign-in
  (`CloudWebSignIn`); there is no native Apple button to have.
- **The way back from it is an App Link**, not `frameos://` ("Signing in",
  above).
- **Plain http and the owner's own certificates** are allowed for a
  self-hosted backend, by `network_security_config.xml`: Android refuses both
  unless an app says so. `frameos.net` is https with a public certificate,
  whatever is installed on the phone.
- **The local network** asks for a permission from `targetSdk` 37 on
  (`ACCESS_LOCAL_NETWORK`). The app targets 36; the sign-in to a backend at
  home asks for it when it moves.
- **Photos lose their location** before the app gets them: Android's photo
  picker takes it out. Uploads are otherwise stored as picked
  (`docs/photos.md`). Keeping it would take access to the whole library.
- **Reporting what the AI wrote**: Google Play wants it in the app.

## Checks

`./gradlew :kit:test` replays the corpora and runs the account book;
`:app:testDebugUnitTest` the sign-in screen's model against a stand-in plane;
`:app:assembleDebug` and `:app:lintDebug` build the app and lint it, warnings
as errors. On a device (`bin/ui-test`): the app opens, the encrypted store,
and a whole sign-in to a backend through the screen. The **Android
app** workflow (`.github/workflows/android.yml`) runs them on every change to
`android/`, a corpus, a contract or an SPA file the kit's tests read.
