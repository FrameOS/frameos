# FrameOS Frame on Google Play

The app is in Play Console as a draft since 2026-12-28; nothing was sent for
review. It is
`net.frameos.frame` (`docs/android-frame.md`), another listing with other keys
than the phone app's (`docs/android-play.md`, live since December 2026), under
the same developer account, **Raaven**. An answer changed in Play Console is
changed here too.

## Still to do

1. The first release since the upload key was set, with the cloud deployed (the
   app's Report needs the cloud's route). Its run keeps `play-bundle-<version>`;
   a bundle that fails does not fail the release, so look for it.
2. That bundle on the internal testing track, **not before 2026-12-30 19:41**:
   until then Play refuses our upload key ("The keys" below). Tried on a phone
   and a tablet.
3. Production, and "Send app for review" in Publishing overview, which holds
   the listing and the forms until then.

## The keys

Both are in Play Console since 2026-12-28 (Protected with Play, App signing):

- **The app signing key** is the release key, alias `frameos-frame`, the one
  the APKs on GitHub are signed with (`android-frame/release-cert.sha256`),
  given to Play in place of the key Google had made. An APK from Play and one
  from GitHub install over each other.
- **The upload key**, alias `frameos-upload`, is what the release signs the
  bundle with (`ANDROID_UPLOAD_KEYSTORE_BASE64`,
  `ANDROID_UPLOAD_KEYSTORE_PASS`). Play takes it from 2026-12-30 19:41. The
  SHA-256 of its certificate:
  `D9:12:FB:C6:B9:DD:BF:31:F7:BD:B4:52:F2:E6:EE:95:A4:7E:C6:44:A9:D2:C6:60:6A:91:6D:03:C0:FB:60:3E`.

## The listing

- **Name**: FrameOS Frame. **Category**: Tools. **Price**: free. No ads.
- **Short description** (80 characters at most): "Turn a spare tablet or phone
  into a smart frame: clocks, weather, photos, more."
- **Full description**: "FrameOS Frame turns an Android tablet or phone you no
  longer use into a smart frame. Pick from the free scenes in the FrameOS Scene
  Store: clocks, the weather, calendars, photos, games and more, one at a time
  or as a home screen of them.

  No account needed. Install the app, tick the scenes you like, and stand the
  device where you can see it. The picture turns with the device, dims at night,
  and can start with the device when you choose FrameOS Frame as the Home app.

  To look after the frame from your phone or computer, link it to FrameOS Cloud
  or to a FrameOS backend you run yourself. The FrameOS app is the remote.

  FrameOS is open source."
- **Contact**: `contact@frameos.net`, `https://frameos.net`; privacy policy
  `https://cloud.frameos.net/legal/privacy` ("The FrameOS Frame app for
  Android").
- **Icon and feature graphic**: `android-frame/store/`, dark where the phone
  app's are light.
- **Screenshots**: six of a phone and six of a tablet, at 1920x1080 (Play takes
  exactly 9:16 or 16:9). The 7-inch and the 10-inch tablet are two slots, both
  required, with the same six. The app's own screens and scenes with no AI-made
  picture in them: the AI asset declaration is "Don't label assets", as the
  phone app's is.

## The forms

All filled in on 2026-12-28.

- **Content rating**: the phone app's answers (`docs/android-play.md`): the
  same store, so the same scenes, violence among them. Nothing of it is in the
  download itself ("Downloaded app": no). Whether the app permits public
  sharing of nudity or of real, graphic violence is answered no: section 5
  of the terms rules both out, and such a scene is reported and taken down. That gave the phone app's ratings:
  Teen, PEGI Parental guidance, USK 12, 14 in Brazil, 12+ elsewhere.
- **Sign-in details**: no part of the app is restricted.
- **Trader status**: applies (Raaven BV), terms
  `https://cloud.frameos.net/legal/terms`.
- **Government, financial features, health, advertising ID**: none.
- **Target audience**: 16 to 17, and 18 and over.
- **Data safety**: the app has no account of its own, no ads, no analytics and
  no crash reporting. What leaves the device: requests for scenes to the store,
  what a scene asks of its own service, a report of a scene (the scene and a
  reason, no name), and, once its owner links it to FrameOS Cloud, the frame's
  name, settings, scenes, logs and metrics, under the owner's account. So
  declare, as optional and for app functionality: app activity (other
  user-generated content), app info and performance (diagnostics), device or
  other IDs (the linked frame's); none of it shared. Encrypted in transit;
  deletable by unlinking and in the account
  (`https://cloud.frameos.net/legal/delete-account`). The app makes no
  accounts; one made on the FrameOS Cloud website can be linked by a code.
- **Permissions**: `INTERNET`, `ACCESS_NETWORK_STATE`, `ACCESS_WIFI_STATE`.
  Google Play's build does not have `REQUEST_INSTALL_PACKAGES`.
- **User-generated content**: a scene in the list held down is reported, as the
  end of the list says, and looked at by a person (`/admin/reports`).

## For the reviewer

No sign-in is needed. Paste:

> No account or extra hardware is needed. On first start tap "Choose scenes",
> then "Install". The app then shows scenes full screen, one at a time. To open
> its settings again, hold a finger in the top-left corner of the picture for a
> second. "Leave the frame" there, or pressing Back twice, leaves the app.
>
> The app can be chosen as the Home app. This is optional and off until the
> user picks it in Android's own settings: a device used as a picture frame
> then shows its picture again by itself after a restart.
>
> Scenes are JavaScript run by an interpreter inside the app, with no access to
> Android's APIs. The app downloads no native code. A scene from the store is
> reported by holding a finger on it in "Choose scenes"; the end of that
> list says so.
>
> "Link to cloud" is optional and links the device to a FrameOS Cloud account.
