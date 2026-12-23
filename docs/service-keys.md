# Service keys

A key is saved once and read by every scene the owner allows. OpenAI,
Unsplash, Home Assistant, Immich, GitHub and the FrameOS Gallery have a section
of their own in the settings; any other service is one of **Your own keys**.

## A key of your own

1. Save it in the settings under a name, `todoist.token`: a service and a key.
2. A scene's field names it (docs/scene-guide.md "Service keys"):

   ```json
   { "name": "apiToken", "type": "string", "secret": true, "value": "", "settingsKey": "todoist.token" }
   ```

   Its app declares the service, `"settings": ["todoist"]`, which a save in
   the editor adds. `frameos.getSetting("todoist", "token")` reads the same key.
3. A scene from the store gets it only once the owner allows `todoist`, as with
   any other service. A value typed into the field wins.

A name is `service.key`: letters, digits and `_`, starting with a letter, 41
characters each at most, and no service that has a section of its own or names
another part of the settings (`docs/custom-key-fixtures.json`). At most 32 keys,
8 KB together.

## Where it is

One settings group, `custom: {service: {field: value}}`, everywhere:

| Where | |
|---|---|
| Backend | the project's `custom` settings row |
| Cloud | the account's `custom` row, each value encrypted |
| A frame | `settings.custom` beside the other groups (frame.json on a Pi, NVS on an ESP32) |

`GET /api/settings` answers every value masked; `POST` with `custom` replaces
the group whole, a mask keeping what is stored. A frame is sent the services its
scenes were granted and no others, and the runtime gives each scene its own
(`settingAt` in `js_runtime/app_runtime.nim`). No scene can ask for `custom`
itself.

FrameOS 2026.12.8 and later. An older frame ignores the group, and the field
stays empty. The cloud does not send it to one: the board would drop it and
keep the answer's ETag, then be told after its update that nothing changed.

Not yet: typing one on the frame's own Service keys page, or saving one in the
phone apps. A store scene installed from a phone gets it once it is allowed in
the frame's settings in the browser.
