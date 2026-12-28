# FrameOS Frame on Google Play

A draft, 2026-12-28: nothing of it is in Play Console yet. The app is
`net.frameos.frame` (`docs/android-frame.md`), another listing with other keys
than the phone app's (`docs/android-play.md`, live since December 2026), under
the same developer account, **Raaven**. An answer changed in Play Console is
changed here too.

## Still to do

1. The upload key: `ANDROID_UPLOAD_KEYSTORE_BASE64` and
   `ANDROID_UPLOAD_KEYSTORE_PASS` as repository secrets (alias
   `frameos-upload`; made as the phone app's is). Until then each release
   builds the bundle and does not keep it.
2. The app in Play Console, and the release key handed to Play App Signing
   ("Export and upload a key from Java keystore") **before the first bundle**.
3. A release with the upload key set, and with the cloud deployed: the app's
   Report needs the cloud's route.
4. `play-bundle-<version>` on the internal testing track, tried on a phone and
   a tablet, then production.
5. Screenshots (below).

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
- **Icon and feature graphic**: `android-frame/store/`.
- **Screenshots**: two to eight of a phone at exactly 9:16 or 16:9, and four of
  a 10-inch tablet. The app's own screens and scenes with no AI-made picture in
  them, or the listing is labelled.

## The forms

- **Content rating**: the phone app's answers (`docs/android-play.md`): the
  same store, so the same scenes.
- **Target audience**: 16 to 17, and 18 and over.
- **Data safety**: the app has no account of its own, no ads, no analytics and
  no crash reporting. What leaves the device: requests for scenes to the store,
  what a scene asks of its own service, a report of a scene (the scene and a
  reason, no name), and, once its owner links it to FrameOS Cloud, the frame's
  name, settings, scenes, logs and metrics, under the owner's account. So
  declare, as optional and for app functionality: app activity (other
  user-generated content), app info and performance (diagnostics), device or
  other IDs (the linked frame's). Encrypted in transit; deletable by unlinking
  and in the account.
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
