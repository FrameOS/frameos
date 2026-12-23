# The frame's Local API

A Raspberry Pi, Linux or Android frame runs a small HTTP server of its own, on
port 8787. Anything on the same network can use it to turn the screen on and
off, switch scenes or fetch the picture: Homey, Home Assistant, a shell script.
It works the same whoever manages the frame (FrameOS Cloud, a self-hosted
backend, nobody), and nothing goes through the internet.

This is about devices reaching the frame. Scenes reaching devices on your
network is **Local network access**, another setting ([lan-access.md](lan-access.md)).

## Get the address and the access key

On the frame's own screen (FrameOS 2026.12.8 or newer): open the settings
(swipe down from the top), then **Local API**. It shows the address and, once
you press **Show access key**, the key, with a QR code that opens the frame's
control page with the key in its link. The key goes away when you leave the
page, and after five minutes.

- **A frame managed by a self-hosted backend** also has the key in the
  backend: the frame's settings, "HTTP API on frame".
- **A frame managed by FrameOS Cloud** has it on the frame only. The cloud does
  not have the key and cannot show it.
- **A frame you cannot tap, with no keys or mouse, or on an older FrameOS**:
  turn on **QR Control Code** in its settings, scan the code, and copy what
  follows `k=` in the link. Turn the code off again after.

## Use it

```sh
curl -X POST http://<ip>:8787/event/turnOn \
  -H "Authorization: Bearer <access key>"
```

The answer is `{"status": "ok"}`; a wrong key gets a 401. Events worth sending:

| Event | What it does | JSON body |
|---|---|---|
| `turnOn` | turns the screen on | |
| `turnOff` | turns the screen off | |
| `toggleScreen` | the other one of the two | |
| `render` | renders the scene again | |
| `setCurrentScene` | shows another scene | `{"sceneId": "<scene id>"}`, and `"state": {…}` to set its fields |
| `setSceneState` | sets fields of the scene showing | `{"state": {"<field>": "<value>"}}` |

With a body, send `Content-Type: application/json` too. Every event and its
body is in [events.md](events.md). Not every panel can be turned off: an
e-paper frame keeps its picture.

`GET /image?k=<access key>` is the picture on the frame, and `GET
/states?k=<access key>` the scenes' fields and the id of the scene showing. A
key in a link ends up in histories and logs, so use the header for events.

## What the key can and cannot do

The access key is `http:write` in [events-contract.json](events-contract.json);
the frame's admin login, and a self-hosted backend's own key, are `http:admin`.

| | Access key (`http:write`) | Admin (`http:admin`) |
|---|---|---|
| Turn the screen on and off, render, switch scenes, set a scene's fields | yes | yes |
| Press keys and tap the screen, set the volume | yes | yes |
| Fetch the picture and the scenes' fields (secret ones masked) | yes | yes |
| Restart FrameOS, reboot | no | yes |
| Push scenes, read the scenes' code, reload the settings | no | yes |
| Change the frame's settings, on the admin panel or by taps on its screen | no | yes |

Under `protected` access anyone on the network can fetch the picture without a
key; under `public` nobody needs one for anything in the first column.

The key is sent in the clear over `http`. Keep port 8787 inside your network,
never forwarded from the internet, or use the frame's HTTPS port
([native-https.md](native-https.md)).

## Make a new key

**New access key** in the same place on the frame, pressed twice, or
**Regenerate** in a self-hosted backend's settings for the frame, then deploy.
The old key stops working at once: every automation, bookmark and scanned link
that uses it breaks until it gets the new one. On a frame a backend manages the
button is the backend's alone, because its next deploy writes its own key back.

## How it is kept off everything else

For whoever changes this:

- The key is `frameAccessKey` in frame.json, minted at the runtime's first
  start (`frame_access_key.nim`). It never goes to the cloud, into a log line
  or into a scene. A reveal button in the cloud would be a decision of its own.
- The page gets it as `localApi` of the page's facts
  (`frame_settings_linux.nim`), `key` and `link` only while it was asked for
  (`showAccessKey`, `AccessKeyShownSeconds`). An app's
  `frameos.frame('read')` has no `localApi`, and `showAccessKey` and
  `newAccessKey` are refused to it.
- While it shows no picture is kept: not for `GET /image`, a scene snapshot or
  the cloud's `image_get`, and not from an e-ink driver's own copy of the panel
  (`runner.nim` `secretShown`, `test_runner_loop.nim`). A frame whose device is
  only a picture is never offered it.
- A press that came in over the HTTP API with the access key finds none of the
  page's buttons (`docs/scene-settings.md`).

**An ESP32 has none of this.** Its HTTP API takes the backend's key or the
admin login and has no access key, so its frame page has no Local API row and
the cloud shows no section for it.
