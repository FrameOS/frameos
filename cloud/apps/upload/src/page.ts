// The one page a phone opens: type the code (or come from the QR code with
// it in the address), pick files, watch them reach the frame. Everything is
// in it: no font, script or picture from anywhere else, nothing counted.
import { uploadPage, type PageInit } from "./client";

const ICON =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="5" fill="#1d5c96"/><path d="M9 16h6v-5h3l-6-6-6 6h3zm-3 2h12v1.5H6z" fill="#fff"/></svg>',
  );

const CSS = `
:root { color-scheme: light dark; --page: #eef1f4; --card: #fff; --ink: #1c2533; --muted: #5d6b7e; --line: #d5dce4;
  --accent: #1d5c96; --accent-ink: #fff; --ok: #17714a; --bad: #b42318; --track: #dfe5ec; }
@media (prefers-color-scheme: dark) { :root { --page: #11161d; --card: #1b222c; --ink: #e8edf3; --muted: #9aa8ba;
  --line: #2c3644; --accent: #5aa0e0; --accent-ink: #0b1520; --ok: #4cc38a; --bad: #ff7a6b; --track: #2c3644; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--page); color: var(--ink); font: 16px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
main { max-width: 34rem; margin: 0 auto; padding: 1.25rem 1rem 2rem; display: flex; flex-direction: column; gap: 1rem; }
header { display: flex; align-items: center; gap: .75rem; }
header img { width: 2.5rem; height: 2.5rem; }
header h1 { margin: 0; font-size: 1.35rem; }
header p { margin: 0; color: var(--muted); font-size: .9rem; }
.card { background: var(--card); border-radius: 1rem; padding: 1.1rem; display: flex; flex-direction: column; gap: .8rem; }
[hidden] { display: none !important; }
label.title { font-weight: 600; }
#code { font: 600 2rem/1 ui-monospace, "SF Mono", Menlo, Consolas, monospace; letter-spacing: .15em; text-align: center;
  text-transform: uppercase; width: 100%; padding: .8rem; border-radius: .75rem; border: 2px solid var(--line);
  background: var(--page); color: var(--ink); }
#code:focus { outline: none; border-color: var(--accent); }
button { font: inherit; cursor: pointer; }
.primary { background: var(--accent); color: var(--accent-ink); border: 0; border-radius: .75rem; padding: .8rem 1rem; font-weight: 600; }
.primary:disabled { opacity: .6; }
.link { background: none; border: 0; color: var(--accent); padding: .2rem 0; font-weight: 600; }
.error { color: var(--bad); margin: 0; font-weight: 600; }
.error:empty { display: none; }
.hint, footer { color: var(--muted); font-size: .9rem; margin: 0; }
footer a { color: inherit; }
.frame { display: flex; align-items: center; gap: .75rem; }
.frame svg { width: 2.25rem; height: 2.25rem; flex: none; color: var(--accent); }
.frame div { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.frame strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.frame span { color: var(--muted); font-size: .9rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.frame .live { flex: none; font-size: .8rem; font-weight: 700; color: var(--ok); }
.frame .live.away { color: var(--bad); }
.drop { display: flex; flex-direction: column; align-items: center; gap: .3rem; padding: 1.6rem 1rem; border: 2px dashed var(--line);
  border-radius: 1rem; text-align: center; cursor: pointer; }
.drop.over { border-color: var(--accent); }
.drop svg { width: 2.5rem; height: 2.5rem; color: var(--accent); }
.drop strong { font-size: 1.1rem; }
.drop span { color: var(--muted); font-size: .9rem; }
.check { display: flex; gap: .6rem; align-items: flex-start; font-size: .9rem; color: var(--muted); }
.check input { margin-top: .2rem; width: 1.1rem; height: 1.1rem; flex: none; }
#list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: .6rem; }
#list li { background: var(--page); border-radius: .8rem; padding: .7rem .9rem; display: flex; flex-direction: column; gap: .35rem; }
.row-head, .row-foot { display: flex; align-items: baseline; gap: .75rem; }
.name { flex: 1; min-width: 0; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.size { color: var(--muted); font-size: .85rem; }
.status { flex: 1; font-size: .9rem; color: var(--muted); }
.status.ok { color: var(--ok); font-weight: 600; }
.status.bad { color: var(--bad); }
#list:empty { display: none; }
.track { height: .4rem; background: var(--track); border-radius: 1rem; overflow: hidden; }
.fill { height: 100%; background: var(--accent); }
`;

const FRAME_ICON =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2m0 2v12h16V6zm2 10 3-4 2 2.5 3-4 4 5.5z"/></svg>';
const UPLOAD_ICON =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M9 16h6v-6h4l-7-7-7 7h4zm-4 2h14v2H5z"/></svg>';

export function renderPage({ code, nonce, site }: PageInit & { nonce: string; site: string }): string {
  const init: PageInit = { code };
  const script = `(${uploadPage.toString()})(${JSON.stringify(init).replace(/</g, "\\u003c")});`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Upload to frame</title>
<link rel="icon" href="${ICON}">
<style nonce="${nonce}">${CSS}</style>
</head>
<body>
<main>
  <header>
    <img src="${ICON}" alt="">
    <div><h1>Upload to frame</h1><p>Send files from this phone to a FrameOS frame</p></div>
  </header>

  <form id="join" class="card" autocomplete="off">
    <label class="title" for="code">The code on the frame</label>
    <input id="code" name="code" inputmode="text" autocapitalize="characters" autocorrect="off" spellcheck="false"
      maxlength="7" placeholder="K7Q 4MX" aria-describedby="join-hint">
    <button id="join-button" class="primary" type="submit">Connect</button>
    <p id="join-error" class="error" role="alert"></p>
    <p id="join-hint" class="hint">Open the <strong>Upload to frame</strong> scene on your frame: it shows a QR code to scan, and this code beside it.</p>
  </form>

  <section id="send" class="card" hidden>
    <div class="frame">${FRAME_ICON}<div><strong id="frame-name"></strong><span id="frame-folder"></span></div><span id="frame-live" class="live"></span></div>
    <label id="drop" class="drop">
      <input id="files" type="file" multiple hidden>
      ${UPLOAD_ICON}
      <strong>Choose files</strong>
      <span id="rules"></span>
    </label>
    <label id="shrink-row" class="check" hidden><input id="shrink" type="checkbox"><span id="shrink-text"></span></label>
    <p id="send-error" class="error" role="alert"></p>
    <ul id="list"></ul>
    <button id="leave" class="link" type="button">Send to another frame</button>
  </section>

  <section id="ended" class="card" hidden>
    <p id="ended-text"></p>
    <button id="again" class="primary" type="button">Type a code</button>
  </section>

  <footer>Files go to the frame through ${escapeHtml(site)}. They are held in its memory only until the frame has them,
    30 minutes at most, and written nowhere else on the way. <a href="https://frameos.net" rel="noopener">FrameOS</a></footer>
</main>
<script nonce="${nonce}">${script}</script>
</body>
</html>
`;
}

function escapeHtml(text: string) {
  return text.replace(/[&<>"']/g, (letter) => `&#${letter.charCodeAt(0)};`);
}
