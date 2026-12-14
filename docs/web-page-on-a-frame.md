# Show a web page on a frame

A frame does not run a web browser. To show a page as it looks in one (a
Grafana or Home Assistant dashboard, a status page), let a small server on your
network take the picture, and show that picture with the **Image from URL**
scene.

This works on every frame that draws its own scenes or has a self-hosted
backend draw them: an ESP32, any Raspberry Pi, and a Buildroot image. It does
not work on a frame whose scenes FrameOS Cloud draws, because the cloud cannot
reach your network.

It replaces the Chromium Screenshot scene, which ran the browser on the frame
itself and needed Raspberry Pi OS with at least 1 GB of memory.

The servers below are other people's projects, not part of FrameOS.

## 1. Run a screenshot server

Any computer that is always on will do, such as the one that runs the FrameOS
backend.

| For | Server |
|---|---|
| Most web pages | [url-to-png](https://github.com/jasonraimondi/url-to-png): images for 64-bit x86 and ARM |
| A page behind a login, or one that loads slowly | [screenshoter](https://github.com/mingalevme/screenshoter): takes cookies, headers, a password and a delay; its image is x86 only |
| A Home Assistant dashboard | [Puppet](https://github.com/balloob/home-assistant-addons/tree/main/puppet), a Home Assistant add-on: put a long-lived access token in its `access_token` option |

`url-to-png`, with Docker:

```
docker run -d --restart always --name url-to-png -p 3089:3089 \
  -e BROWSER_WAIT_UNTIL=networkidle \
  -e ALLOW_LIST=grafana.example.com \
  ghcr.io/jasonraimondi/url-to-png
```

- `BROWSER_WAIT_UNTIL=networkidle` waits until the page has stopped loading.
  Without it a dashboard can be photographed before its numbers are in. A page
  that has not stopped after 10 seconds is an error instead of a picture: raise
  `BROWSER_TIMEOUT` (milliseconds) for a slow one, and use `screenshoter` with
  `delay-ms` for one that never stops.
- `ALLOW_LIST` names the sites it may open, separated by commas, each exactly as
  it stands in the page's address: with the port if there is one
  (`192.168.1.30:3000`), and every subdomain by itself. Any other site is
  answered with "Access to this URL is forbidden". Leave it out to allow all of
  them.

**Keep the server on your own network.** None of the three asks for a password,
and whoever reaches it can take a picture of any page it can open, your router's
included.

## 2. Make the picture's address

Use the frame's size as the picture is shown, so 480 x 800 for an 800 x 480
frame that stands upright. Write the server's IP address instead of a name
ending in `.local`, which not every frame can look up.

| Server | Address |
|---|---|
| url-to-png | `http://192.168.1.20:3089/?url=https%3A%2F%2Fgrafana.example.com%2Fd%2Fhome&viewportWidth=800&viewportHeight=480&width=800` |
| screenshoter | `http://192.168.1.20:8080/take?url=https%3A%2F%2Fgrafana.example.com%2Fd%2Fhome&viewport-width=800&viewport-height=480&delay-ms=3000` |
| Puppet | `http://192.168.1.20:10000/lovelace/0?viewport=800x480` |

- The page's own address has to be URL-encoded (`https%3A%2F%2F…`), or the part
  after its first `&` is lost.
- `url-to-png` needs `width` as well as `viewportWidth`: without it the picture
  comes back 250 pixels wide. It makes no side longer than 1920 pixels.

Open the address in a browser first. If the picture is right there, it will be
right on the frame.

## 3. Show it

Install **Image from URL**, put the address in **Image URL**, and set **Refresh
interval in seconds**. The picture has to arrive within 30 seconds.

A frame managed by FrameOS Cloud reaches your network only while **Local
network access** is on in its settings (`docs/lan-access.md`).
