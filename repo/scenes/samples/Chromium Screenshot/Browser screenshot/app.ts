// @name Browser screenshot
// A web page as the frame's picture: Chromium, run headless on the frame
// through frameos.linux (docs/linux-door.md), opens the page at the panel's
// size and its screenshot is the picture, taken again at the scene's interval
// or at a press of one of the frame's keys. A Raspberry Pi with 1 GB of RAM or
// more; init() installs the browser the first time, which takes minutes.

// Raspberry Pi OS names the browser one of three ways, by release.
const BROWSERS = ['chromium-headless-shell', 'chromium-browser', 'chromium']
const LINUX_ONLY = "Linux frames only: a web page's screenshot runs Chromium on a Raspberry Pi"

const flag = (value: unknown) => value === true || value === 'true'

// The door, where the frame has one: an ESP32 and the editor's preview have none.
function linux() {
  if (!frameos.linux) throw new Error(LINUX_ONLY)
  return frameos.linux
}

function browser(): string | null {
  for (const name of BROWSERS) {
    const path = linux().which(name)
    if (path) return path
  }
  return null
}

// The frame's RAM in MB, 0 when it cannot be read.
function memoryMb(): number {
  const line = linux().run(['grep', 'MemTotal', '/proc/meminfo']).stdout || ''
  return Math.round(Number(line.replace(/[^0-9]/g, '')) / 1024) || 0
}

// Modern browsers need about 1 GB (a 50 MB margin for what the kernel keeps).
const tooLittleMemory = (app: FrameOSApp, mb: number) => mb > 0 && mb < 973 && !flag(app.state.disableLowMemoryCheck)

export function init(app: FrameOSApp) {
  if (!frameos.linux) return
  try {
    if (browser() || tooLittleMemory(app, memoryMb())) return
    app.log('Installing Chromium for the screenshot: this takes minutes')
    for (const name of BROWSERS) {
      const installed = linux().install([name])
      if (installed.ok) return
      app.log(`${name}: ${installed.error || installed.output}`)
    }
  } catch (error) {
    // The door is shut on this frame: get() says why on the panel.
    app.logError(String(error))
  }
}

// Where a session is kept between screenshots: the user's cache folder, or a
// private folder of /tmp when there is no home.
function profileFolder(): string {
  const home = (linux().run(['printenv', 'HOME']).stdout || '').trim()
  const kept = home.startsWith('/') && home !== '/' ? home + '/.cache/frameos-screenshot' : ''
  if (kept && linux().run(['mkdir', '-p', '-m', '700', '--', kept]).code === 0) return kept
  const made = String(frameos.recall('profile') ?? '')
  if (made && linux().run(['test', '-d', made]).code === 0) return made
  const fresh = (linux().run(['mktemp', '-d']).stdout || '').trim()
  frameos.remember('profile', fresh)
  return fresh
}

export function get(app: FrameOSApp) {
  const door = linux()
  const url = String(app.state.url ?? '').trim()
  if (!url) throw new Error("Please provide the page's address as the URL in the scene's settings")
  // http and https alone: a file: URL would put the frame's own files on its
  // panel, and a value that is no address would reach Chromium as an option.
  if (!/^https?:\/\/[^\s\/?#]/i.test(url)) throw new Error('Only an http:// or https:// address can be opened')
  const mb = memoryMb()
  if (tooLittleMemory(app, mb)) {
    throw new Error(
      `Error: Can't take a browser snapshot.\n\nModern browsers need at least 1GB of RAM to run.\n\nThis device has just ${mb} MB.\n\nSorry. :(`
    )
  }
  const chromium = browser()
  if (!chromium) throw new Error('Chromium browser is not available')
  // A folder only this user may open, its name the kernel's: the picture is
  // written there and read back.
  const work = (door.run(['mktemp', '-d']).stdout || '').trim()
  if (!work) throw new Error('No folder for the screenshot')
  try {
    const profile = flag(app.state.persistSession) ? profileFolder() : work + '/profile'
    const width = app.frame.width
    const height = app.frame.height
    const args = [
      chromium,
      '--headless',
      '--disable-gpu',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-default-apps',
      '--disable-dev-shm-usage',
      '--disable-sync',
      '--no-first-run',
      '--mute-audio',
      '--hide-scrollbars',
      '--force-prefers-reduced-motion',
      '--password-store=basic',
      '--user-data-dir=' + profile,
      `--window-size=${width},${height}`,
      // The page's timers run ahead to five seconds after it loaded.
      '--virtual-time-budget=5000',
      '--screenshot=' + work + '/page.png',
    ]
    // Chromium will not start as root with its sandbox, and the door is open
    // to root only once the owner accepted that at the panel.
    if ((door.run(['id', '-u']).stdout || '').trim() === '0') args.push('--no-sandbox')
    args.push(url)
    const ran = door.run(args, { timeout: 120 })
    const shot = frameos.loadAssetImage(work + '/page.png', { storage: 'files' })
    if (!shot) {
      const why = ran.timedOut ? 'the page did not load in two minutes' : (ran.stderr || ran.error || '').trim()
      throw new Error('No screenshot came' + (why ? ': ' + why.split('\n').slice(-3).join('\n') : ''))
    }
    return shot
  } finally {
    door.run(['rm', '-rf', '--', work])
  }
}

// Any key takes the picture again.
export function onEvent(app: FrameOSApp, context: FrameOSContext) {
  return context.event === 'button'
}
