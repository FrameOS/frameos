# Local network access

On a cloud-managed frame, scenes may not reach addresses on the frame's own
network (a Home Assistant at `homeassistant.local:8123`, a NAS, a camera,
anything at `192.168.x.x`) unless the frame's **local network access** is on.
The scenes were installed by the cloud, and the frame sits inside the owner's
LAN: without the block, a compromised account or a malicious store scene is an
SSRF pivot onto the router and every device that trusts the wire. The owner
turns it on in the frame settings, with a code the frame draws on its panel.
(Devices on the network calling the frame is the other way around:
[local-api.md](local-api.md).)

Standalone frames and frames managed by a self-hosted backend have no such
block. They run their owner's own scenes next to the owner's own services, and
what they may reach is the network's call. The switch is not a permission an
app or a scene asks for either (weighed and dropped on 2026-10-17: scenes nest
and copy apps, and no rule can tell from a hostname which local device a scene
should reach).

What a self-hosted backend fetches for a frame's scenes follows the same rule:
the editor's live preview (its `scene_preview_proxy`, which relays a
previewed scene's HTTP past the browser's CORS) and a render on the backend
(`docs/server-rendering.md`) reach the LAN for a frame with hardware, since
the frame itself would. A virtual frame has no network of its own, so it
reaches public addresses only until **Local network access** is on in its
settings (`network.allowLocalNetworkAccess`, no code: the backend is the
owner's). `false` refuses private ranges on any frame. The preview's relay
never reaches the backend host's own loopback or link-local addresses
(`preview_network_policy` in `backend/app/utils/embedded_render.py`). The
cloud's preview proxy stays public-only: the cloud is not on the frame's
network.

Which way a preview's request goes first is the page's call
(`frameos/tools/wasm/frameos_library.js`): a backend's pages send every
request through the frame's proxy without a direct try (`proxyFirst`), since
it reaches what the frame reaches and a try from the browser only adds a CORS
error to the console; the cloud's go from the browser first and through its
proxy only for an origin that failed there, once per origin. A proxy that
refuses a host names the rule in `X-FrameOS-Proxy-Refused` (`local-network`:
the frame's switch would let it through; `public-only`: the cloud's; `host`:
nothing would), and the scene gets the words instead of a bare 403: for
`local-network` the same sentence as a frame's own refusal below.

The switch is one extra layer, not the security boundary. Devices the frame
should never reach belong on a different network or VLAN.

## What is blocked, and when

The block is armed while the frame is cloud-managed, or still runs scenes the
cloud pushed after losing the link (the device stamps who installed its scenes:
`"source": "cloud"` in `state/uploaded.json`, a top-level `"source"` in the
ESP32's `/state/scene-index.json`), and local network access is off. A frame
linked by hand after it was in use keeps it on ("A link made by hand keeps
it" below). Pi:
`refreshLocalNetworkPolicy` in `frameos/cloud/hub_client.nim`, applied before
the first render. ESP32: `apply_network_policy` in `fos_cloud.c`.

It refuses a scene's request when the target resolves to a private or local
address: loopback (`127/8`, `::1`), RFC1918 (`10/8`, `172.16/12`,
`192.168/16`), link-local (`169.254/16`, `fe80::/10`), CGNAT (`100.64/10`),
`0.0.0.0/8`, broadcast and multicast, IPv6 ULA, and IPv4 wrapped in IPv6. The
check is on the resolved address, every redirect hop is checked again, and the
connect goes to the address that was checked: the Pi's client connects by
address, and the ESP32 pins the connect through lwIP's resolve hook
(`fos_netguard_pin_t`), so a DNS-rebinding name that answers public and then
private cannot slip through. What hands a URL to a child process (a video's
and a sound's ffmpeg) passes the same check, is pinned to the checked address
(`frameos/spawn_guard.nim`), and the child is held at every connect it makes
after that ("A child process" below). Pi: `isPrivateNetworkAddress` /
`enforceLocalNetworkPolicy` in `frameos/utils/http_client.nim`. ESP32:
`fos_netguard.c`, enforced in `frameos_nim_glue.c`. Keep the two classifiers
in step.

The provider's own API endpoint stays reachable by exact `host:port`, so a
development provider on the LAN works.

A refused request fails the node with

```
Local network access is off for this frame, so homeassistant.local (192.168.1.5) cannot be reached. Turn on local network access in the frame settings.
```

The prefix `Local network access is off for this frame` is what the SPA's logs
panel matches to offer a "Turn on local network access" link. A name that does
not resolve is not a block; it fails as `could not resolve <host>`.

## A child process

A video or a sound from the network is read by ffmpeg, a program of its own
(`docs/video.md`), and what that opens after its first request the runtime
never sees: an HTTP or an RTSP redirect, a name it resolves itself. ffmpeg
follows a redirect wherever it leads and has no option against it, in any
version. So while the block is on, a child that is given a scene's URL is
started through the runtime's own binary,

```
frameos net-guard --reach <address>:<port> -- ffmpeg ...
```

which holds the program at the kernel and then becomes it
(`frameos/net_guard.nim`): the same process, pipes and signals, so whatever
starts, reads and stops a video does so as before. A seccomp filter hands
each connect, and each datagram that names an address, to a supervisor
(`frameos/net_guard/fos_net_guard.c`), which puts the address to the rule
above (`isPrivateNetworkAddress`, the one copy of it) and lets the call go on
or fails it with `EACCES`. A held child reaches

- the address its URL was checked against, on that port (`--reach`: the
  provider's own endpoint may be a private one),
- port 53 of the frame's own resolvers (`/etc/resolv.conf`; a home's resolver
  is its router): it resolves the names a redirect sends it to,
- and whatever a scene's own request may reach.

Anything else is refused, and the video or the sound fails with the sentence
above, naming the address. A redirect to a public address is followed.

- **With the block off nothing of this runs**: the child is started as it
  always was (`guardedCommand` hands back the command it was given), and so
  is one that plays a file.
- **Where the kernel cannot hold a child, none is started** for a URL (it
  takes seccomp's user notification with "go on", Linux 5.5; a container that
  listens on seccomp itself is in the way too). The video fails with `Local
  network access is off for this frame, and this system cannot hold a video
  or a sound from the network to that`, and turning local network access on
  plays it. Files play either way.
- **It holds a trusted program that untrusted data steers** (a URL, a
  redirect, a DNS answer), not hostile code: the kernel reads the address
  again after the supervisor did, so code that rewrites it in between gets
  past. Code running in the child has the frame's user already.
- **A resolver's port 53 is open to a held child** whatever it sends there:
  a redirect can point an HTTP request at it, which a DNS server drops.
- Not on an Android frame, whose app plays and follows no redirect off the
  host the runtime checked (`StreamSource.java`, docs/audio.md "A stream
  through the frame's network rules"), and not the ESP32, which starts no
  programs.

A new program the runtime starts with a scene's URL is started through
`guardedCommand` with the target's `reach` (`spawn_guard.nim`);
`test_video_guard.nim` reads the video and sound modules for a child that is
not, and plays through a redirect with a real ffmpeg.

## Turning it on: the code on the panel

Turning local network access on needs someone in front of the frame:

1. The frame settings' "Local network access" section on FrameOS Cloud asks
   the frame for a code (on a Pi, the frame's admin API can too).
2. The frame draws a six-digit code on its panel, labeled "Local network access
   code".
3. The person types it into the same page, which sends it to the frame.
4. The frame checks it, turns local network access on, and repaints without
   the code.

The code is six uniform digits from the device's RNG, compared in constant
time, single use, good for 300 seconds and five tries. Across codes the frame
takes at most ten wrong ones a window; after that both a new code and a typed
one answer `rate_limited` until the window is over, so asking for code after
code cannot become a brute force. The first window is an hour, counted from
its first wrong code. Each window that saw a wrong code makes the next one
twice as long, up to 128 hours, and thirty days without a wrong code make it
an hour again: ten guesses an hour for ever were one frame in twelve a year
for whoever only kept asking, and are one in 1,350 this way, while somebody
who mistypes now and then never meets the limit (a window still takes ten).
The count outlives a runtime restart or a reboot (the state file on the Pi,
RTC memory on the ESP32), since the cloud could send those, and the ESP32
counts the time on its RTC, not on the clock SNTP sets. It is never in an API
response, a log line or a command listing. It is drawn onto the panel only and
never leaves the frame as an image:

- Pi: a white band across the middle with the label and the digits in black,
  drawn after the render is stored, so `image_get`, scene snapshots and
  `GET /image` (which then skips the driver's own PNG, the one e-ink drivers
  build from what they last sent to the panel) show the scene without it, and
  the `http.upload` driver gets the image without it.
- ESP32: drawn into the packed buffer just before the blit and taken out again
  before the snapshot that `/image`, `image_get` and the image push all read.

Any end of a challenge (the right code, the fifth wrong one, expiry, a new
challenge, local network access turned off) repaints the panel, so the code
does not stay up for the next person walking past. On the Pi the runner's
sleep loop compares the text it last drew with the one it should show and
repaints when they differ; on the ESP32 a generation number does the same. A
battery ESP32 stays awake while a code is up. A frame whose output is not a
physical panel (`web_only`, `http.upload`) has nowhere to show a code and
answers `no_panel`, so local network access cannot be turned on there. Nor
does a Samsung EMDX (`samsung.em32dx`, `samsung.em13dx`): it is a panel, but
it downloads its picture from the frame over plain HTTP on the LAN, which is
an image leaving the frame.

Turning it **off** needs no code, and clears a code that is showing. On an
ESP32 the USB console's `set allow_local_network 1` turns it on directly: the
cable is physical presence.

## Where the value lives

| | Truth | What the cloud reads |
| --- | --- | --- |
| Pi / Linux | `state/local_access.json` `allowLocalNetworkAccess` (`frameos/local_access.nim`), never written to `frame.json`; a `frame.json` `network.allowLocalNetworkAccess: true` from before the ceremony still counts while the state file has no value | `hardware.lanAccess` in hello and every `state` |
| ESP32 | NVS `allow_lan` (`fos_config.c`), off when absent | `hardware.lanAccess` in hello and every `state` |
| FrameOS Cloud | | `frames.hardware.lanAccess`, exposed as `lan_access` on the frame (`null` = firmware too old to report it) |

A cloud frame is off until someone turns it on, unless it was linked by hand
while it was already in use (below).

## A link made by hand keeps it

A standalone frame's scenes reach the local network. When its owner links it
to the cloud afterwards, local network access is turned on as the frame
enrolls, so a Home Assistant remote goes on working. The frame logs
`lan_access:kept`, the cloud shows the switch on, and turning it off there
works as ever.

| Link | Local network access |
| --- | --- |
| The frame page's Link to cloud (Pi, ESP32) | kept |
| A Pi's admin page: link code, claim token, or letting the cloud manage an existing link | kept |
| At setup: a claim token from the flasher, an SD card or the setup portal, and the portal's link code | off |
| Any, while the frame still runs scenes a cloud pushed before | as it was: the block was on, so there is nothing to keep |

The first two are somebody at the frame, or with its admin login, who could
have run any scene on it with the network open. No provider verb leads here:
the frame decides, before it is managed, and tells the cloud
(`keepLocalNetworkAccess` in `cloud/enrollment.nim`, `link_keep_lan_access` in
`fos_cloud.c`; keep the two alike). If the value cannot be saved it stays off.

## Routes and verbs

FrameOS Cloud (the SPA calls these):

- `POST /api/frames/{id}/lan_access/challenge` -> `{status: "shown",
  expires_in_seconds}` or `{status: "queued"}` (the frame did not answer within
  the wait, e.g. it is asleep; the code appears when it wakes). Errors
  `{detail, error}`: `no_panel`, `rate_limited`, `challenge_failed`,
  `unsupported` (firmware too old), `timeout`, `unreachable`.
- `POST /api/frames/{id}/lan_access` `{enabled, code?}` -> `{status:
  "applied", lan_access}` or `{status: "queued"}`. Errors carry the device's
  token.

They queue two device verbs (`docs/cloud-frames-contract.json`):

- `lan_access_challenge` `{}` -> ack, or `no_panel`, `rate_limited`,
  `challenge_failed`.
- `lan_access_set` `{enabled, code?}` -> ack, or `invalid_lan_access`,
  `code_required`, `invalid_code`, `code_expired`, `too_many_attempts`,
  `rate_limited`, `persist_failed`. The device sends a fresh `state` when the
  value changes, whoever changed it.

The Pi's own admin API, with an admin session: `GET /api/network/local-access`,
`POST /api/network/local-access/challenge` `{scope?}`,
`POST /api/network/local-access` `{enabled, code?, scope?}`. `scope:
"shellApps"` is the same ceremony for running Chromium unsandboxed as root.
The frame page's **Link to backend** shows the same kind of
code with the scope `adopt`, which only the frame page starts, only the frame
page draws (never the overlay) and only `POST /api/adopt` takes
(`docs/scene-settings.md` "Connecting the frame"); neither the admin API's
challenge nor a control plane's verb can ask for one. It and the page's cloud
link code are presence codes too, kept out of every image the other way
round: while one is under way the frame keeps no picture at all.

`set_settings` never carries local network access
(`docs/cloud-frames-fixtures.json` pins it), and the bulk settings save on the
frame ignores it.
