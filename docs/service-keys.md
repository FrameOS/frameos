# Service keys

A key is saved once, in the settings under **Service keys**, and read by every
scene the owner allows. Each service has a card there with its keys. **Add
service key** offers the services FrameOS knows and then **Something else**.

## The services FrameOS knows: `docs/services.json`

One table says what they are: a service's settings group, its title and what it
is for, and its fields with their labels. `python3
frameos/tools/generate_services.py` writes every copy from it (the backend's
`services_gen.py`, the SPA's `services.gen.ts`, which the cloud reads too, the
frame page's list, the phone apps'), and the backend suite runs its `--check`.
Never list a service, or a field of one, by hand.

- `fields` are what scenes read and a frame is sent. Each is a secret unless it
  is an address (`url`).
- `planeFields` stay on the control plane: the AI chat's OpenAI key and model,
  Home Assistant sync's MQTT password. No frame and no preview gets one.
  `cloud: true` marks those the cloud stores too.
- `otherGroups` are the settings groups that are no service (`ssh_keys`,
  `buildHost`, ...). A new settings group goes on that list, or it reads as a
  service of the owner's own and may be sent to a frame.

## Any other service

1. Save its key under a name, `todoist.token`: a service and a key.
2. A scene's field names it (docs/scene-guide.md "Service keys"):

   ```json
   { "name": "apiToken", "type": "string", "secret": true, "value": "", "settingsKey": "todoist.token" }
   ```

   Its app declares the service, `"settings": ["todoist"]`, which a save in
   the editor adds. `frameos.getSetting("todoist", "token")` reads the same key.
3. A scene from the store gets it only once the owner allows `todoist`, as with
   any other service. A value typed into the field wins.

### A sample's own field

The settings form of a scene, on the frame and in the workspace, shows the
scene's fields and no app's. So a sample that reads a service key has a public
`secret` field for it among the scene's own (`repo_scenes.py check` asks for
one). In a scene of nodes a state node hands it to the app, which reads
`app.config.key || frameos.getSetting(...)`: a field fed by an empty one is
empty, `settingsKey` or not. Where a service has an address too, the saved key
goes to the saved address alone, never to one typed into the scene: such a pair
is read in the app's code, with no `settingsKey` on the scene's fields.

A name is `service.key`: letters, digits and `_`, starting with a letter, 41
characters each at most, and neither a known service nor one of `otherGroups`
(`docs/service-key-fixtures.json`, replayed by the backend, the SPA and both
phone apps). At most 32 such keys, 8 KB together. Every one is a secret.

## Where a key is

A service is a settings group of its own everywhere, `{service: {field:
value}}`, whether FrameOS knows it or not:

| Where | |
|---|---|
| Backend | the project's settings row of that name |
| Cloud | the account's row of that name, each secret encrypted |
| A frame | `settings.<service>` (frame.json on a Pi, NVS on an ESP32) |

`GET /api/settings` answers every secret masked. `POST` replaces each service
it names whole, a mask keeping what is stored, and a service of the owner's own
left with no key is removed. A frame is sent the services its scenes were
granted and no others, and the runtime gives each scene its own (`settingAt` in
`js_runtime/app_runtime.nim`). A frame keeps no list of services: it takes the
groups its plane sends.

**A browser preview gets the keys of the services its scenes declare** and
nothing else of the settings: `declaredServices` and `previewServiceSettings`
(`frontend/src/utils/sceneServices.ts`), the one reading the forms, an
install's grants, the question before a preview and the preview itself go by. It
asks for them by name, `GET /api/settings?reveal=1&services=openAI,todoist`,
which answers a browser session those services' `fields` unmasked, never a
`planeFields` entry or a group that is no service. A new preview goes through
the same two functions. A scene previewed from the scene store inside a preview
gets none.

A key can also be typed on the frame, on its page's **Service keys**
(docs/scene-settings.md), and in the phone apps' settings.

FrameOS 2026.12.8 and later read a service it does not know. The cloud does not
send one to an older frame: the board would drop it and keep the answer's ETag,
then be told after its update that nothing changed.
