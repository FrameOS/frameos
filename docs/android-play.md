# The Android app on Google Play

How the app (`android/`, `docs/android-app.md`) gets to Google Play and onto
the release, and where it stands against Google Play's policies. The iOS
app's is `docs/ios-app-store.md`; the Android **frame** (`android-frame/`)
is another app with its own listing and keys (`docs/android-frame.md`).

## Against the policies

| Policy | What it asks | Where the app stands |
| --- | --- | --- |
| Account deletion (User Data) | An app where accounts can be made deletes them in the app, and a web page asks for it without the app | Settings → Delete account (`POST /api/account/delete`: the password, or "Confirm it is you" for an account without one, and the typed email); on the web, `https://cloud.frameos.net/legal/delete-account`, which loads without a sign-in, names the app and Raaven BV, shows both ways and says what is kept (`/account/security` alone is a sign-in form to a reviewer) |
| Data safety form | Say what is collected and shared, and why | Below ("Data safety") |
| Privacy policy | A link in the app and in Play Console | Settings → About → Privacy policy, Terms (`cloud.frameos.net/legal/…`) |
| AI-generated content | Users can report offensive AI output in the app, without leaving it | "Report" under each reply of the AI on FrameOS Cloud ("Reporting what the AI wrote", below). The chat asks before its first message what it sends to OpenAI |
| User-generated content | Report objectionable content, act on reports | Store scenes: "Report this scene" in the install sheet (`POST /api/store/scenes/{id}/report`, the cloud's report queue, `/admin/reports`) |
| Payments | Digital goods through Play's billing, or none | None sold: no plan, pricing or billing link in the app (the plan is shown, not sold) |
| Photo and video permissions | Only an app whose core use is the whole library may ask for it | No media permission: uploads come through the system's photo picker, which hands over only the photos picked |
| Permissions | Ask only for what is used | `INTERNET` alone. From `targetSdk` 37 a backend on the local network needs `ACCESS_LOCAL_NETWORK` (`docs/android-app.md` "What differs from iOS") |
| Target API level | New apps target a recent level | `targetSdk` 36 (Android 16) |
| Families | Not for children unless designed for them | Target audience 18 and over; not in Designed for Families |
| App access | Reviewers can sign in | A demo account in "App access" (below) |

### Reporting what the AI wrote

Google Play's AI-generated content policy wants a way, inside the app, to
report or flag what the AI made. Each reply in the chat has **Report** under
it, the replies that made a scene included: what is wrong with it, typed in
a dialog, goes to the cloud's queue in `/admin/reports` with the server's
copy of the reply (`docs/ai-chat.md` "Reporting a reply"). Not on a
self-hosted backend, whose AI runs on its owner's own key: the review's
account is a FrameOS Cloud one.

## Signing

Two keys, neither of them the Android frame's:

- **The app signing key** (`ANDROID_APP_KEYSTORE_BASE64`,
  `ANDROID_APP_KEYSTORE_PASS`, `ANDROID_APP_KEY_ALIAS`, default alias
  `frameos-app`): the release signs the APK it attaches with it
  (`github-release` in `docker-publish-multi.yml`), and the same key is
  handed to Play App Signing ("Use your own app signing key", Play's PEPK
  tool), so an APK from the release and Play's build install over each
  other and the cloud's App Link names one certificate. Its SHA-256 goes in
  `android/release-cert.sha256` (the release refuses an APK signed by
  another) and in the cloud's `FRAMEOS_ANDROID_APP_CERT_SHA256`
  (`cloud/docs/deployment.md` "The Android app's App Link"): until then the
  web sign-in cannot come back to the app.
- **The upload key** (`ANDROID_APP_UPLOAD_KEYSTORE_BASE64`,
  `ANDROID_APP_UPLOAD_KEYSTORE_PASS`, `ANDROID_APP_UPLOAD_KEY_ALIAS`, default
  `frameos-app-upload`): the release signs the App Bundle with it
  (`build-android-app-bundle`) and keeps it as a workflow artifact,
  `play-app-bundle-<version>`, for the owner to upload. Play resets an upload
  key on request; the app signing key it cannot.

Without the app signing key a release ships no app APK (rather than one no
later release could update); without the upload key the bundle is built and
not kept. A key is made once, kept offline, and stored as a repository
secret as base64 of a PKCS12 file. Both were made on 2026-12-16, so (the
upload key the same way, as `frameos-app-upload`):

```sh
keytool -genkeypair -storetype PKCS12 -keystore frameos-app.p12 -alias frameos-app \
  -keyalg RSA -keysize 4096 -validity 10000 -dname "CN=Raaven BV, O=Raaven BV, C=BE"
base64 < frameos-app.p12 | gh secret set ANDROID_APP_KEYSTORE_BASE64
gh secret set ANDROID_APP_KEYSTORE_PASS   # asks for it
keytool -list -v -keystore frameos-app.p12 -alias frameos-app | grep SHA256   # the certificate
```

The certificate is written two ways: `android/release-cert.sha256` as the
release compares it (64 hex digits, lower case, no colons), and the cloud's
`FRAMEOS_ANDROID_APP_CERT_SHA256` as `keytool` and Play Console print it
(upper case, with colons; anything else the cloud leaves out).

## Before the first upload (yours)

1. The Play developer account the app is published under: **Raaven**, an
   organization account, its identity verified on 2026-12-04. Its two phone
   numbers (the one Google calls, the one shown on Play) are to be verified
   by a code each, under Account details; until then **Create app** is grey
   (seen 2026-12-15). "Twelve testers for fourteen days" before production is
   for personal accounts, not this one.
2. In Play Console → Create app: name **FrameOS**, app, free; the package
   comes with the first bundle: `net.frameos.app`.
3. The two keys above, as repository secrets (done, 2026-12-16); the app
   signing key handed to Play App Signing at the first upload (Play makes one
   of its own unless told otherwise, and it can be changed only before the
   first rollout to open testing or production); its SHA-256 in
   `android/release-cert.sha256` (done) and in the cloud's
   `FRAMEOS_ANDROID_APP_CERT_SHA256`.

## A release

Every FrameOS release builds the app (`build-android-app`): its version is
the release's and its version code grows with it (`app/build.gradle.kts`).
The release attaches `frameos-<version>-app.apk`, signed with the app
signing key and with a `.minisig` like every asset, and the run keeps the
App Bundle for Play. Upload the bundle to the internal testing track in
Play Console, then promote it.

## The listing

- **Name**: FrameOS. **Category**: Tools. **Price**: free. No ads.
- **Short description** (80 characters): "The remote for your FrameOS picture
  frames: scenes, photos, settings."
- **Full description**: the iOS app's ("FrameOS runs e-ink and LCD picture
  frames that show what you choose: your photos, the weather, your calendar,
  art, clocks and more. This app is the remote for them. See every frame and
  what it shows, switch scenes, install new ones from the scene store, change
  their settings, schedule them, upload photos into albums and play them on a
  frame, manage files, read logs, and ask the AI to make a scene. Works with
  FrameOS Cloud and with a FrameOS backend you run yourself.").
- **Contact**: `https://frameos.net`; privacy policy
  `https://cloud.frameos.net/legal/privacy`.
- **Content rating** (IARC): users interact and share content (store scenes,
  share links); no violence, no gambling.
- **Icon and feature graphic**: `android/store/icon-512.png` and
  `feature-graphic.png` (1024×500). Play publishes no listing without them.
- **Delete account URL** (Data safety form):
  `https://cloud.frameos.net/legal/delete-account`.
- **Screenshots**: two to eight of a phone; of a 10-inch tablet, four or more,
  which Play recommends and does not require. `android/bin/ui-test` with
  `FRAMEOS_UITEST_BACKEND` writes every screen to `android/shots/tour/`
  (`TourTest`), and with `FRAMEOS_UITEST_DEVICE=pixel_tablet` too as a tablet
  shows them; CI keeps the phone's pictures of a bare backend as the
  `android-tour-screenshots` artifact. For the listing, run it against a
  backend with good-looking scenes and photos.

### Data safety

Collected (sent to the plane the person signs in to), none shared with third
parties for their own use, none for ads or analytics, all encrypted in
transit, all deletable (Delete account):

- Personal info → Email address, Name (the account's, from the sign-in):
  app functionality, account management.
- Photos and videos → Photos (the ones uploaded): app functionality.
- App activity → Other user-generated content (scenes, frame settings, files,
  chat messages): app functionality. The AI chat's messages go on to OpenAI,
  which processes them to answer (the chat says so before the first message):
  "shared" for app functionality.

The app has no analytics and no crash reporting of its own.

### App access

The App Store's review account (`docs/ios-app-store.md` "Submitting for
review") does for Play too: a FrameOS Cloud account with email and password,
no two-factor, and one or two virtual frames that have scenes and an album.
Virtual frames need a paid plan, given on `/admin/billing/customers`. Say that a self-hosted
backend is the owner's own server, often plain http on their network (why
the app allows cleartext to addresses it is given), that the AI chat sends
text to OpenAI after asking, that a reply of the AI is reported with the
Report under it and a store scene from its install sheet, and where account
deletion is (Settings → Delete account).
