# Upload to frame

Files from a phone to a frame, without a cable, an account or an app: the
frame shows the **Upload to frame** scene (`repo/scenes/samples/Upload to
frame`), which draws a QR code and a code of six letters and digits; a phone
scans the one or opens **upload.frameos.net** and types the other, picks
files, and they land in a folder of the frame's assets, where the Files
scene, a gallery or a font finds them.

Between the two is the upload relay (`cloud/apps/upload`), a small service of
its own on the cloud's host. It is no part of either control plane: a frame
reaches it whoever manages the frame (the cloud, a backend, nobody), and the
scene's **Upload service** field points it at another one.

## What the relay keeps, and why so little

The relay holds everything in its process's memory: the sessions, the codes,
the phones that typed one, and each file from the moment its upload starts
until the frame says it has it. No database, no disk, no object store, no
log of names, codes, tokens or addresses (counts and sizes only). A file is
let go when the frame settles it, when the phone takes it back, or 30 minutes
after it came in, whether or not the frame is still taking it; a session ends 15 minutes after
its frame stopped asking, and its code after 24 hours at most. A restart
forgets all of it, which costs a frame showing the scene a new code.

That is also what it costs to run: no storage to pay for and nothing to clean
up, only the memory it is given (`UPLOAD_MAX_MEMORY_MB`, 256 by default) and
the bandwidth of each file twice (in from the phone, out to the frame).

Where it is deployed, nginx must not buffer request bodies to disk on the way
in (`proxy_request_buffering off`, cloud/docs/deployment.md "Upload relay"),
or the promise on the page ("written nowhere else on the way") is not kept.

### Why not peer to peer

WebRTC would keep the relay out of the bytes altogether, but a frame has no
WebRTC: an ESP32's runtime has no DTLS, SCTP or ICE, and a Pi's has none
either. A phone's browser cannot reach a frame on its own network either: the
page is https, the frame plain http on a private address, and browsers block
that. End-to-end encryption (a key in the QR code's fragment) would hide the
bytes from the relay, but decrypting in a scene's JavaScript is far too slow
on an ESP32 (not measured for AES; JavaScript there runs some hundreds of
times slower than on a desktop), and a native for it is flash the image does
not have to spare (docs/esp32-image-size.md). The protocol leaves room for it: a frame that can
decrypt would say so when it opens a session, and the page would encrypt.

## Abuse and limits

The relay is no file host: only the frame that opened a session can download
its files (a bearer token it alone holds), each file goes to that one frame
and is gone once there, and the phone that sent it alone hears what became of
it. What stops the rest:

| What | Limit |
| --- | --- |
| A file | the frame's own maximum (the scene's **Largest file**, 25 MB by default), never more than `UPLOAD_MAX_FILE_MB` (50) |
| Its kind | the scene's **Files it takes**: the relay refuses another extension before a byte is held, and the frame checks again |
| Files waiting for one frame | 30, and 200 MB |
| All one code carries | 2 GB; then the frame opens a new session |
| Phones on one code | 20 (the one gone longest makes room) |
| Everything held at once | `UPLOAD_MAX_MEMORY_MB`: past it an upload is answered 503 with `Retry-After`, and the page tries again by itself. A file counts until the last answer sending its bytes is through |
| Held at once for one address | half of that, 128 MB by default (at least one whole file): past it an upload is answered 429, and the page tries again by itself |
| An upload | 30 minutes, and a minute without a byte ends it |
| One answer with a file's bytes | 10 minutes |
| Wrong codes from one address | 10 in 10 minutes, then that address may not try for the rest of them, the right code included |
| Codes asked for by one address | 60 an hour |
| Uploads from one address | 300 files and 4 GB an hour |
| A frame's questions | 300 a minute |

Addresses are counted the way auth-web counts them (an IPv6 address by its
/64, `RATE_LIMIT_TRUSTED_PROXY_COUNT`), in the relay's memory, for at most an
hour. A code is 6 characters of 31 (no 0, O, 1, I or L): about 887 million, so
guessing one that is live at ten tries per address per ten minutes is not a
way in. Someone who can see the frame can send it files: that is the point,
and the scene's **New code** ends a code that went further than it should.

The page sends a file with `Content-Type: application/octet-stream` and
`Content-Disposition: attachment` whatever the phone called it, under a strict
Content Security Policy (its own script and style by a nonce, nothing from
elsewhere), and asks search engines to keep away.

## The scene

One JSX app (`app.tsx`, the protocol in `uploads.ts`), with its fields:
**Folder in the assets** (`Uploads`; **Change** on the screen picks one from
the assets' folders, or makes one), **Files it takes**, **Largest file**,
**A file that is already there** (kept and the new one numbered, or
replaced), **Name on the phone**, **Upload service** and **Contrast**. Its
private disk fields are the session and the inbox (the file coming in, the
last ones in, and the files settled lately, so a lost answer is settled again
rather than a file taken twice).

Before it asks for a code the scene writes and deletes a file of two bytes in
the assets folder. Where that fails (a board with a card slot and no card in,
a full disk) it shows why and **Check again** in place of the codes, and a code
it still had stops working: nobody sends a file the frame would lose. It tries
again every minute, and after any file that failed.

Each render asks the relay what came in (at once while there is something,
every 2 s while a phone has the page open, every 5 s otherwise, every 10 s at
least on e-paper, where a changed picture is a refresh), then takes each file
a range at a time with `frameos.httpRequest` and writes it with
`writeAsset` / `appendAsset`: 64 KB a request on an ESP32, 512 KB elsewhere,
so a file bigger than the board's memory comes in whole. It never takes the
relay's word for a file's name, folder or kind: a name is made one the assets
folder takes on every frame (accents off, `/` and the rest made `_`), and the
kind and size are checked again. `test_upload_to_frame_scene.nim` holds it to
a relay played by the HTTP hook.

## The wire

JSON both ways; errors are `{ error, message }` with the status, and
`Retry-After` where waiting helps.

### The frame

The frame API answers any origin (`Access-Control-Allow-Origin: *`), so the
runtime in a browser (the preview, the playground) uses it too. A session's
calls carry `Authorization: Bearer <token>`.

- `POST /api/frame/sessions` `{ name, folder, accept, maxBytes, width, height }`
  (all optional; `accept` a list of extensions or null for any file) →
  `201 { id, token, code, url, site, expiresAt, maxBytes, next }`. `url` is
  what the QR code holds (`https://upload.frameos.net/K7Q4MX`), `site` what
  the screen says to open.
- `POST /api/frame/sessions/{id}` with the same body, any of it →
  `200 { code, expiresAt, files: [{ id, name, size, type }], phones, uploading, next }`:
  the files waiting for the frame, how many phones have the page open, whether
  one is sending, and in how many seconds to ask again. `404` once the session
  is over: open a new one.
- `GET /api/frame/sessions/{id}/files/{fileId}` with `Range: bytes=a-b` →
  `206` and those bytes (`200` whole without a range, `416` past the end).
- `POST /api/frame/sessions/{id}/files/{fileId}/done` `{ savedAs }` or
  `{ error }` → `200 { state }`: the frame has it (under that name), or did
  not keep it (the phone is told why). The relay lets go of it either way.
- `DELETE /api/frame/sessions/{id}` → `204`: the code stops working.

### The phone

Same origin only. After the join, calls carry `Authorization: Bearer <ticket>`.

- `GET /` and `GET /{code}`: the page (the code from the QR code in its
  address, in any case).
- `POST /api/phone/join` `{ code }` → `200 { ticket, code, expiresAt, frame: { name, folder, accept, maxBytes, width, height } }`,
  `404` for a code no frame shows, `429` after too many wrong ones.
- `PUT /api/phone/files?name=…&type=…` with the file as the body and its
  `Content-Length` → `201 { id }`; `411`, `413`, `415`, `429`
  (`frame_behind`: wait for the frame), `503` (`busy`: the relay's memory is
  full).
- `GET /api/phone/status` → `200 { code, expiresAt, frameSeenAgo, frame, files: [{ id, name, size, state, done, savedAs, error }] }`,
  this phone's files alone; `state` is `uploading`, `waiting`, `arriving`,
  `saved`, `refused`, `failed`, `expired` or `cancelled`, and `done` the bytes
  sent, then the bytes the frame has taken.
- `DELETE /api/phone/files/{id}` → `204`: taken back before the frame has it.

The page can also make pictures the frame's size before sending them (a
canvas, a JPEG at 0.9): off unless the person ticks it, because it drops what
the camera wrote in the file, and a photo is otherwise kept exactly as sent.

## Running one of your own

`pnpm --filter @frameos-cloud/upload build` makes one file,
`cloud/apps/upload/dist/index.cjs`, that needs Node 22 and nothing else:
`UPLOAD_PUBLIC_URL=https://upload.example.com node dist/index.cjs`, behind a
proxy that gives it https. Point the scene's **Upload service** at it. The
settings are in cloud/docs/deployment.md "Upload relay".
