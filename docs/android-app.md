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

It does what the iOS app does, on both planes. What is left before it is on
Google Play is the signing keys and the listing (`docs/android-play.md`
"Before the first upload"); a release attaches no app APK until the keys are
set.

## Frames

The frames list (`FramesScreen.kt`) and a frame's page (`FrameScreen.kt`,
its state `FrameModel.kt`) are the iOS app's, word for word, and decide
nothing of their own: the groups, the status words, the deploy bar, what a
frame can update to and the update's words are the kit's contracts, pinned
to the SPA by the corpora. What the screens share is `AppModel.kt`: the
account's frames, the releases, the notices and the cloud's "Confirm it is
you".

- **Live while in front.** The plane's socket (`liveUpdates`) runs from the
  activity's start to its stop (`LifecycleStartEffect`), with the list polled
  every 15 s while it is down and every minute while it is up, as the SPA
  and the iOS app do. A frame row patch is merged by id; a `render:done`
  moves the frame's picture.
- **An action outlives its page.** It runs in `AppModel`'s scope, so leaving
  the page does not cancel a Reboot half sent; its tile spins until it ends.
- **Confirm it is you** (the cloud's sudo mode: deleting a frame, confirming
  one) is a sheet with the code or the password, or the web's sign-in for an
  account with neither. The web's way back adopts the fresh session
  (`Accounts.adopt`): the old client is retired before its session is ended,
  so its answer writes nothing over the new one (the iOS app's #1344, held
  by the kit's `AccountsTest`).
- **Navigation** is Navigation 3: a back stack of `Screen`s, saved as text,
  each page's model dropped with the page.
- **Add frame** (`AddFrameScreens.kt`, `docs/mobile-apps.md` of that name) is
  pages of that stack: the new frame's page opens in place of them, so Back is
  the list, and nowhere when they were left meanwhile.

## A frame's pages

Every sheet and pushed view of the iOS app's frame page is a page here, on
the one back stack (`Navigation.kt`): a scene (`SceneScreen.kt`, the iOS
app's SceneSheet: its form, Activate or Apply, the layout it wears, Update,
the API keys, Start on boot, Remove), a layout and its settings and the
starters (`LayoutScreens.kt`), Settings with Local network access and Voice
chat (`FrameSettingsScreen.kt`), Schedule, Button actions, Files and a file
(`FilesScreen.kt`), Logs and Metrics (`LogsScreen.kt`), and Add scene
(`CatalogScreen.kt`). The words are the iOS app's.

- **One model for a frame's pages.** The frame page, a scene's, a layout's
  and the rest read and change one `FrameModel`, kept by the app's model for
  as long as a page of that frame is on the stack (`FrameModelStores`): Apply
  on a scene's page is on the frame page's list when Back comes. A page's own
  state (a form's edits, a folder's listing) is the page's, dropped with it,
  kept through a turn of the phone (`rememberPageState`, a page's model).
  Those models are the shown account's (`ModelStores`): Navigation 3 keeps a
  page's models until the page is closed, and showing another account closes
  none, so in one store another account's frame 1 opened the first one's.
- **A form is the scene's fields as the SPA reads them** (`SceneForm`, the
  scene form corpus): the same field editors draw a scene's settings, a
  layout's and the values a button press shows a scene with (`Fields.kt`).
  A color is picked by hue, saturation and brightness, or typed.
- **A cover goes with the account's credentials to the plane alone**
  (`catalogImage`): a catalog names any address, and another port or plain
  http on the same host is no longer the plane.
- **Files are shared through the app's cache** (`FileProvider`, one file at a
  time) and uploaded from the system's file picker or its photo picker; a
  photo the planes refuse (HEIC) goes as a JPEG of the same picture.
- **Logs and metrics follow the socket** while their page is open
  (`AppModel.liveEvents`); the log keeps its newest line in view unless it was
  scrolled up to read.
- **The battery sheet is a sheet, not a page** (`BatterySheet.kt`, the iOS
  app's `BatterySheet`, the web's battery popover): the charge on a frame's
  status line opens it over the list or the frame page, and its links (Open
  metrics, Power settings, Render on the server) close it and open their page
  on the stack. Its chart is drawn on a `Canvas` as the web's SVG is; what it
  says is the kit's `BatteryModel`.

## The tabs

Frames, Scenes, Photos, AI and Settings, as the iOS app has them: a bar
under the pages on a phone, out of the way while the keyboard is up, and a
rail beside them from 600 dp (`TabBar.kt`). Each tab keeps its own back
stack and what its pages hold while another shows; the tab showing, pressed
again, goes back to its first page, and Back on another tab's first page is
the frames, as on every Android app with tabs. The stacks are saved as text
(`Tabs`), so they outlive Android ending the app.

- **Scenes** is the store without a frame: the install asks which one.
- **Photos** (`PhotosScreen.kt`) is the library on both planes: albums and
  photos, a long press for Play on a frame, Share links, Rename, Move and
  Delete, a photo large with its Info (what its file says, and taking the
  location or everything out when the owner asks). Uploads run in the app's
  scope and go as picked, HEIC as a JPEG ("What differs from iOS").
- **AI** (`ChatScreen.kt`) is the conversations and the chat: the same agent
  loop and events as the web's chat boxes, asked once before the first
  message what it sends where (kept in the app's preferences). A turn runs
  in the app's scope, so leaving the page does not cut it; a proposal to
  install is a card to approve. A frame's page has Generate scene and Ask AI
  about this frame, and Add scene has Generate scene, as on iOS.
- **Settings** (`SettingsScreen.kt`) is the accounts, this account (its
  plan and quotas, the API keys scenes may be granted, the web workspace,
  Delete account) and about. Deleting the cloud account asks for the
  password, or confirms it is you for one without, and then forgets the
  account here (`AppModel.deleteAccount`, `Accounts.deleted`): Google Play
  wants it in the app. No plan or billing link.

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
  (`docs/photos.md`), but for HEIC and the other formats the planes refuse,
  which go as a JPEG of the same picture, as on iOS. Keeping the location
  would take access to the whole library.

## Checks

`./gradlew :kit:test` replays the corpora and runs the account book;
`:app:testDebugUnitTest` the sign-in screen's, the app's and a frame's pages'
models against a stand-in plane (Activate with values, the layouts, Remove,
Start on boot, the files, the live log, where a cover's credentials go, a
chat's turn, an album, deleting the account through "Confirm it is you",
the tabs' back stacks saved and read);
`:app:assembleDebug` and `:app:lintDebug` build the app and lint it, warnings
as errors. On a device (`bin/ui-test`): the app opens, the encrypted store,
and a backend through the screens: signing in, its frame on the list, the
frame's page, a scene's page and Activate with a value, Settings, Files and
Logs, the Scenes and AI tabs, and the accounts in Settings; and Add frame on
each plane (`AddFrameTest`). With
`FRAMEOS_UITEST_BACKEND` it also runs the tour (`TourTest`, the iOS app's
TourUITests): every screen against a real backend, a picture of each in
`android/shots/tour/`, a scene installed from the store on the way. The
**Android app** workflow (`.github/workflows/android.yml`) runs them on every
change to `android/`, a corpus, a contract or an SPA file the kit's tests
read, the tour on Android 16 against `ios/bin/test-backend` (its pictures the
`android-tour-screenshots` artifact).
