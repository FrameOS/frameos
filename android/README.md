# FrameOS for Android

A native Android app (Kotlin, Jetpack Compose, Android 8 and up) for FrameOS
Cloud and self-hosted FrameOS backends. It does what the iOS app does on both
planes: the frames and a frame's pages, the store, Photos, the AI chat and the
app's settings. Every FrameOS release builds its APK and its Google Play
bundle, and ships them once the app's signing keys are set
(`docs/android-play.md`). What it does and how it stays in step with the web
workspace and the iOS app: `docs/android-app.md` and `docs/mobile-apps.md`.

Looking for the app that makes an Android device a **frame**? That is
`android-frame/`.

## Run it

Open this folder in Android Studio and press Run. Or, with a JDK (17 or
newer) and the Android SDK (`ANDROID_HOME`; Gradle fetches the platform and
build tools it misses, once you have accepted the SDK's licenses):

```sh
cd android
./gradlew :app:installDebug   # on the phone or emulator adb knows
./gradlew :app:assembleDebug  # app/build/outputs/apk/debug/app-debug.apk
```

The version is FrameOS's, read from `versions.json`.

## Layout

| | |
| --- | --- |
| `kit/` | everything that is not a screen, plain Kotlin: the two control planes' client (`core`), the contract readers (`contracts`), the models and the services (`services`, one file per area of the workspace) |
| `kit/src/main/resources/` | the generated tables (`frameos/tools/generate_*_contract.py` write them) |
| `kit/src/test/` | the runners of the repo's shared corpora (`docs/*-fixtures.json`) and the client's own tests |
| `app/` | the app: the screens |
| `store/` | the Play listing's icon and feature graphic (`docs/android-play.md`) |
| `gradle/libs.versions.toml` | every version it builds with |

## Tests

```sh
./gradlew :kit:test                          # the corpora, the contracts, the client: no phone, no emulator
./gradlew :app:lintDebug                     # Android's lint, warnings as errors
```

Against a real backend, `ios/bin/test-backend` starts a throwaway one from
this checkout (its own SQLite and Redis, port 8997, a first user; Ctrl-C
removes it all). Then, in another shell:

```sh
FRAMEOS_IT_BACKEND=http://127.0.0.1:8997 ./gradlew :kit:test --tests '*BackendIntegrationTest'
```

Against a cloud: read-only (a wrong-password sign-in, the public store), or
signed in, on a cloud you may write to (a local dev server, never production)
with an account without two-factor sign-in that has a frame:

```sh
FRAMEOS_IT_CLOUD=http://localhost:3000 ./gradlew :kit:test --tests '*CloudProbeTest'
FRAMEOS_IT_CLOUD=http://localhost:3000 FRAMEOS_IT_CLOUD_EMAIL=… FRAMEOS_IT_CLOUD_PASSWORD=… \
  ./gradlew :kit:test --tests '*CloudIntegrationTest'
```

Its web sign-in test comes back through the cloud's App Link;
`FRAMEOS_IT_CLOUD_SCHEME=1` tries `frameos://` instead.

On a device: `bin/ui-test` makes an emulator (it needs `/dev/kvm`), runs the
device tests, and with a backend named, the tour of every screen, a picture
of each in `shots/tour/` (the store's screenshots, `docs/android-play.md`):

```sh
ios/bin/test-backend                                               # one shell
FRAMEOS_UITEST_BACKEND=http://127.0.0.1:8997 android/bin/ui-test   # another
```

`FRAMEOS_UITEST_DEVICE=pixel_tablet` runs it all on a tablet.

A development build signs in to a cloud on your laptop (`http://10.0.2.2:3000`
from the emulator) with Google or a passkey too: it takes the web sign-in back
through `frameos://`, which a release does not (`docs/android-app.md`
"Signing in").

## Moving to a newer version of something

Versions are in `gradle/libs.versions.toml`. Gradle itself:
`./gradlew wrapper --gradle-version <v> --gradle-distribution-sha256-sum <sum>`,
the sum from https://gradle.org/release-checksums/, and the wrapper jar's own
sum, from the same page, in `.github/workflows/android.yml`.
