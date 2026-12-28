# The Android app on Google Play

How the app (`android/`, `docs/android-app.md`) gets to Google Play and onto
the release, and where it stands against Google Play's policies. The iOS
app's is `docs/ios-app-store.md`; the Android **frame** (`android-frame/`)
is another app with its own listing and keys (`docs/android-frame.md`).

Where it stands (2026-12-28): the app is live,
<https://play.google.com/store/apps/details?id=net.frameos.app>. The first
production release, 2026.12.5, was sent for review on 2026-12-16 and passed,
with the listing and every form as written here: every country Play offers,
everyone at once. Managed publishing is off, so an approval puts a release on
Play by itself; the public page shows which version is out. An answer changed
in Play Console is changed here too.

## Against the policies

| Policy | What it asks | Where the app stands |
| --- | --- | --- |
| Account deletion (User Data) | An app where accounts can be made deletes them in the app, and a web page asks for it without the app | Settings → Delete account (`POST /api/account/delete`: the password, or "Confirm it is you" for an account without one, and the typed email); on the web, `https://cloud.frameos.net/legal/delete-account`, which loads without a sign-in, names the app and Raaven BV, shows both ways and says what is kept (`/account/security` alone is a sign-in form to a reviewer) |
| Data safety form | Say what is collected and shared, and why | Below ("Data safety") |
| Privacy policy | A link in the app and in Play Console | Settings → About → Privacy policy, Terms (`cloud.frameos.net/legal/…`) |
| AI-generated content | Users can report offensive AI output in the app, without leaving it | "Report" under each reply of the AI on FrameOS Cloud ("Reporting what the AI wrote", below). The chat asks before its first message what it sends to OpenAI |
| User-generated content | Report objectionable content, act on reports | Store scenes: "Report this scene" in the install sheet (`POST /api/store/scenes/{id}/report`, the cloud's report queue, `/admin/reports`) |
| Payments | Digital goods through Play's billing, or none | None sold: no plan, pricing or billing link in the app (the plan is shown, not sold), and a limit that is full says so without sending anyone to a larger plan |
| Photo and video permissions | Only an app whose core use is the whole library may ask for it | No media permission: uploads come through the system's photo picker, which hands over only the photos picked |
| Permissions | Ask only for what is used | `INTERNET` alone. From `targetSdk` 37 a backend on the local network needs `ACCESS_LOCAL_NETWORK` (`docs/android-app.md` "What differs from iOS") |
| Target API level | New apps target a recent level | `targetSdk` 36 (Android 16) |
| Families | Not for children unless designed for them | Target audience 16 to 17 and 18 and over (the cloud's terms say 16); not in Designed for Families |
| Sign-in details | Reviewers can sign in | A demo account in "Sign-in details" (below; the form Play called "App access") |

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

## Before the first upload (done)

1. Done: the Play developer account the app is published under, **Raaven**, an
   organization account, its identity verified on 2026-12-04 and its two phone
   numbers (the one Google calls, the one shown on Play) on 2026-12-16; until
   then **Create app** was grey. "Twelve testers for fourteen days" before
   production is for personal accounts, not this one.
2. Done: the app in Play Console, **FrameOS**, an app, free. The form asks for
   the package name itself: `net.frameos.app`.
3. Done: the two keys above, as repository secrets, and the app signing key's
   SHA-256 in `android/release-cert.sha256` and in the cloud's
   `FRAMEOS_ANDROID_APP_CERT_SHA256`
   (`https://cloud.frameos.net/.well-known/assetlinks.json` shows it).
4. Done: the app signing key handed to Play App Signing, before the first
   bundle was uploaded (Play makes one of its own unless told otherwise, and it
   is fixed from the first rollout to open testing or production).

## A release

Every FrameOS release builds the app (`build-android-app`): its version is
the release's and its version code grows with it (`app/build.gradle.kts`).
The release attaches `frameos-<version>-app.apk`, signed with the app
signing key and with a `.minisig` like every asset, and the run keeps the
App Bundle for Play (`play-app-bundle-<version>`). Both builds try again when a
download is refused; should the bundle fail all the same, the release goes out
without it, the run says so, and the job "Build the Android app's App Bundle"
can be run again by itself. Upload the bundle to the internal testing track in
Play Console, then promote it. Internal testing is up to 100 people and needs
no review, so it is where the sign-in with Google is tried on a real phone.

Play stops the first bundle of a track with "This release's version code is
significantly higher than your previous version code": **Proceed anyway**. The
version code is the year, the month and the release's number (`202612005`), so
it grows by about 100,000 a year, far from Play's limit of 2,100,000,000.

What is saved in Play Console goes nowhere by itself: it waits in Publishing
overview until the owner sends it for review.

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
- **Contact**: `contact@frameos.net`, `https://frameos.net`; privacy policy
  `https://cloud.frameos.net/legal/privacy`.
- **Declarations**: no ads, no advertising ID, not a government app, no
  financial features, no health features. Raaven BV is a trader (Digital
  Services Act) and is one for this app; its terms are
  `https://cloud.frameos.net/legal/terms`.
- **Content rating** (IARC, category "All other app types"; "Content rating"
  below).
- **Icon and feature graphic**: `android/store/icon-512.png` and
  `feature-graphic.png` (1024×500). Play publishes no listing without them.
- **AI asset declaration** (the listing's Review step): Play asks whether a
  picture of the listing was made or edited with AI, and labels one that was
  in public. "Don't label assets" is the answer while the listing is the app's
  own screens, the icon and the feature graphic. The gallery's art is AI-made,
  and so is a screenshot that shows it: leave it out, or declare it.
- **Delete account URL** (Data safety form):
  `https://cloud.frameos.net/legal/delete-account`.
- **Screenshots**: two to eight of a phone, 16:9 or 9:16, four or more at
  1080 px for Play to promote the app; of a 10-inch tablet, four or more,
  which Play recommends and does not require. `android/bin/ui-test` with
  `FRAMEOS_UITEST_BACKEND` writes every screen to `android/shots/tour/`
  (`TourTest`), and with `FRAMEOS_UITEST_DEVICE=pixel_tablet` too as a tablet
  shows them; CI keeps the phone's pictures of a bare backend as the
  `android-tour-screenshots` artifact. Those are as tall as the phone, which is
  taller than 9:16: for the listing, set the emulator to 1080×1920 (`adb shell
  wm size 1080x1920`, `adb shell wm density 400`) and take them against a
  backend with good-looking scenes and photos. The listing has six: the frame
  list, the store, a scene's install sheet, a scene's settings, a frame's page
  and the dark appearance.

### Content rating

The questionnaire asks about what the app shows, the store's scenes included,
and not only about what is in the download:

- **Users interact**: yes. What they share can be reported; there is no
  blocking of a user and no moderation of chat, sharing is not limited to
  friends, and users' content is not the app's main purpose.
- **Online content**: yes (the scene store).
- **Violence**: yes, it can appear. Star shooter is a shooting game, and On
  this day shows what happened on a date, pictures included. Not the app's
  purpose and not gory.
- **Gambling**: no. The question is about promoting it or the sale of
  age-restricted goods; Blackjack is one scene, played for nothing.
- **Sexual content, strong language, drugs, location sharing, digital
  purchases, cash rewards, a browser or search, news or education**: no.

That gave Teen (ESRB), Parental guidance (PEGI), USK 12, 14 in Brazil and 12+
elsewhere. A store scene that changes an answer (real gambling, adult content)
means filling it in again.

### Data safety

As it is filled in. Everything is collected (sent to the plane the person
signs in to), kept rather than used in passing, encrypted in transit, and
deletable: the account and all of it with Delete account, single photos, files,
scenes and chats without closing it (both links the form asks for are
`https://cloud.frameos.net/legal/delete-account`). Accounts are made with an
email and password or through Google or Apple. Nothing is for ads.

| Data type | What it is here | Required | What for | Shared |
| --- | --- | --- | --- | --- |
| Personal info → Name | The account's, from the sign-in | No | App functionality, account management | No |
| Personal info → Email address | The account's | Yes | App functionality, security, account management | No |
| Personal info → User IDs | The account's identifier | Yes | App functionality, analytics, security, account management | No |
| Photos and videos → Photos | The ones uploaded; the cloud scans an upload (`docs/photos.md`) | No | App functionality, security | No |
| Files and docs | Files sent to a frame | No | App functionality | No |
| Messages → Other in-app messages | What is written to the AI chat | No | App functionality | Yes, for app functionality |
| App activity → Other user-generated content | Scenes and frame settings | No | App functionality | Yes, for app functionality |

- "Security" is the form's "Fraud prevention, security and compliance".
- **Shared** is OpenAI: a chat's messages and the scene it is about go there to
  be answered, which the chat says before the first message. Play lets a
  service provider go undeclared; this says more rather than less.
- **Analytics** is the cloud's, not the app's. The app has no analytics and no
  crash reporting of its own, but the cloud reports its server errors and its
  notices to the operator (a new account, a change of plan) to PostHog under
  the account's identifier, never a name or an email address
  (`cloud/docs/records-of-processing.md`).
- **Encrypted in transit** is yes for FrameOS Cloud. A self-hosted backend may
  be plain http on its owner's network: that server is the owner's, not ours.

A change to what the cloud collects changes this table and the form with it,
as it does the privacy page.

### Sign-in details

The App Store's review account (`docs/ios-app-store.md` "Submitting for
review") does for Play too: a FrameOS Cloud account with email and password,
no two-factor, and one or two virtual frames that have scenes and an album
(to be checked before the app is sent for review).
Virtual frames need a paid plan, given on `/admin/billing/customers`. Say that a self-hosted
backend is the owner's own server, often plain http on their network (why
the app allows cleartext to addresses it is given), that the AI chat sends
text to OpenAI after asking, that a reply of the AI is reported with the
Report under it and a store scene from its install sheet, and where account
deletion is (Settings → Delete account).
