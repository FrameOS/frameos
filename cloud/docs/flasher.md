# The flasher: flash.frameos.net

A page for anyone with an ESP32 frame and a USB cable, no account needed
(GitHub issue #904). It puts the signed FrameOS release on a board and tells
the board what frame it is over the same cable, with the same code the
planes' own USB buttons run. Three ways in:

- **A standalone frame.** An ESP32-S3 with no backend and no account: the
  person picks the board (`?board=<preset>` deep links from frameos.net's
  device pages), a name, the Wi-Fi, the time zone (the browser's, or one
  picked from the list the settings pages have) and the
  samples to start with. The frame then installs more from its own Scene
  store scene (a frame with no plane installs by itself,
  `docs/scene-store.md`). In a browser signed in to FrameOS Cloud the same
  form adds the frame to that account instead, unless told not to ("A frame
  for a FrameOS Cloud account" below).
- **A backend on plain http.** Browsers offer Web Serial only on a secure
  page, so `http://192.168.1.10:8989` (or Home Assistant at
  `http://homeassistant.local:8123`) cannot reach a board. The backend's USB
  card opens the flasher in a window of its own and hands it the frame
  (the bridge, below).
- **A setup file.** The same frame, saved by the backend's USB card
  ("Download setup file") and dropped onto the page on any computer.

Afterwards the page keeps **board tools** over the cable: the USB log, a new
Wi-Fi network, a restart, and a firmware update that keeps the board's
settings and scenes. That is how a standalone ESP32 updates: the OTA
manifests are its planes' routes, and it has none.

## What it is

- **cloud-frontend's second entry**, `cloud-frontend/src/flasher` (built by
  `build.mjs` next to the frames SPA into `dist/flasher.html`, with the
  samples to start with in `dist/flasher-scenes/`), served by auth-web's
  `app/flash/route.ts`. `src/lib/surfaces.ts` serves it at the root of
  `FRAMEOS_FLASHER_APP_URL` (production: `flash.frameos.net`) the way the
  playground is served (`docs/playground.md`: the proxy marks the request,
  `next.config.ts` rewrites it); without the setting it is `/flash` on the
  cloud origin, as in `pnpm dev`. It ships with every cloud deploy.
- **The engine is shared**: `frontend/src/scenes/workspace/embeddedFlashRun.ts`
  (`flashAndSetUpBoard`, `updateBoardKeepingSettings`, `provisionOverUsb`)
  is what the backend's "Flash FrameOS & set up this frame" and "Update
  firmware, keep settings" run too. A fix to how a board is flashed is made
  there, once; the page only decides what goes in (`flasherLogic.ts`).
  `embeddedFlashShared.tsx` and the modules the engine imports stay free of
  the workspace (no `workspaceLogic`, no `framesModel`): with them the page
  was 5.9 MB, without them 570 KB.
- **Its host is no door to the API.** The session cookie is scoped to the
  registrable domain, so the browser sends it here too, and the page takes
  jobs from pages it does not know. `proxy.ts` takes the cookie and any
  bearer off every request on the flasher host, and the host answers 404 for
  every API path but `GET /api/frames/firmware` and the store's public
  listing and covers (`/api/store/repository.json`,
  `/api/store/scenes/<id>/image`: the scene list's store pages, and a cover
  for a sample with no picture of its own), and its one write,
  `POST /api/flasher/events` ("What is counted" below)
  (`flasherServesApi`). A new thing the page needs from the API goes on that
  list, and must be fine to serve to anyone.
- **No sign-in, no cross-origin opener policy.** It is no app origin
  (`getAppOrigins`): nobody signs in on it and no request of its host runs
  with a session. What it knows of an account, and where a frame is added to
  one, is "Inside FrameOS Cloud" below. It must never send
  `Cross-Origin-Opener-Policy`: that would cut the bridge's link to the page
  that opened it.

## The same choice in the cloud

FrameOS Cloud's own Add frame flow asks a new ESP32's owner what to start with
too, with the same list (`components/SceneChecklist.tsx`, which both draw, a
box before each heading that ticks its scenes) and the same Wi-Fi password
field (`components/WifiPasswordInput.tsx`, masked until its eye is pressed).
What differs is where the scenes come from and go: there the rows are the
store's own scenes, by id, and they ride the claim code to the account
(`docs/cloud-frames.md` "A3"), where here they are the samples built into the
page, sent over the cable.

**The sets are the same too** ("Best for Sticky", "Real Applications",
"E-paper dashboards", ...: `standalone.ts` `boardScenePresets`, the lists of
`scenePicks.ts`). They name samples by folder, and a sample is in the store
under its title, so `components/starterPresets.ts` reads a set off the same
lists (`presetCandidates`) over the page's sample index
(`/frames-app/flasher-scenes/index.json`, which the cloud's host serves too)
and looks each sample up in the store: of two scenes of one name the one by a
publisher with a badge, else the one listed first, as "A few to start" always
did (`starterPicks`, which stays the cloud's own few). A board with a set of
its own starts on it, there as here. A set the store carries nothing of is
not offered, and without the sample index only "A few to start" is. A set is
its scenes alone on the cloud: a cloud frame is given no layout as it is
flashed, what its scenes wear is its plane's. A new set, or a change to one,
is a change to `scenePicks.ts` and reaches both.

## Inside FrameOS Cloud

Somebody signed in to FrameOS Cloud who flashes a board expects to find it in
their account (a keys-only board such as the reTerminal E1002 shows no link
code without a walk through its frame page). So the flasher is one page at
two addresses:

- **`flash.frameos.net`**, the page for anybody, as above: no session, a
  frame with no account, a backend's job, a setup file.
- **`/flash` on the workspace's origin** (`cloud.frameos.net/flash`), for
  someone signed in: the same form and the same engine as a page of the
  frames SPA, with the workspace's rail around it
  (`cloud-frontend/src/scenes/cloud/CloudFlash.tsx` draws `FlasherInCloud`;
  the SPA's route is `cloudFlashPath`). Its requests carry the browser's
  session, so it adds the frame to the account itself.

`app/flash/route.ts` decides which is served. On the flasher's host (the
proxy's mark) it is always the page for anybody. On the workspace's host
(`surfaces.ts` lets exactly `/flash` through there) a browser session gets
the SPA's shell; anybody else, an API token, and any request with `?bridge`
is sent to the flasher's host with its query, and the browser carries the
address's `#` over. Where the flasher has no host of its own (`pnpm dev`)
the one address serves both, by the same rule.

**The cloud's copy takes no job from another page.** That is the whole reason
the flasher's host has no session ("Its host is no door to the API"), so the
copy with a session has no bridge: the server never serves it for `?bridge`
and the page does not listen inside the cloud (`openedAsBridge`). What its
address can say is the choices of "The choices in the address" and nothing
else: unknown keys are dropped (`parseFlasherLink`), and no key carries a
code, an address to dial or a Wi-Fi network.

**On its own host the page knows one thing of an account**, signed in or not:
`GET /api/flasher/account` on the workspace's host answers `{ signed_in }`
and names the flasher's origin, and no other, in `Access-Control-Allow-Origin`
with credentials. The flasher's own host does not serve it (the proxy would
take the cookie off first). It says nothing of the account, and an API token
is nobody. The shell tells the page where that cloud is (`app/flash/route.ts`
writes `window.FRAMEOS_FLASHER_CLOUD = { url }`, the same for every visitor);
a copy that says none offers nothing. With the answer (`CloudChoice` in
`FlasherApp.tsx`, `flasher/cloudLink.ts`):

- **Signed in, as the page opens**: it goes to the cloud's copy, with its
  query and its `#` (`flasherNavigation.replace`). Once: should that copy
  send it back, it stays (`flasherWasJustSentToCloud`) and offers "Continue
  in FrameOS Cloud" instead. Never for a bridge job.
- **Signed in later** (the page is come back to from the tab they signed in
  on): it stays, because by then the person has typed a Wi-Fi network no
  address carries, and offers "Continue in FrameOS Cloud".
- **Not signed in**: a line saying the frame will have no account and will
  not show up in FrameOS Cloud, and "Sign in to FrameOS Cloud", a link to the
  cloud's sign-in that goes on to its copy with the page's choices
  (`/login?return_to=/flash…`).

No route of the flasher's host can add a frame to an account, and none must
ever be able to: a claim code made in a browser enrolls its frame active at
once (`claimTokenEnrollsActive`), and an active frame is handed the account's
service keys.

**Inside the cloud** the standalone form has "Add this frame to my FrameOS
Cloud account", ticked unless the person unticks it (the address then keeps
`cloud=0`, and the frame is one with no account, flashed there all the same).
While it is ticked the card says what it sets up, and one click does it:
"Flash FrameOS & set it up".

- **The claim code is made late** (`BoardSetup.lateSettings`,
  `planWithLateSettings` in the engine): once the firmware is on the board and
  its console answers, with the ordinary `POST /api/frames/claim-tokens`
  (`mintFlasherClaimToken`), so a flash that failed spends none, and the port
  prompt stays the click's first await. It is in the page's memory only as
  long as the run: never in the address, a log line or a count.
- **A full account is said before the flash** (`flasherAccountRoom`, the
  usage route's `frames`): the button waits, and unticking the box still
  flashes a frame with no account. The claim code's route has the last word.
- **What the board is sent**: the lines of a standalone frame
  (`standaloneProvisioning`), then `set cloud_url` (the workspace's
  `cloud_origin`, what Add frame writes) and `set claim_token` last
  (`accountLinkSettings`), as the cloud's own flasher sends them. **No scenes
  and no layout go over the cable**: scenes sent that way would be scenes the
  cloud does not hold, which every later push would have to ask about
  (`docs/cloud-frames.md` "Scenes a push would remove"). The picks ride the
  claim code as store scene ids (`scene_ids`), the samples looked up in the
  store as the sets above are (`storeScenesOfSamples`), and the cloud installs
  them as the frame enrolls. A picked sample the store does not carry is left
  out, and the form says how many.

Add frame's own flasher (`Esp32CloudFlasher.tsx`) stays what flashes a board
FrameOS Cloud draws for (an ESP32-C3, a classic ESP32, a USB disk device) and
what links a frame's board again; it points at this page for the rest.

### A board that already runs FrameOS

Board tools, inside the cloud, has "Link this board to my account": a board
that runs FrameOS becomes a frame of the account over the cable, with nothing
flashed, and keeps its Wi-Fi, its settings and its scenes. It is for a frame
set up with no account, and for one whose link code cannot be got to (keys
alone, no screen). Add frame's "Link a frame that already runs" points at it
(`/flash?tool=link`).

The firmware does the linking: `set cloud_url` and `set claim_token` on the
console start the board's cloud link on the spot (`fos_console.c`). The page
reads what the board says of itself first (`usb_api status`) and
`flasher/boardLink.ts` `boardLinkPlan` decides what it is sent:

| The board | What happens |
| --- | --- |
| no plane holds it | the two keys, and that is all |
| a backend holds it (`config.backendUrl`) | asked first; then `backend` and `api_key` emptied, `frame_id` 0 and a restart, as the console says a frame is handed back, and the two keys once it answers again |
| an account holds it (`cloud.state` `enrolled`) | nothing: the firmware uses a claim code only while no account holds the board, and the console has no unlink. The words say to unlink it on the frame's own page, or to flash it |
| an ESP32-C3, a classic ESP32 or a Pico | nothing: a board the cloud draws for counts against the plan's cloud-rendered frames, which Add frame checks (a Pico's path there is this link over the cable with that check, `PicoCloudSetup.tsx`) |
| no FrameOS | nothing |

The code carries a name, the browser's time zone and no scenes: the board's
own stay, and the account offers to take them in (`docs/cloud-frames.md`
"Scenes a push would remove"). As for any frame enrolled with a claim code,
Local network access starts off. A backend has this already, the other way
round: its frame's USB card sends the settings with no flash. So it is
FrameOS Cloud's alone.

## Every image is checked against the release signature

`frontend/src/scenes/workspace/releaseFirmware.ts`: the bytes, whatever
handed them over, are hashed (BLAKE2b-512) and checked against the release's
`.minisig` with the FrameOS release key (`frontend/src/utils/releaseSigning.ts`,
the SD image builder's verifier, moved to the shared frontend), and the
signature's trusted comment must name `frameos-<release>-<platform>.bin`,
built from the release and the platform the flasher chose for the chip. Both
planes' `/api/frames/firmware?platform=…&signature=1` answer the `.minisig`
(409 `unsigned_release` without one), as `app/api/frames/sd-image` does. The
flasher writes nothing unsigned; a plane's own flasher writes the plane's
development build (`FRAMEOS_ESP32_GENERIC_FIRMWARE`, served as `local-dev`)
after saying it is unsigned, and nothing else unsigned either.

The cloud's `/api/frames/firmware` needs no session any more (the flasher's
host sends none). What bounds it is what always did: the per-address budgets
(300 listings in 15 minutes and 30 images an hour).

## The bridge

`frontend/src/utils/flasherBridge.ts` is the protocol, `flasherBridgeLogic.ts`
the backend page's half, `cloud-frontend/src/flasher/bridgeClient.ts` the
flasher's.

1. On a page where `webSerialNeedsFlasher()` (no `navigator.serial` on an
   insecure page, or a frame the `serial` permission was not delegated to),
   the backend's USB card (`EmbeddedUsbConnect` → `FlasherBridgeCard`) opens
   `flasherUrl()?bridge=1` in a window, inside the click. `flasherUrl()` is
   `https://flash.frameos.net` unless the backend's `FRAMEOS_FLASHER_URL`
   names another copy (`flasher_url` in its app config).
2. The flasher posts `ready` to `window.opener` (target `*`: it holds
   nothing). The page answers only that window, at the flasher's origin, and
   posts the **job** with the flasher's origin as the target, so the frame's
   API key and Wi-Fi password reach nothing else.
3. The flasher reads the job like a dropped file (`parseFrameSetupDocument`:
   known console keys, no line breaks, never `cloud_url` / `claim_token`),
   pins the sender's origin, shows who asked and what will be written, and
   does nothing until the person clicks and picks the port.
4. The image: the flasher reads the chip, then asks the page for the listing
   and for that platform's image (`listing-request`, `image-request`). The
   page fetches both from its own plane's pipe and transfers the bytes, so a
   backend's flash costs FrameOS nothing and writes the release that backend
   expects. The signature check above is what makes that safe.
5. Back to the page: `status` (phase, line, progress), every USB `log` line
   (into the frame's Logs panel), `flash-size` (the backend records the
   board's flash size), `scenes-uploaded` (the backend marks the USB deploy
   done) and `finished`. After a run the flasher keeps the board's USB log
   stream open and its lines keep coming.

Job kinds: `setup` (flash a blank board and set it up), `update` (the release
around the settings partition, `pushScenes` for the setup's scenes after), and
`provision` (no flash: the settings, and with `withWifi` the Wi-Fi, which is a
Pico's whole step 2).

Checked in Chromium (2026-11-24): a window an http page opens on an https
page is a secure context with `navigator.serial` and keeps `window.opener`;
an https iframe inside an http page is neither. A same-origin frame inherits
the `serial` permission (Home Assistant's ingress over https needs no
bridge).

## The setup document

`GET /api/frames/{id}/embedded/setup` on the backend (`frames.py`), also
the setup file:

```json
{
  "format": "frameos-setup",
  "version": 1,
  "createdAt": "2026-11-24T19:00:00Z",
  "frame": { "id": 12, "name": "Kitchen" },
  "backend": { "url": "http://192.168.1.10:8989" },
  "provisioning": { "…": "embedded_provisioning_plan: settings in order, wifi, warnings" },
  "scenes": ["…what the board's own pull would get…"]
}
```

`scenes` is `embedded_scenes_payload`: one empty scene for a board the
backend renders for (`docs/server-rendering.md` "Nothing to keep on the
board"), the runtime's app keywords, no app test files. The backend's own
flasher reads its post-flash scenes from here too (it used to send the
workspace's list as it was). A field added to the document is read by
`parseFrameSetupDocument` and the backend test (`test_embedded_setup.py`)
together; `version` goes up when a flasher of the old version would write
something wrong.

Why not a partition image of `/state`: most of what makes a frame lives in
NVS, not `/state`; `/state`'s place and size differ per flash layout, which is
known only once esptool has read the chip; and the scene store's files
(index, slots, `make_entry`) have one writer, the firmware. The console
replay tolerates older firmware (`OPTIONAL_ON_OLDER_FIRMWARE`) and costs
seconds (scenes go over a CH340 at about 11 KB/s).

## A standalone frame

`cloud-frontend/src/flasher/standalone.ts`: the boards are the SPA's ESP32-S3
and ESP32-S31 hardware presets (`esp32Hardware.ts`, mirroring the backend's
and the firmware's; each board carries its chip, and an S31 gets the
`esp32-s31-generic` image), plus "Other ESP32-S3 board" (a panel, the XIAO's
pins unless told). A C3 or a Pico is a thin client and needs a plane to draw
for it.

An ESP32-S31 (the ESP-Mosaico) changes USB identity twice in a flash: its
FrameOS console and its ROM's download mode are both on its USB OTG port,
as two different devices (`embedded/esp32/README.md` "Chip targets"). A page
may only open a device the person chose, so the engine asks for the port
again at each change (`askForPort` on the reporter: `askForPortAgain` in
`embeddedUsbLogsModel.ts`, drawn by `PortAgainPrompt.tsx` as a "Choose the
port" button, because the browser's port prompt needs a click). A port the
page was already given is taken without asking. The cloud's Add frame
(`Esp32CloudFlasher.tsx`, its own loop) asks the same way, through
`s31DownloadPort.ts` (the engine's too) before the flash and on its own after it. The
console gets `set hardware` (or `set panel`), a carrier board's panel, the
preset's rotation, `hostname`, `time_zone`, then the Wi-Fi; no `backend`, no
`cloud_url`. A board with no login set refuses its HTTP API's writes, so none
is set.

### The choices in the address

The form's choices stand after the address's `#`, written as they are made
(`flasherLink.ts`, `linkHash` and `writeLink` in `flasherLogic.ts`), so a
reload keeps them and a link sets the page up for somebody else:

    https://flash.frameos.net/#board=xteink_x4_pro
    https://flash.frameos.net/#board=custom&panel=EPD_7in5_V2&pins=rst%3D5%2Cdc%3D4&name=Kitchen

**Only what was changed is there**, a field each: a board picked is `board`
alone, and what follows from the board (its panel, its set of scenes, its
layouts) is not said.

| Field | What | Left out when |
| --- | --- | --- |
| `board` | a hardware preset or `custom` | it is the page's own (none, or the `?board=` link's) |
| `panel` | the panel's console key | it is the board's own, or the board takes no other |
| `pins` | the pins of `custom` | empty |
| `name` | the frame's name | `FrameOS` |
| `timezone` | the time zone | it is the browser's |
| `preset` | the set of scenes (`apps`, `everything`, ...) | it is the board's own |
| `scenes` | the scenes ticked by hand, by sample folder, commas between | a set is picked |
| `layouts` | the layouts ticked, the same way | they are those of the set |
| `layout` | the default layout, empty for none | it is the one that would be picked |
| `cloud` | on the cloud's copy ("Inside FrameOS Cloud"): `1` to add the frame to the account, `0` for a frame with no account | the box was not touched |

The Wi-Fi is never in the address, neither the password nor the network's
name, and never a claim code or anything of an account (`cloud` is a yes or
a no, and means something only in a browser that is signed in): a link gets
passed on, and browsers keep a history. What is after the `#` is sent to no
server. A link is anyone's text: a board, panel, zone, set, scene or layout the
page does not offer is ignored, and nothing is written to a board without a
click. `?board=` links work as before, and a `#board=` goes over one. A window
a backend opened (the bridge) neither reads nor writes any of it. A new choice
on the form gets a field here.

### The scenes to start with

Every repo sample (`repo/scenes/samples` and `gallery`) that a standalone
ESP32 can run, ticked one by one: `src/flasher/sampleCatalog.ts` reads that
from the scenes, never from a list of names. A layout is left out (it shows
nothing of its own), and so is a scene that needs a Pi (`linux` or `video` in
`sceneNeeds.ts`, `shell` in `sceneAccess.ts`; Files is the one exception, its
video viewer one thing among many) or reads an account's key (`key:<service>`:
a frame with no plane is given none). `build.mjs` bundles the module, runs it
over the repo and writes `flasher-scenes/index.json` (about 30 KB for 101
samples: names, categories, needs, sizes) and one file of scenes per sample
(4 MB in all), which the page fetches only for the samples picked, starting
when Flash is clicked, and beside each its picture (template.json `image`) as
a 128 x 96 JPEG made with sharp (230 KB for all of them; the originals are
17 MB). Two samples with one scene id fail the build.

The list is grouped by category ("System" first, then the store's shelves),
with a search. The Scene store is always on the frame and cannot be unticked.
Any scene may go on any panel: a fast scene runs on e-paper too (the DVD logo
on a fast e-paper, the kitchen sink), so nothing is held back by it. A scene
that records (`microphone` in its needs) is the one held back: a board with
no microphone (`voiceChat.ts` `EMBEDDED_PRESETS_WITH_MICROPHONE`, which
`standaloneBoardKind` reads) is not offered it, in the list, in a preset or
in what is sent (`samplesForBoard`). Every
sample shows that picture and is listed by its template name, what the scene
is called (a folder can be named otherwise: `Books` is the ePub reader; the
folder stays what a pick and a preset name). One the store carries opens its
store page in a new tab (the store's public listing, matched by that name,
`sampleList.ts`). Presets tick a
set (`presetPicks` in `standalone.ts`): "Best for Sticky" and "Best for X4
Pro", first and picked to start with on those two boards alone (the real
applications and what suits or shows off the board), "Real Applications"
(apps with something to do in them, then those that want an account, a hub or
a speaker, Plex and Philips Hue among them, which "Best for" leaves out; on a
board without touch, those its buttons can use), "E-paper dashboards" (what
looks good on a wall untouched and before it is set up, every AI gallery
among it), all short lists by hand in
`scenePicks.ts` (another board's set is a row of `BEST_FOR_BOARD` there),
"A few to start" (a short list by
taste: a clock and the weather, plus the frame's tools on a touch board),
"Interactive LCD scenes" (what needs `touch`, `keys` or `fast`), "Everything"
(every sample and layout, on any panel) and "Only the Scene store". Each button
says how many scenes it ticks on the board (`presetCounts`). A preset
follows the board picked after it: the board's own, or the one picked by hand
where the board has it; a tick by hand ends that. The layouts follow the
preset too (`presetLayoutPicks`): "Best for" has every layout made for the
board, "Everything" every layout the board can wear (in a quarter of its room
at most), and each other set the first of its row in `PRESET_LAYOUTS`
(`scenePicks.ts`) made for the board, else the first it can wear: Pocket apps
(any board can wear it, `ANY_BOARD_LAYOUTS`), the reTerminal layout on the
E1001 to E1004, and for the dashboards Table of Contents on the Sticky and the
X4 Pro and Front page elsewhere. A round glass cuts the ends off a bar, so
such a board starts with none (`ROUND_BOARDS`). Layouts ticked by hand stay. A preset fills
the board while it has room, that of its layouts kept, and says how many did not fit (the repo's samples are more than one
set holds, so "Everything" leaves the last of the list out); a set picked by
hand that the board cannot take is refused before the flash: more scenes
than the firmware it writes holds, or more than 70% of the layout's `/state`
(1 MB on 8 MB of flash, 8 MB on 16, 24 MB on 32; a board the flasher has no
preset for counts as 8 MB). It always writes the newest signed release, so
the count follows the release its listing names (`standaloneMaxScenes`,
`loadRelease`): 256 from 2026.11.17, 128 before, and 128 until the listing
is in (embedded/esp32/README.md "How big a set may be"). So does the form
its scenes go in: most samples are one app (`"app"` and no nodes,
docs/scene-apps.md), which firmware from before 2026.12.3 reads as a scene
with nothing in it, so such a release, and one the listing has not named
yet, is sent the graph each stands for (`scenesForRelease`). A set from a
control plane (the bridge, a setup file) is the plane's to keep to the
board's number; the board refuses more, whole, and keeps what it had.
The page says how long the scenes take (`sceneUploadSeconds`): over the cable
at about 11 KB a second deflated to about a third, and onto the board, where
each scene's file costs a walk of `/state` (about 1.5 s on a 32 MB board).
Every sample, 105 scenes and 4.2 MB, took 302 s onto a reTerminal Sticky.

The set goes deflated, whole, as one `usb_api scenes-deflated set`, which
the board reads into its scene store as it inflates it and makes the set in
one change (`uploadScenesOverUsbAfterFlash`, which the backend's flasher
runs too; embedded/esp32/README.md "A set over USB"). A board that cannot
take it whole answers before anything is sent (`bad upload length` from
firmware before 2026-12-05, which held 512 KB of JSON at most,
`FOS_SCENES_HELD_MAX_BYTES`), and gets the set in batches of 512 KB of JSON:
the first replaces what the board held, the rest are added to it. A board of
2026.12.2 that held scenes before the flash refuses the whole set too
(`store-busy`), and only after all of it was sent, so the page sends that
release batches from the start (`RELEASE_WITHOUT_WHOLE_SETS`). The bar under
the status covers the upload: the bytes sent over the cable, then, for a
whole set, the bytes the board says it has stored. Firmware through
2026.11.14 does not know the command: it gets the scenes that fit one
`upload-scenes`, then the rest a scene at a time with `scene-put`, and it
holds that first set back until it restarts when it has no network yet (all
of them, during a setup), so the page restarts it once when it refuses a
`scene-put` for it.

On a board that takes taps (its firmware event map swipes: `fos_board.c`
`k_event_maps`, pinned by `flasher-standalone.test.ts`) no scene is marked
`default`, so with no scene of its own choosing it opens on the scene
switcher, its home. On a board of keys the first picked scene that is not the
Scene store is marked `default`: a clock, not the shop.

**Layouts** (docs/scene-layouts.md) are ticked under the presets, any number
of them, in one list with each layout's picture: "Premium layouts"
(those made for a device: Table of Contents on the Sticky and the X4 Pro, and
Pocket apps, made for the same two but offered on every board), "Desktops" and "Full screen". Under
it, one of the ticked is the default layout, or "No layout" is.
Every repo sample that is one layout a standalone frame can run is offered
(`flasherLayoutOf` in `sampleCatalog.ts`; build.mjs serves each beside the
samples, its file fetched only when it is picked). One whose `frameosVersion`
is newer than the release the flasher writes is not (`boardLayouts`). A board
with a set of its own starts on every layout made for it, the first of them the default
(`boardLayoutPicks`; `STARTS_WITH` in `sampleCatalog.ts` says which is first):
Table of Contents, with Pocket apps beside it, on the Sticky and the X4 Pro,
and `reTerminal` on the E1001 to E1004; the set picked decides otherwise (above). Layouts
ticked by hand stay when another board is picked that can wear them. A layout
whose tick goes hands the default to the first one left (`withLayoutsPicked`).
The layouts go to the board right after the Scene store, in the first batch,
and every scene names the default the way a control plane installs one
(`layout: {sceneId}`, `starterSceneSet`); the others are on the frame to change
to, on the frame page's Layout. The default is also made the frame's own choice,
that same page's (`set layout`, after the time zone; `-` with none, since a flash
leaves `/state` and a choice from before with it): the scene switcher a tap
board opens on as its home wears that choice alone, never what the scenes
name, and so does a scene installed on the frame later. A board on firmware
from before the key skips it, and only its home goes without. A frame of a
backend or of FrameOS Cloud is not given layouts here: its scenes and the
layout they wear are its plane's, chosen in the frame's Settings.

## What is counted

The page counts how it is used, for questions like how many boards are
flashed a day, which ones, and how often a flash fails. It stores nothing on
the device and needs no consent: no cookies, no local storage, no PostHog
script. `frontend/src/utils/flasherEvents.ts` sends each event to
`POST /api/flasher/events` on the page's own host (`keepalive`, never
awaited), and auth-web's route (`app/api/flasher/events/route.ts`) passes it
to PostHog with `capturePostHogEvent`, with no person profile
(`$process_person_profile: false`), no location (`$geoip_disable`) and
`surface: "flasher"`. It is rate limited per address.

| Event | When | Properties |
| --- | --- | --- |
| `flasher opened` | the page loads | `entry` (`page`, `bridge`, `cloud` for the cloud's own copy), `usb` (`yes`, `blocked`, `no`), `board` and `board_from_link` when the address names one (`?board=` or `#board=`, a reload of a page with one included) |
| `flasher flash started` | a flash, update or settings run is clicked, after the form's checks | `kind` (`setup`, `update`, `provision`), `mode` (`standalone`, `bridge`, `file`; on FrameOS Cloud `enroll`, `relink`, `workspace`, below), `board`, `panel`, `platform`, `preset` (`hand` when picked by hand), `scenes`, `scene_bytes`, `cloud` (a standalone setup: the frame was added to a FrameOS Cloud account, yes or no, never whose) |
| `flasher flash finished` | that run ends | the same, plus `outcome` (`done`, `written`, `failed`, `cancelled`), `seconds`, and for a setup that is done the detected `platform` and `flash_size` |
| `flasher tool used` | Connect, Set Wi-Fi, Restart or, on the cloud's copy, "Link this board to my account" in Board tools | `tool` (`connect`, `wifi`, `restart`, `link`), `outcome` |

The distinct id is a random visit id made when the page loads and kept only
in its memory: one visit's events belong together, and nothing links one
visit to the next, so "people" in PostHog are visits. A port prompt the person
closes is a `cancelled` run. The route keeps only what
`src/lib/flasher-events.ts` lists (an event name, a few words per property,
catalog keys, counts) and answers 400 to anything else: never a frame's name,
a Wi-Fi network, a backend's address or a scene. A new property goes on that
list and on the privacy page's flasher paragraph (`app/legal/privacy`), which
says what is collected.

**FrameOS Cloud's own flashers count the same runs** (`countFlashRun`), sent
from the signed-in page to the same route on the cloud's host and kept the
same way: a visit id of the page's, never the account. Each has a `mode` of
its own:

| `mode` | Where | `kind` |
| --- | --- | --- |
| `enroll` | Add frame's USB flasher (`cloud-frontend/src/components/Esp32CloudFlasher.tsx`) | `setup` |
| `relink` | the same flasher re-linking a frame's board ("Redeploy to this board", `CloudFrameUsbRelink.tsx`) | `setup` |
| `workspace` | a frame's USB card, "Update firmware, keep settings" (`EmbeddedUsbFirmwareUpdate.tsx`) | `update` |

A self-hosted backend's USB card (its flash, its update, its settings run)
counts nothing: an owner's own install reports to nobody's PostHog. Its
plain-http flashes open this page as a bridge and are counted here as
`bridge`. A board's preset is `board` (`seeed_reterminal_sticky`, ...); a bare
panel on a XIAO is `panel` alone.

How many boards were flashed, per board and month: `flasher flash finished`
with `outcome` = `done`, broken down by `board`, monthly (the "Board flashes
per month" insight on the FrameOS dashboard). Those are runs, not people or
devices: a board flashed twice counts twice.

## Deploying

`flash.frameos.net` is a proxied Cloudflare record for the box and a
`server_name` on the nginx server block, like the playground's
(`docs/deployment.md`), with `FRAMEOS_FLASHER_APP_URL=https://flash.frameos.net`.
Without it the flasher is `https://cloud.frameos.net/flash`, which works the
same; the backend's default (`https://flash.frameos.net`) needs the host.
