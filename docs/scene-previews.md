# Scene previews on a frame

*The contract for a scene a frame shows **for now**, without holding it in
its saved (backend) or assigned (cloud) scene list: the editor's "Preview on
frame", and anything else that pushes an ad-hoc scene set (the voice chat's
picture, `docs/voice-chat.md`; a store scene previewed from the Scene store
scene on the frame, `docs/scene-store.md`, which comes beside the list and is
reported with the source `panel`). Both control planes implement it; the shared
SPA draws it. Vocabulary: `docs/ui-vocabulary.md` ("Preview", "Install",
"Push").*

## What a preview is

A preview is a `set_scenes` push that is not an assignment or a deploy. On
the self-hosted backend it is a `set_scenes` row carrying `_preview`
(`app/utils/embedded_commands.py` `queue_embedded_scene_preview`): the
device's `/embedded/scenes` pull serves the saved scenes with the preview's
in them while that row is the newest scene set the frame was sent
(`frame_commands.previewed_scenes`), and the device's settings pull carries
what the previewed scenes' apps declare (`embedded_device.
embedded_settings_payload`), so a previewed Unsplash scene gets the key. On
the cloud it is the event route's `uploadScenes` (and the voice chat's
`show_image`): a checksummed `set_scenes` the hub delivers over the socket,
deliberately not an assignment
(`app/api/frames/[frameId]/event/[eventName]/route.ts`).

On the cloud a preview grants no key (`lib/scene-preview-grants.ts`): a store
scene the frame has installed is previewed with that install's grant
(`origin.settings`), one it has not with none, and the owner's own scenes as
they are.

**A preview keeps the frame's list.** What the frame is sent is its saved
(backend) or assigned (cloud) list with the preview's scenes in it: a
preview scene in place of the listed scene of its id (an edited scene
previewed), the others after the list (backend `previewed_scenes`, cloud
`lib/scene-preview-list.ts` `sceneListWithPreview`, the SPA's copy in
`utils/scenePreviewPayload.ts` for USB). Sent alone, the preview's scenes
replaced the frame's whole set, so on an ESP32 (which is sent what changed,
`embedded/esp32/README.md` "Scene storage") a preview removed every other
scene, and the Install or Discard after it, or an Activate while it stood,
sent them all back. Now the preview's patch puts the previewed scene alone,
Install has nothing or one scene to send (the frame holds the scene
already), Discard removes one, and Activate switches to a scene the frame
still holds (on the cloud, whose frame row then holds another set than the
assigned one, the re-push of the assigned list carries the preview along and
is a patch of no scenes).

**A preview never takes a scene away, even from a list the plane does not
know.** On the cloud that list is the assigned one, and an ESP32 that came
from a backend, or installed scenes from its own store, holds scenes nobody
assigned: the voice chat's quiz, pushed as "the assigned list (none) plus the
quiz", replaced the reTerminal Sticky's fifty scenes (2026-11-30). So a
preview push names the scenes it adds (`add`), and when the hub does not know
the set the frame holds it sends those alone as a `scenes_patch` with `keep`
(docs/cloud-frames.md), beside whatever is there. A list that cannot be put
together (a pulled or private assigned scene) sends no preview at all, never
the preview alone. The frame also hands such scenes over (`scenes_get`), so
the owner can import them and the cloud's list is the frame's again.

## A preview rides along

A preview outlives the pushes that follow it. A scene push without a preview
of its own — a deploy, the saved or assigned list pushed again, a new
assignment — **carries the standing preview along**: the previewed scene is
appended to what the frame receives, and the plane keeps reporting the
preview (backend `frame_commands.carried_preview`, called by
`enqueue_frame_command` before the new row supersedes the preview's; cloud
`carriedScenePreview`, called by `enqueueFrameCommand`). The device keeps the
last shown scene's id in NVS and restores it after any load while the id is
in the payload (`fos_scenes.c` `activate_from_index`, `restore_last_scene`),
so a frame that shows a preview still shows it after a deploy, after its
list is pushed, and after a reboot — a scene that took some prompting to get
is not lost to a click elsewhere in the workspace (the owner's rule,
2026-10-24).

Two things end a preview:

- a push that **holds a scene of the preview's id** — "Install" (the saved
  list holds it now), or a saved scene pushed over its own edited preview —
  replaces it, and nothing is carried;
- **Discard**: `DELETE /api/frames/{id}/scene_preview` (backend) /
  `/scene-preview` (cloud) marks the standing preview `discarded` (the row
  keeps its name for the queue view and loses the kept scene; the backend
  serves the saved list at once), and the push that follows carries nothing.

A new preview replaces the old one: there is one preview per frame, the
newest. A carried preview is served by the backend as the saved list plus the
carried scenes the list does not hold (`previewed_scenes`); the editor's own
preview bundle is served as the saved list with the bundle in it (above).

The device holds whatever scene set it was sent last. On an ESP32 two rules
make that true for a push from the backend (both found on an E1002,
2026-10-24):

- a commands pull the backend marks `sync` fetches the pushed scenes and
  settings **before** it runs the commands, and a scene switch takes effect
  before the command after it (`fos_commands.c`): a `set_current_scene`
  queued behind the scenes push names a scene from that push;
- a backend scenes sync drops the per-scene slot index the boot split wrote
  (`fos_scenes.c`): with it in place a selection by id went through the slots
  of the previous payload, so a new scene was "not found" and a known id
  reloaded its stale slot file.

## What the planes keep

A push stores its whole scene bundle in a command row; without care a frame
previewed all day stacks hundreds of bundles. Each plane keeps **one bundle
per frame**:

- backend: a new `set_scenes` row empties `_preview.scenes` of every older
  row (`frame_commands.spend_older_scene_pushes`); only the newest row is ever
  served, the rest is history for the queue view;
- cloud: `spentCommandPayload` drops a `set_scenes` row's `scenes` the moment
  the device answers it (next to the asset bodies and LAN codes it already
  spent; the checksum the deploy record compares stays), and
  `enqueueFrameCommand` trims `preview.scene` from older rows when a newer
  scene push is queued.

What outlives the bundle is the preview's **metadata**: the shown scene's id,
its name and where it came from (`source`: `editor`, or another pusher's
name), on the backend inside `_preview`, on the cloud as `payload.preview`.
The newest preview push also keeps the shown scene's own JSON (backend: it is
in `_preview.scenes`; cloud: `preview.scene`) — the body behind "Install".

## What the workspace shows

Both planes report `scene_preview` on the frame (`GET /api/frames`,
`GET /api/frames/{id}`, the backend's `update_frame` broadcast):

```
{ "scene_id": "<runtime id or null>", "name": "…", "source": "editor", "at": "<iso>" }
```

while a preview is the newest scene push, `null` otherwise (backend
`frame_commands.scene_preview_info`, cloud `frames.ts scenePreviewsByFrame`).
The frame page's scene list (`frontend/src/scenes/workspace/ScenePreviewRow.tsx`) draws a
dashed **preview** row above the saved scenes: the name, where it came from,
"active" when the device reports showing it, and two actions:

- **Install** (`scenesLogic.installPreviewScene`): fetches the previewed
  scene's JSON (`GET /api/frames/{id}/scene_preview` on the backend,
  `/scene-preview` on the cloud; 404 once nothing is previewed), adds it to
  the frame's scene list with its id kept (so the device's active scene is
  this very scene after the push), saves and pushes — on the cloud the save
  mints the private store scene (`persistAndPushCloudFrameScenes`), on the
  backend the deploy pushes the saved list;
- **Discard** (`scenesLogic.discardPreview`): the DELETE above, then the
  saved list pushed again as it stands — the backend's deploy, the cloud's
  assigned list re-pushed (`pushCloudFrameSceneList`). Behind a confirmation
  (`confirmDialog`, danger): a preview is held nowhere but on the frame and
  in the plane's newest push, so one that took some prompting to get is gone
  for good. The row never offers a plain "push the list": a push alone
  carries the preview along, so it would change nothing.

## Over USB

"Preview on frame" goes to the control plane first, as Activate does
(`scenesLogic.previewScene`): the plane records the preview and pushes it.
It used to go over USB first on an ESP32 on the browser's cable, and the
plane never heard of the preview: no preview row, no Install, and the
plane's next push took the scene away without a word. Over USB now only

- when the plane cannot be reached: the SPA sends what a plane would (the
  frame's list with the preview in it), and the task says the plane does not
  know about the preview, so its next push replaces it;
- as well as the plane, on a cloud frame that is offline to the hub: the
  push waits on the hub for the reconnect (and then changes nothing), and the
  panel shows the preview now.

## Tests

- backend: `app/api/tests/test_embedded_commands.py` (the preview rows, the
  spent bundles, `scene_preview` and its route, the saved list in a preview's
  pull), `test_embedded_device.py`
  (`test_a_preview_patches_in_one_scene_and_keeps_the_list`);
- cloud: `src/test/integration/frame-assets.integration.test.ts` (the
  `preview` metadata on the push, `scenePreviewsByFrame`,
  `scenePreviewScene`, the spent bundle after a newer push),
  `frames.integration.test.ts` (the assigned scenes in a preview's push),
  `src/test/scene-preview-list.test.ts`;
- SPA: `shared-spa/scene-preview-plane-first.test.ts` (the plane first, USB
  only as the fallback, with the list).
