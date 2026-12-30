// Render one FrameOS scene frame to raw RGBA, headless, under Node.
//
// Used by the backend's ESP32 thin-client endpoint
// (app/utils/embedded_render.py): scenes for PSRAM-less boards render here —
// inside the same emscripten wasm runtime the browser live-preview uses —
// instead of on the device.
//
// Protocol: a single JSON object on stdin
//   {assetsDir, width, height, name, timeZone, settingsJson, scenesJson,
//    sceneId, statesJson, frameAssetsRoot, saveAssetsJson, assetsWriteBudget,
//    controlEventsJson, deviceInputJson, nowMs, frameJson, keptStateJson, packPanel}
// and width*height*4 bytes of RGBA on stdout on success (exit 0), followed by
// the panel's own bytes when `packPanel` asked and the frame's dither is Warm.
// All logs go to stderr; any failure exits non-zero with a message there.
// statesJson ({sceneId: stateObject}) seeds backend-persisted scene state;
// after a successful render the post-render state is reported on stderr as
// one `__FRAMEOS_SCENE_STATE__{"sceneId":...,"state":...}` line, which the
// Python caller parses (with `palette`, `nextSleep` and `refreshInterval`
// from bundles that report them). frameAssetsRoot is a host directory whose files are
// preloaded into the wasm MEMFS under /srv/assets, so scene apps that read
// frame assets (photo folders etc.) see them like on-device files.
// saveAssetsJson carries the frame's saveAssets config into the runtime;
// files that apps save during the render (saveAsset in apps.nim — OpenAI
// images, downloaded photos) land in MEMFS and are written back to
// frameAssetsRoot after the render, up to assetsWriteBudget bytes (the
// frame's remaining asset quota), reported on stderr as one
// `__FRAMEOS_SAVED_ASSETS__{"files":[...],"skippedOverBudget":n}` line.
// controlEventsJson ([{name, payload, origin}]) is the events a control plane
// sent a thin client since its last pull, and deviceInputJson ({nowMs,
// edges?, events?}) what it relayed: the Pico's button edges, an ESP32's
// events from its own producers, each with its origin; the scene hears both
// before the render. nowMs (epoch milliseconds) is the time the scene is told
// it is: a picture drawn ahead of a sleeping frame's wake
// (docs/server-rendering.md). frameJson ({eventMap?, palette?, colors?,
// pixelFormat?, gpioButtons?, rotate?}) is what else of frame.json the
// frame's own runtime keeps (frameos_wasm_set_frame). The state line also
// carries `palette`: a photo's own dither palette in effect after the render
// (["#rrggbb", …], [] for none), which the packer dithers to first.
// keptStateJson is what the frame's last render process kept for the next
// (frameos_wasm_kept_state): the UIs on the glass (the field with the
// keyboard, its text, how far a list scrolled), put back before anything lays
// them out, and what each app kept with frameos.remember. The state line
// carries what this render keeps as `keptState` (a JSON string, "{}" for
// nothing), from bundles that have the exports (docs/server-rendering.md
// "Kept between pulls"). `board` ({psramBytes, pixelFormat, rotate,
// firmware: [year, month, patch]}) renders as that ESP32, in the heap its
// panel leaves: the runtime works its ceiling out (the canvas rule); without
// one, `memoryCeilingBytes` is the render's ceiling.
//
// Sandbox posture: user scene code (QuickJS) runs inside the wasm module,
// never natively in Node. Its host hooks are logging and the synchronous
// XHR bridge (tools/wasm/frameos_library.js); the shim below implements
// that bridge so scene apps' HTTP works exactly like on a physical frame —
// the device fetches xkcd/weather/etc directly, and so does this. What scene
// HTTP may reach is the request's `networkPolicy` (the Python caller's
// scene_network_policy): public addresses only; those and the LAN and VPN
// ranges a physical frame rendered here could reach itself; or everything
// (`network.allowLocalNetworkAccess` on). Every hop of a redirect chain is
// resolved and classified before it is connected, credentials are dropped
// when a redirect leaves the origin, and the cloud metadata address is always
// refused. This is the
// third runtime scene code runs in (after the Pi and the ESP32) and it sits
// on the backend's own network — the HA add-on network or the host LAN — so
// it needs the same guard the other two have. The wasm module has no
// filesystem or socket access of its own (plain MEMFS, no NODERAWFS).

import { spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { dirname, join, relative, sep } from 'node:path'

// Synchronous XMLHttpRequest, as the emscripten HTTP bridge expects: each
// send() runs fetch() in a short-lived child Node so the blocking wait is
// outside this process' event loop.
const FETCH_CHILD_SCRIPT = `
const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const zlib = require('node:zlib');
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));

// Where an address is, for the frame's network policy
// (docs/server-rendering.md, "The scene's network"):
//   'private' — a LAN or VPN a frame itself could reach: 10/8, 172.16/12,
//               192.168/16, 100.64/10 (carrier NAT, Tailscale's range) and
//               fc00::/7;
//   'host'    — the backend host's own, never the frame's network: unspecified,
//               loopback, link-local (the cloud metadata service), 192.0.0/24,
//               benchmarking, multicast and reserved, and the IPv6 forms that
//               embed an IPv4 address (6to4, NAT64);
//   'public'  — every other address.
// 'private' and 'host' together are what the device runtimes refuse without
// local network access (frameos/src/frameos/utils/http_client.nim
// isLocalNetworkAddress, embedded fos_netguard.c).
function addressClass(address) {
  if (net.isIPv4(address)) {
    const [a, b, c] = address.split('.').map(Number);
    if (
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)             // 100.64/10 carrier NAT
    ) {
      return 'private';
    }
    if (
      a === 0 || a === 127 ||
      (a === 169 && b === 254) ||                    // link-local, cloud metadata
      (a === 192 && b === 0 && c === 0) ||           // 192.0.0/24
      (a === 198 && (b === 18 || b === 19)) ||       // benchmarking
      a >= 224                                       // multicast, reserved, broadcast
    ) {
      return 'host';
    }
    return 'public';
  }
  if (!net.isIPv6(address)) return 'host';
  const lower = address.toLowerCase();
  const mapped = lower.match(/^(?:0*:)*ffff:(\\d+\\.\\d+\\.\\d+\\.\\d+)$/) || lower.match(/^::ffff:([0-9a-f]+):([0-9a-f]+)$/);
  if (mapped) {
    if (mapped[2] !== undefined) {
      const hi = parseInt(mapped[1], 16);
      const lo = parseInt(mapped[2], 16);
      return addressClass([hi >> 8, hi & 255, lo >> 8, lo & 255].join('.'));
    }
    return addressClass(mapped[1]);
  }
  if (lower === '::' || lower === '::1') return 'host';
  if (lower.startsWith('fd00:ec2::')) return 'host';      // AWS metadata, inside fc00::/7
  const firstWord = parseInt(lower.split(':')[0] || '0', 16);
  if ((firstWord & 0xfe00) === 0xfc00) return 'private';  // fc00::/7 unique local
  if ((firstWord & 0xffc0) === 0xfe80) return 'host';     // fe80::/10 link-local
  if ((firstWord & 0xff00) === 0xff00) return 'host';     // multicast
  if (firstWord === 0x2002) return 'host';                // 6to4 (embeds an IPv4)
  if (lower.startsWith('64:ff9b:')) return 'host';        // NAT64
  return 'public';
}

// What scene HTTP may reach (the Python caller decides, embedded_render.py
// scene_network_policy): 'public' only public addresses, 'private' the LAN
// and VPN ranges as well (a physical frame rendered on the server, which
// could reach them itself), 'all' everything but the cloud metadata address
// (network.allowLocalNetworkAccess on). A request from an older caller says
// allowLocalNetwork instead.
const NETWORK_POLICIES = ['public', 'private', 'all'];
function networkPolicyOf(request) {
  if (NETWORK_POLICIES.includes(request.networkPolicy)) return request.networkPolicy;
  return request.allowLocalNetwork === true ? 'all' : 'public';
}

const METADATA_HOSTS = new Set(['169.254.169.254', 'fd00:ec2::254', 'metadata.google.internal', 'metadata']);
const CROSS_ORIGIN_HEADERS = ['authorization', 'proxy-authorization', 'cookie', 'x-api-key'];

function refusal(address, policy) {
  if (METADATA_HOSTS.has(address)) return 'blocked: cloud metadata address';
  const where = addressClass(address);
  if (where === 'public' || policy === 'all') return null;
  if (where === 'private' && policy === 'private') return null;
  if (where === 'host' && policy === 'private') {
    return "blocked: the backend's own addresses (loopback, link-local, reserved) are off for this frame (network.allowLocalNetworkAccess)";
  }
  return 'blocked: local network access is off for this frame (network.allowLocalNetworkAccess)';
}

// The check sits in the socket's own lookup (node:http, not fetch): the
// addresses the connect gets are the ones classified here, so a name cannot
// answer a first lookup with a public address and the connect's with a
// private one (DNS rebinding). A name with any refused address is refused as
// a whole.
function guardedLookup(policy) {
  return (hostname, options, callback) => {
    dns.lookup(hostname, { ...options, all: true, verbatim: true }, (error, records) => {
      if (error) return callback(error);
      if (records.length === 0) return callback(new Error('host did not resolve'));
      for (const record of records) {
        const reason = refusal(record.address, policy);
        if (reason) return callback(new Error(reason));
      }
      if (options && options.all) return callback(null, records);
      callback(null, records[0].address, records[0].family);
    });
  };
}

// What the lookup never sees: the scheme, a metadata host name, and a literal
// address, which the connect uses as is.
function checkTarget(url, policy) {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('blocked: only http(s) URLs');
  }
  const host = url.hostname.replace(/^\\[|\\]$/g, '').toLowerCase();
  if (METADATA_HOSTS.has(host)) {
    throw new Error('blocked: cloud metadata address');
  }
  if (net.isIP(host)) {
    const reason = refusal(host, policy);
    if (reason) throw new Error(reason);
  }
}

function sameOrigin(a, b) {
  return a.protocol === b.protocol && a.hostname.toLowerCase() === b.hostname.toLowerCase() &&
    (a.port || (a.protocol === 'https:' ? '443' : '80')) === (b.port || (b.protocol === 'https:' ? '443' : '80'));
}

const SKIPPED_HEADERS = new Set(['host', 'connection', 'content-length', 'transfer-encoding']);
// Who is asking, unless the scene said: node sends no User-Agent of its own,
// and an API that wants one (GitHub's, Wikipedia's, met.no's) refused every
// request of a frame rendered here while the board itself was answered
// (FrameOS-ESP32/1). The cloud's renderer sends the same (scene-render.ts).
const USER_AGENT = 'FrameOS/1 (rendered by its control plane)';

function requestOnce(url, method, headers, body, lookup, signal) {
  const outgoing = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!SKIPPED_HEADERS.has(name.toLowerCase())) outgoing[name] = value;
  }
  if (!Object.keys(outgoing).some((name) => name.toLowerCase() === 'user-agent')) outgoing['User-Agent'] = USER_AGENT;
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    const request = client.request(url, { method, headers: outgoing, lookup, signal }, resolve);
    request.on('error', reject);
    request.end(body);
  });
}

// frameos.httpRequest's headers, as "name: value" lines; a body that
// arrives decoded loses the length and encoding of the one that was sent.
function headerLines(response) {
  const decoded = /^(x-)?gzip$|^deflate$|^br$/.test(String(response.headers['content-encoding'] || '').trim().toLowerCase());
  let lines = '';
  for (let i = 0; i + 1 < response.rawHeaders.length; i += 2) {
    if (decoded && /^content-(encoding|length)$/i.test(response.rawHeaders[i])) continue;
    lines += response.rawHeaders[i] + ': ' + response.rawHeaders[i + 1] + '\\n';
  }
  return lines;
}

// What fetch did on its own: an encoded body arrives decoded.
function decodedBody(response) {
  const encoding = String(response.headers['content-encoding'] || '').trim().toLowerCase();
  if (encoding === 'gzip' || encoding === 'x-gzip') return response.pipe(zlib.createGunzip());
  if (encoding === 'deflate') return response.pipe(zlib.createInflate());
  if (encoding === 'br') return response.pipe(zlib.createBrotliDecompress());
  return response;
}

process.stdin.on('end', async () => {
  const req = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), req.timeoutMs || 30000);
  try {
    const policy = networkPolicyOf(req);
    const lookup = guardedLookup(policy);
    let url = new URL(req.url);
    let method = req.method;
    let headers = { ...(req.headers || {}) };
    let body = req.bodyBase64 ? Buffer.from(req.bodyBase64, 'base64') : undefined;
    let response;
    for (let hop = 0; ; hop++) {
      checkTarget(url, policy);
      response = await requestOnce(url, method, headers, body, lookup, controller.signal);
      if (![301, 302, 303, 307, 308].includes(response.statusCode)) break;
      const location = response.headers.location;
      if (!location) break;
      response.resume();
      if (hop >= 5) throw new Error('too many redirects');
      const next = new URL(location, url);
      if (!sameOrigin(url, next)) {
        for (const name of Object.keys(headers)) {
          if (CROSS_ORIGIN_HEADERS.includes(name.toLowerCase())) delete headers[name];
        }
      }
      if ([301, 302, 303].includes(response.statusCode) && method !== 'GET' && method !== 'HEAD') {
        method = 'GET';
        body = undefined;
      }
      url = next;
    }
    // The body as decoded, held to the cap while it arrives: a few kilobytes
    // of gzip inflate to gigabytes, and the parent's own cap (maxBuffer) sees
    // only what this child prints once it holds all of it.
    const maxBodyBytes = req.maxBodyBytes > 0 ? req.maxBodyBytes : 23 * 1024 * 1024;
    const parts = [];
    let total = 0;
    for await (const chunk of decodedBody(response)) {
      total += chunk.length;
      if (total > maxBodyBytes) {
        response.destroy();
        throw new Error('response body over ' + maxBodyBytes + ' bytes');
      }
      parts.push(chunk);
    }
    const bytes = Buffer.concat(parts);
    process.stdout.write(JSON.stringify({ status: response.statusCode, bodyBase64: bytes.toString('base64'),
      headers: headerLines(response) }));
  } catch (error) {
    process.stdout.write(JSON.stringify({ status: 0, error: String(error) }));
  } finally {
    // A pending timer would hold the child open after it has answered.
    clearTimeout(timer);
  }
});
`

// Set once the request has been read; the XHR shim is installed before that.
let NETWORK_POLICY = 'public'

// What one answer may be: the child's stdout is the body as base64 inside
// JSON (4 bytes for 3, plus the headers), so the body's cap sits under the
// pipe's, and the child holds itself to it while the body is still arriving.
const FETCH_CHILD_MAX_BUFFER = 32 * 1024 * 1024
const MAX_FETCH_BODY_BYTES = 23 * 1024 * 1024
// A render with no device ceiling and no word from its caller.
const DEFAULT_MEMORY_CEILING_BYTES = 256 * 1024 * 1024

class SyncXMLHttpRequest {
  open(method, url) {
    this._method = method
    this._url = url
    this._headers = {}
    this.status = 0
    this.response = null
    this.responseText = ''
  }
  setRequestHeader(name, value) {
    this._headers[name] = value
  }
  getAllResponseHeaders() {
    return this._responseHeaders || ''
  }
  send(body) {
    if (/^https?:\/\/(\[?fd00:ec2::254\]?|169\.254\.169\.254)([:/]|$)/i.test(this._url)) {
      throw new Error('blocked: cloud metadata address')
    }
    const request = {
      method: this._method,
      url: this._url,
      headers: this._headers,
      timeoutMs: this.timeout || 30000,
      bodyBase64: body ? Buffer.from(body).toString('base64') : '',
      networkPolicy: NETWORK_POLICY,
      maxBodyBytes: MAX_FETCH_BODY_BYTES,
    }
    const child = spawnSync(process.execPath, ['-e', FETCH_CHILD_SCRIPT], {
      input: JSON.stringify(request),
      maxBuffer: FETCH_CHILD_MAX_BUFFER,
      timeout: (this.timeout || 30000) + 5000,
    })
    if (child.status !== 0 || !child.stdout) {
      throw new Error(`fetch child failed: ${child.stderr || child.status}`)
    }
    const result = JSON.parse(child.stdout.toString('utf-8'))
    if (result.status === 0) {
      throw new Error(result.error || 'request failed')
    }
    this.status = result.status
    this._responseHeaders = result.headers || ''
    const bytes = Buffer.from(result.bodyBase64 || '', 'base64')
    if (this.responseType === 'arraybuffer') {
      this.response = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
    } else {
      this.responseText = bytes.toString('utf-8')
      this.response = this.responseText
    }
  }
}
globalThis.XMLHttpRequest = SyncXMLHttpRequest

// Defense in depth: the Python parent enforces the real timeout and kills
// us; this backstop covers a detached/orphaned harness.
const HARD_TIMEOUT_MS = 60_000
const killTimer = setTimeout(() => {
  process.stderr.write('embedded_wasm_render: hard timeout\n')
  process.exit(3)
}, HARD_TIMEOUT_MS)
killTimer.unref()

// What a scene and its runtime log goes to stderr, which the backend reads
// into its memory: a scene that logs in a loop wrote gigabytes there. The
// first MAX_LOG_LINES are passed on, each cut to MAX_LOG_LINE_CHARS, and the
// newest are kept to be written at the end (writeLastLogs), since the last
// lines are what says why a render failed. A line stays one line: the backend
// finds its own (`__FRAMEOS_…`) by how a line starts.
const LINE_BREAKS = /[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]+/g
const MAX_LOG_LINES = 1000
const MAX_LAST_LOG_LINES = 200
const MAX_LOG_LINE_CHARS = 8 * 1024
let logLines = 0
const lastLogs = []
function writeLog(prefix, line) {
  let text = String(line)
  if (text.length > MAX_LOG_LINE_CHARS) {
    text = text.slice(0, MAX_LOG_LINE_CHARS) + '…'
  }
  text = text.replace(LINE_BREAKS, ' ')
  logLines += 1
  if (logLines <= MAX_LOG_LINES) {
    process.stderr.write(`${prefix} ${text}\n`)
    return
  }
  lastLogs.push(`${prefix} ${text}\n`)
  // Cut in halves: a shift() a line is slow in the loop this is for.
  if (lastLogs.length >= 2 * MAX_LAST_LOG_LINES) {
    lastLogs.splice(0, lastLogs.length - MAX_LAST_LOG_LINES)
  }
}
function writeLastLogs() {
  const kept = lastLogs.splice(0).slice(-MAX_LAST_LOG_LINES)
  const dropped = logLines - MAX_LOG_LINES - kept.length
  if (dropped > 0) {
    process.stderr.write(`embedded_wasm_render: ${dropped} log lines left out\n`)
  }
  logLines = 0
  kept.forEach((line) => process.stderr.write(line))
}

function fail(message) {
  writeLastLogs()
  process.stderr.write(`embedded_wasm_render: ${message}\n`)
  process.exit(1)
}

async function readStdin() {
  const chunks = []
  for await (const chunk of process.stdin) {
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf-8')
}

const request = JSON.parse(await readStdin())
const { assetsDir, width, height } = request
// The scene's clock (docs/server-rendering.md "Deep sleep"): a picture drawn
// ahead of a sleeping frame's wake renders as of the wake's render time, so a
// clock face shows the minute the frame wakes into. Emscripten reads the wall
// clock through Date.now (`_emscripten_date_now`, behind clock_gettime and so
// QuickJS's Date and Nim's times), so shifting it here, before the module is
// made, shifts the scene's time and nothing else: the scene's HTTP runs in
// child processes (FETCH_CHILD_SCRIPT) on their own, real clock, and the
// timers above are not read from Date.
if (Number.isFinite(request.nowMs)) {
  const realNow = Date.now
  const offsetMs = request.nowMs - realNow()
  Date.now = () => realNow() + offsetMs
}
// What the scene's HTTP may reach, decided by the Python caller
// (embedded_render.py scene_network_policy); public only when it says nothing.
NETWORK_POLICY = ['public', 'private', 'all'].includes(request.networkPolicy)
  ? request.networkPolicy
  : request.allowLocalNetwork === true ? 'all' : 'public'
if (!assetsDir || !Number.isInteger(width) || !Number.isInteger(height)) {
  fail('assetsDir, width and height are required')
}

const wasmBinary = await readFile(join(assetsDir, 'frameos.wasm'))
const { default: createFrameOS } = await import(
  pathToFileURL(join(assetsDir, 'frameos.js')).href
)

const Module = await createFrameOS({
  wasmBinary,
  print: (line) => writeLog('[frameos]', line),
  printErr: (line) => writeLog('[frameos]', line),
  onFrameosLog: (line) => writeLog('[scene]', line),
})

const call = (name, ret, argTypes, args) => Module.ccall(name, ret, argTypes, args)
const lastError = () => {
  try {
    return call('frameos_wasm_last_error', 'string', [], [])
  } catch (e) {
    return String(e)
  }
}

// Same init sequence as the live-preview worker (wasm/dist/assets/preview-worker.js).
const ok = call(
  'frameos_wasm_init',
  'boolean',
  ['number', 'number', 'string', 'string', 'string'],
  [width, height, request.name || 'thin client', request.timeZone || 'UTC', request.settingsJson || '{}']
)
if (!ok) fail(`init failed: ${lastError()}`)

// A board to render as (app/utils/device_limits.py): an ESP32's PSRAM, its
// panel's format, its rotation and the FrameOS it runs. The runtime works out
// the canvas that board keeps and the heap its panel leaves, and holds this
// render to it (the canvas rule, frameos_wasm_set_board): no number of it is
// made on the way here. Set after init like the preview worker does: module
// startup lives in a frame's flash, not in its render budget. A bundle from
// before the export has no rule to ask, and rendering without a ceiling would
// pass a scene the frame cannot run: the render fails, and says why.
if (request.board) {
  const whole = (value) => (Number.isFinite(value) ? Math.max(-1, Math.min(Math.trunc(value), 2 ** 30)) : 0)
  const firmware = Array.isArray(request.board.firmware) ? request.board.firmware : []
  let set = false
  try {
    set = call('frameos_wasm_set_board', 'boolean', Array(6).fill('number'), [
      whole(request.board.psramBytes),
      whole(request.board.pixelFormat),
      whole(request.board.rotate),
      whole(firmware[0]),
      whole(firmware[1]),
      whole(firmware[2]),
    ])
  } catch (error) {
    fail(`this wasm runtime cannot render as a board (${error}): it is older than the backend, build it again (frameos/tools/build_wasm.sh)`)
  }
  if (!set) fail(`the board was refused: ${lastError()}`)
}
// No device to stand in for (a virtual frame, a preview with no frame): the
// render still gets a ceiling. Without one a scene's allocations are held
// only by the module's own maximum (2 GiB), in each of the renders running
// at once, on a host that may be a Pi. The same ceiling as a device's, just
// far above what a scene needs (the Python caller sizes it from the canvas),
// and without the device behaviour: the runtime plans its decodes as a host
// with this much to spare, and a scene that passes it fails as a render that
// ran out of memory. Old bundles predate the export and render unlimited.
if (!request.board) {
  const ceiling = Number.isFinite(request.memoryCeilingBytes) && request.memoryCeilingBytes > 0
    ? Math.floor(request.memoryCeilingBytes)
    : DEFAULT_MEMORY_CEILING_BYTES
  try {
    call('frameos_wasm_set_memory_limit', null, ['number', 'number'], [ceiling, 0])
  } catch (error) {
    process.stderr.write(`embedded_wasm_render: memory ceiling unavailable (${error})\n`)
  }
}
// The frame's render scale (frame.json `renderScale`): what a UI from a
// .tsx/.jsx app is laid out for. Sent only when the frame set one; without
// it the runtime works the automatic scale out from width and height. Old
// bundles predate the export and render at 1.
if (typeof request.renderScale === 'number' && request.renderScale > 0) {
  try {
    call('frameos_wasm_set_render_scale', null, ['number'], [request.renderScale])
  } catch (error) {
    process.stderr.write(`embedded_wasm_render: render scale unavailable (${error})\n`)
  }
}
// What else of frame.json the frame's own runtime keeps: its event map, its
// palette and colours (so the automatic fit aims at what the panel shows),
// its buttons and its rotation (where a relayed touch landed). Before the
// scenes load. Old bundles predate the export and render without them.
if (request.frameJson) {
  try {
    if (!call('frameos_wasm_set_frame', 'boolean', ['string'], [request.frameJson])) {
      process.stderr.write(`embedded_wasm_render: frame settings refused: ${lastError()}\n`)
    }
  } catch (error) {
    process.stderr.write(`embedded_wasm_render: frame settings unavailable (${error})\n`)
  }
}
const memoryStat = (name) => {
  try {
    return call(name, 'number', [], [])
  } catch {
    return 0
  }
}

const loaded = call('frameos_wasm_load_scenes', 'number', ['string'], [request.scenesJson || '[]'])
if (!loaded) fail(`no scenes loaded: ${lastError()}`)

if (request.sceneId) {
  if (!call('frameos_wasm_select_scene', 'boolean', ['string'], [request.sceneId])) {
    fail(`scene ${request.sceneId} not found: ${lastError()}`)
  }
}

// Seed backend-persisted scene state (virtual frames). Old wasm bundles
// predate the export; state seeding then degrades to defaults-only, and
// stateSeeded=false tells the backend NOT to persist the post-render
// readback (it would clobber the stored state with scene defaults).
let stateSeeded = true
if (request.statesJson) {
  let states = null
  try {
    states = JSON.parse(request.statesJson)
  } catch {
    stateSeeded = false
    process.stderr.write('embedded_wasm_render: invalid statesJson, ignoring\n')
  }
  if (states && typeof states === 'object') {
    for (const [sceneId, state] of Object.entries(states)) {
      if (!state || typeof state !== 'object') continue
      try {
        call('frameos_wasm_set_scene_state', 'boolean', ['string', 'string'],
          [sceneId, JSON.stringify(state)])
      } catch (error) {
        stateSeeded = false
        process.stderr.write(`embedded_wasm_render: state seeding unavailable (${error})\n`)
        break
      }
    }
  }
}

// What the frame's last render process kept, put back before the events and
// the render below: the UIs on the glass (without it the keyboard a tap
// brought up is gone by the next pull, and the tap on one of its keys lands
// on the form under it) and the apps' remembered values. Bundles from before
// the export cannot; their UIs and apps start afresh every pull, as they did.
if (request.keptStateJson && typeof Module._frameos_wasm_set_kept_state === 'function') {
  try {
    if (!call('frameos_wasm_set_kept_state', 'boolean', ['string'], [String(request.keptStateJson)])) {
      process.stderr.write(`embedded_wasm_render: kept state refused: ${lastError()}\n`)
    }
  } catch (error) {
    process.stderr.write(`embedded_wasm_render: kept state unavailable (${error})\n`)
  }
}

// The frame's saveAssets config, so apps' "auto" save mode matches the
// device. Old bundles predate the export; they keep saveAssets=false.
if (request.saveAssetsJson) {
  try {
    call('frameos_wasm_set_save_assets', 'boolean', ['string'], [request.saveAssetsJson])
  } catch (error) {
    process.stderr.write(`embedded_wasm_render: saveAssets config unavailable (${error})\n`)
  }
}

// Preload the frame's backend-stored assets into MEMFS so scene apps can
// read them at the on-device path. Needs a wasm bundle built with FS in
// EXPORTED_RUNTIME_METHODS; older bundles just skip the preload.
// `preloadedFiles` records what existed before the render, so the
// write-back below only copies files the scene created.
const MAX_PRELOAD_BYTES = 128 * 1024 * 1024
const MEMFS_ASSETS_ROOT = '/srv/assets'
const preloadedFiles = new Set()
if (request.frameAssetsRoot && Module.FS && existsSync(request.frameAssetsRoot)) {
  const FS = Module.FS
  const ensureDir = (path) => {
    const parts = path.split('/').filter(Boolean)
    let current = ''
    for (const part of parts) {
      current += '/' + part
      try {
        FS.mkdir(current)
      } catch {
        // exists
      }
    }
  }
  let preloaded = 0
  let skipped = 0
  try {
    const entries = readdirSync(request.frameAssetsRoot, { recursive: true, withFileTypes: true })
    for (const entry of entries) {
      const hostPath = join(entry.parentPath ?? entry.path, entry.name)
      const rel = relative(request.frameAssetsRoot, hostPath).split(sep).join('/')
      if (!rel || rel.startsWith('..')) continue
      const target = MEMFS_ASSETS_ROOT + '/' + rel
      if (entry.isDirectory()) {
        ensureDir(target)
        continue
      }
      if (!entry.isFile()) continue
      const size = statSync(hostPath).size
      if (preloaded + size > MAX_PRELOAD_BYTES) {
        skipped += 1
        preloadedFiles.add(target) // over-cap files still must not be "new"
        continue
      }
      ensureDir(target.slice(0, target.lastIndexOf('/')))
      FS.writeFile(target, readFileSync(hostPath))
      preloadedFiles.add(target)
      preloaded += size
    }
  } catch (error) {
    process.stderr.write(`embedded_wasm_render: asset preload failed: ${error}\n`)
  }
  if (skipped > 0) {
    process.stderr.write(`embedded_wasm_render: skipped ${skipped} asset(s) over the ${MAX_PRELOAD_BYTES} byte preload cap\n`)
  }
} else if (request.frameAssetsRoot && !Module.FS) {
  process.stderr.write('embedded_wasm_render: wasm bundle lacks FS export, skipping asset preload\n')
}

// What a scene saves goes into the runtime's file system, which lives in this
// process's memory: outside the ceiling on the runtime's own allocations and
// the bound on the JavaScript heap. So the files have a total of their own,
// counted as their storage grows; a write past it fails as on a full disk
// (ENOSPC). What is given back is only what can be told to be gone.
function limitFileStorage(FS, maxBytes) {
  const MEMFS = FS.filesystems.MEMFS
  const files = MEMFS.ops_table.file
  const dirs = MEMFS.ops_table.dir.node
  let used = 0
  const held = (node) => (node.contents ? node.contents.length : 0)
  const grow = (node, size, change) => {
    const before = held(node)
    if (size > before && used + size - before > maxBytes) {
      throw new FS.ErrnoError(51)
    }
    try {
      return change()
    } finally {
      used = Math.max(0, used + held(node) - before)
    }
  }
  const write = files.stream.write
  files.stream.write = MEMFS.stream_ops.write = (stream, buffer, offset, length, position, canOwn) =>
    grow(stream.node, position + length, () => write(stream, buffer, offset, length, position, canOwn))
  const setattr = files.node.setattr
  files.node.setattr = (node, attr) =>
    grow(node, attr.size === undefined ? 0 : attr.size, () => setattr(node, attr))
  const unlink = dirs.unlink
  dirs.unlink = (parent, name) => {
    const node = parent.contents[name]
    unlink(parent, name)
    // One still open keeps its bytes until it is closed, which nothing tells.
    if (node && FS.isFile(node.mode) && !FS.streams.some((stream) => stream && stream.node === node)) {
      used = Math.max(0, used - held(node))
    }
  }
}

// On top of the preloaded assets, which are not counted. Older bundles that
// lack the FS export have nothing to hang it on.
const MAX_SAVED_BYTES = 128 * 1024 * 1024
if (Module.FS) limitFileStorage(Module.FS, MAX_SAVED_BYTES)

// After the render: copy files the scene saved into MEMFS (saveAsset in
// apps.nim — OpenAI images, downloaded photos) back to the host asset
// store, within the remaining-quota budget the backend computed.
function writeBackSavedAssets() {
  if (!request.frameAssetsRoot || !Module.FS) return
  const FS = Module.FS
  const budget = Number.isFinite(request.assetsWriteBudget) ? request.assetsWriteBudget : 0
  const files = []
  let written = 0
  let skippedOverBudget = 0
  const walk = (dir) => {
    let names
    try {
      names = FS.readdir(dir)
    } catch {
      return
    }
    for (const name of names) {
      if (name === '.' || name === '..') continue
      const path = dir + '/' + name
      let stat
      try {
        stat = FS.stat(path)
      } catch {
        continue
      }
      if (FS.isDir(stat.mode)) {
        walk(path)
        continue
      }
      if (!FS.isFile(stat.mode) || preloadedFiles.has(path)) continue
      const rel = path.slice(MEMFS_ASSETS_ROOT.length + 1)
      // The path comes out of the wasm module; never let it escape the root.
      const parts = rel.split('/')
      if (parts.some((part) => !part || part === '.' || part === '..')) continue
      if (written + stat.size > budget) {
        skippedOverBudget += 1
        continue
      }
      try {
        const hostPath = join(request.frameAssetsRoot, ...parts)
        mkdirSync(dirname(hostPath), { recursive: true })
        writeFileSync(hostPath, FS.readFile(path))
        written += stat.size
        files.push(rel)
      } catch (error) {
        process.stderr.write(`embedded_wasm_render: asset write-back failed for ${rel}: ${error}\n`)
      }
    }
  }
  walk(MEMFS_ASSETS_ROOT)
  if (files.length > 0 || skippedOverBudget > 0) {
    process.stderr.write('__FRAMEOS_SAVED_ASSETS__' + JSON.stringify({ files, skippedOverBudget }) + '\n')
  }
}

// The events a control plane sent a thin client since its last pull (a
// custom event from the workspace): the scene hears them as from that plane
// (`http:admin`, `cloud`) before this render. Bundles from before the export
// cannot; the event then only re-renders, as it used to.
if (request.controlEventsJson) {
  let events = []
  try {
    events = JSON.parse(request.controlEventsJson)
  } catch {
    process.stderr.write('embedded_wasm_render: invalid controlEventsJson, ignoring\n')
  }
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || typeof event.name !== 'string') continue
    try {
      if (!call('frameos_wasm_control_event', 'boolean', ['string', 'string', 'string'],
          [String(event.origin || 'http:admin'), event.name, JSON.stringify(event.payload ?? {})])) {
        process.stderr.write(`embedded_wasm_render: control event ${event.name} refused: ${lastError()}\n`)
      }
    } catch (error) {
      process.stderr.write(`embedded_wasm_render: control events unavailable (${error})\n`)
      break
    }
  }
}

// What a thin client relayed since its last pull: the Pico's button edges as
// its driver's, an ESP32's events each from its own origin, heard before this
// render (frameos/relayed_input.nim). Bundles from before the export cannot;
// the press then only re-renders, and a bundle from before `events` delivers
// the edges alone.
if (request.deviceInputJson) {
  try {
    if (call('frameos_wasm_device_input', 'number', ['string'], [request.deviceInputJson]) < 0) {
      process.stderr.write(`embedded_wasm_render: device input refused: ${lastError()}\n`)
    }
  } catch (error) {
    process.stderr.write(`embedded_wasm_render: device input unavailable (${error})\n`)
  }
}

const rc = call('frameos_wasm_render', 'number', [], [])
// 3: an allocation was refused under the device ceiling. The longjmp out of
// it leaks what the render held, as on the device (which then restarts).
if (rc === 3) {
  writeLastLogs()
  process.stderr.write('__FRAMEOS_OUT_OF_MEMORY__' + JSON.stringify({
    refusedBytes: memoryStat('frameos_wasm_memory_failed'),
    usedBytes: memoryStat('frameos_wasm_memory_used'),
    limitBytes: memoryStat('frameos_wasm_memory_limit'),
    // The part of the ceiling a board does not have (0 with no board).
    overheadBytes: request.board ? memoryStat('frameos_wasm_board_overhead') : 0,
  }) + '\n')
  fail('render ran out of memory')
}
const outWidth = call('frameos_wasm_width', 'number', [], [])
const outHeight = call('frameos_wasm_height', 'number', [], [])
const ptr = call('frameos_wasm_buffer', 'number', [], [])
const len = call('frameos_wasm_buffer_len', 'number', [], [])
if (rc === 2 || !ptr || !len) fail(`render failed: ${lastError()}`)
if (len !== outWidth * outHeight * 4) {
  fail(`unexpected buffer size ${len} for ${outWidth}x${outHeight}`)
}

writeLastLogs()
writeBackSavedAssets()

// FrameOS Warm (the frame's `colors.dither`): the runtime packs the picture for
// the panel itself, with the packer a frame runs, and the bytes follow the
// RGBA on stdout (`packedBytes` on the state line). Nothing for FrameOS
// Neutral, which the Python caller packs, or from an older bundle.
let packed = Buffer.alloc(0)
if (request.packPanel && request.frameJson && typeof Module._frameos_wasm_pack_panel === 'function') {
  try {
    const rotate = Number(JSON.parse(request.frameJson).rotate) || 0
    const bytes = call('frameos_wasm_pack_panel', 'number', ['number'], [rotate])
    if (bytes > 0) {
      const at = call('frameos_wasm_packed', 'number', [], [])
      packed = Buffer.from(Module.HEAPU8.slice(at, at + bytes))
    }
  } catch (error) {
    process.stderr.write(`embedded_wasm_render: panel packing failed (${error})\n`)
  }
}

// Report the post-render scene state so the backend can persist what the
// scene changed. Best-effort: a failure here must not fail the render.
try {
  const info = JSON.parse(call('frameos_wasm_scene_info', 'string', [], []))
  const state = JSON.parse(call('frameos_wasm_scene_state', 'string', [], []))
  // The scene the render ended on (a relayed key may have switched it) and
  // a photo's own dither palette, from bundles that have the export.
  let palette
  try {
    palette = JSON.parse(call('frameos_wasm_render_palette', 'string', [], []))
  } catch {
    palette = undefined
  }
  // When the scene wants its next picture (docs/server-rendering.md "When
  // the next picture is due"): this render's nextSleep (-1: it set none) and
  // the scene's refresh interval (0: none), from bundles that have them.
  const timing = {}
  for (const [key, name] of [['nextSleep', 'frameos_wasm_next_sleep'], ['refreshInterval', 'frameos_wasm_scene_interval']]) {
    try {
      const value = call(name, 'number', [], [])
      if (Number.isFinite(value)) timing[key] = value
    } catch {
      // An older bundle: the scene's wish does not reach the board.
    }
  }
  // What this process keeps for the next pull (the UIs on the glass, the
  // apps' remembered values), as the runtime wrote it.
  let keptState
  if (typeof Module._frameos_wasm_kept_state === 'function') {
    try {
      keptState = call('frameos_wasm_kept_state', 'string', [], [])
    } catch {
      keptState = undefined
    }
  }
  // Where a press on the board's glass does something in this picture
  // (docs/server-rendering.md "The click"), in the panel's pixels.
  let pressMap
  if (typeof Module._frameos_wasm_press_map === 'function') {
    try {
      pressMap = call('frameos_wasm_press_map', 'string', [], [])
    } catch {
      pressMap = undefined
    }
  }
  // The notes the scene's frameos.tone() asked for in this render
  // (docs/tones.md), which the plane hands the board as X-FrameOS-Tone.
  let tones
  if (typeof Module._frameos_wasm_tones === 'function') {
    try {
      tones = call('frameos_wasm_tones', 'string', [], [])
    } catch {
      tones = undefined
    }
  }
  process.stderr.write('__FRAMEOS_SCENE_STATE__' + JSON.stringify({
    sceneId: info.currentSceneId || request.sceneId || '',
    state,
    seeded: stateSeeded,
    ...(packed.length ? { packedBytes: packed.length } : {}),
    ...(Array.isArray(palette) ? { palette } : {}),
    ...timing,
    ...(typeof keptState === 'string' ? { keptState } : {}),
    ...(typeof pressMap === 'string' ? { pressMap } : {}),
    ...(typeof tones === 'string' && tones ? { tones } : {}),
  }) + '\n')
} catch (error) {
  process.stderr.write(`embedded_wasm_render: state readback failed: ${error}\n`)
  packed = Buffer.alloc(0) // nobody was told of it
}

process.stdout.write(Buffer.concat([Buffer.from(Module.HEAPU8.buffer, ptr, len), packed]), (err) => {
  if (err) fail(`stdout write failed: ${err}`)
  process.exit(0)
})
