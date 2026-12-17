import { get } from './app'

// The words of the status screen, state by state, and of the setup hotspot's
// screen: read off the tree get() returns. What it draws, and where, is
// frameos/src/system/apps/tests/test_status_screen.nim, which also runs this
// file. No frame holds it: the image has the app's bytecode alone.

function texts(node: any, into: string[] = []): string[] {
  if (node === null || node === undefined || node === false || node === true) return into
  if (typeof node === 'string' || typeof node === 'number') into.push(String(node))
  else if (Array.isArray(node)) node.forEach((child) => texts(child, into))
  else if (node.props) texts(node.props.children, into)
  return into
}
function find(node: any, test: (n: any) => boolean): any {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = find(child, test)
      if (hit) return hit
    }
    return null
  }
  if (test(node)) return node
  return node.props ? find(node.props.children, test) : null
}

const frame = (status: any, more: any = {}) =>
  makeApp({ frame: { width: 800, height: 480, paper: true, framePage: true, status, ...more } })
const tree = (status: any, more?: any) => get(frame(status, more), makeContext())
const said = (status: any, more?: any) => texts(tree(status, more))
const button = (node: any) => find(node, (n) => n.props && n.props.onClick)

describe('the status screen', () => {
  it('names the frame, its panel and its network, and says nobody manages it', () => {
    const words = said({ name: 'kitchen', device: 'EPD_7in5_V2' })
    expect(words).toEqual([
      'FrameOS',
      'No scenes installed yet.',
      'Name',
      'kitchen',
      'Device',
      'EPD_7in5_V2 · 800×480',
      'Network',
      'not connected',
      'Managed via',
      'standalone (no server configured)',
      'No scenes installed yet.',
      'FrameOS',
    ])
  })

  it('says what is not known', () => {
    const words = said({})
    expect(words).toContain('Unnamed frame')
    expect(words).toContain('unknown panel · 800×480')
  })

  it('gives its address once it has one, and its version', () => {
    const words = said({ name: 'kitchen', ip: '10.0.0.5', version: '2026.12.6' })
    expect(words).toContain('10.0.0.5')
    expect(words.slice(words.indexOf('Frame'), words.indexOf('Frame') + 2)).toEqual(['Frame', 'http://10.0.0.5/'])
    expect(words[words.length - 1]).toBe('FrameOS v2026.12.6')
    expect(words).not.toContain('not connected')
  })

  it('waits for a backend', () => {
    const words = said({ ip: '10.0.0.5', backendUrl: 'http://10.0.0.2:8989' })
    expect(words[1]).toBe('Waiting for the backend to deploy a scene.')
    expect(words).toContain('self-hosted backend (http://10.0.0.2:8989)')
  })

  it('follows the cloud link through its states', () => {
    const cloud = (cloudState: string, more: any = {}) =>
      said({ ip: '10.0.0.5', cloudUrl: 'https://cloud.frameos.net/api', backendUrl: 'http://b', cloudState, ...more })
    let words = cloud('pending')
    expect(words[1]).toBe('Enrolling with FrameOS Cloud…')
    expect(words).toContain('FrameOS Cloud (cloud.frameos.net, enrolling)')
    words = cloud('enrolled')
    expect(words[1]).toBe('Enrolled with FrameOS Cloud. Connecting…')
    expect(words).toContain('FrameOS Cloud (cloud.frameos.net, disconnected)')
    words = cloud('enrolled', { cloudConnected: true })
    expect(words[1]).toBe('Connected to FrameOS Cloud. Add a scene from the workspace to get started.')
    expect(words).toContain('FrameOS Cloud (cloud.frameos.net, connected)')
    words = cloud('error')
    expect(words[1]).toBe('FrameOS Cloud enrollment failed. Provision a new claim token.')
    expect(words).toContain('FrameOS Cloud (cloud.frameos.net, enrollment failed)')
    // A cloud never linked is no cloud: the backend's, as without one.
    expect(cloud('none')).toContain('self-hosted backend (http://b)')
    // A state with no cloud address is nobody's.
    expect(said({ cloudState: 'enrolled' })).toContain('standalone (no server configured)')
  })

  it('sends a touch frame off Wi-Fi to its settings', () => {
    expect(said({ touch: true })[1]).toBe('Not on Wi-Fi. Open Settings to connect.')
    expect(said({ touch: true, ip: '10.0.0.5' })[1]).toBe('No scenes installed yet.')
    expect(said({ touch: true })).toContain('Settings')
  })

  it('has a Settings button where somebody can tap and the frame offers its page', () => {
    const dispatch = mock.dispatch(() => undefined)
    const open = button(tree({ touch: true }))
    expect(texts(open)).toEqual(['Settings'])
    expect(open.props.onClick({})).toBe(false)
    expect(dispatch).toHaveBeenCalledWith('sceneSettings', { page: 'frame' })
    expect(button(tree({ touch: false }))).toBe(null)
    expect(button(tree({ touch: true }, { framePage: undefined }))).toBe(null)
    expect(said({ touch: false })).not.toContain('Settings')
  })

  it('drops whole rows where the panel is too short, never half of one', () => {
    const words = said({ name: 'kitchen', touch: true }, { width: 296, height: 128 })
    expect(words.slice(0, 2)).toEqual(['FrameOS', 'Not on Wi-Fi. Open Settings to connect.'])
    expect(words).not.toContain('Managed via')
    expect(words).toContain('Settings')
  })
})

describe("the setup hotspot's screen", () => {
  const hotspot = (ssid: string, password: string, ip = '192.168.4.1') => ({ hotspot: { ssid, password, ip } })
  const code = (node: any) => find(node, (n) => n.type === 'path' && n.props.fill === '#000')

  it('says the network, its password and the setup page', () => {
    expect(said(hotspot('FrameOS-1A2B', 'abcdefghjk'))).toEqual([
      'FrameOS',
      'Set up Wi-Fi with your phone',
      'Wi-Fi: FrameOS-1A2B',
      'Password: abcdefghjk',
      'http://192.168.4.1/',
    ])
    expect(said(hotspot('FrameOS-1A2B', '', '10.0.0.1')).slice(2)).toEqual(['Wi-Fi: FrameOS-1A2B', 'http://10.0.0.1/'])
    expect(said({ hotspot: {} }).slice(2)).toEqual(['Wi-Fi: FrameOS', 'http://192.168.4.1/'])
  })

  it('draws the code a phone joins the hotspot by, escaping what the format reserves', () => {
    const joins = (ssid: string, password: string) => code(tree(hotspot(ssid, password))).props.d
    const says = (text: string) => {
      const qr = frameos.qr(text)
      return qr ? qr.path : ''
    }
    expect(joins('FrameOS-23D0', 'kq7v;x2m')).toBe(says('WIFI:T:WPA;S:FrameOS-23D0;P:kq7v\\;x2m;;'))
    expect(joins('a,b', 'p:q"r\\s')).toBe(says('WIFI:T:WPA;S:a\\,b;P:p\\:q\\"r\\\\s;;'))
    expect(joins('Open', '')).toBe(says('WIFI:T:nopass;S:Open;;'))
    expect(says('WIFI:T:nopass;S:Open;;').length > 100).toBe(true)
  })

  it('is white on black on an LCD, black on white on paper, the code on white on both', () => {
    for (const paper of [true, false]) {
      const node = tree(hotspot('FrameOS-1A2B', 'abcdefghjk'), { paper })
      expect(node.props.className).toContain(paper ? 'bg-white text-black' : 'bg-black text-white')
      expect(find(node, (n) => n.type === 'rect').props.fill).toBe('#fff')
    }
  })

  it('leaves the code out where no phone could read it, and keeps the words', () => {
    const node = tree(hotspot('FrameOS-1A2B', 'abcdefghjk'), { width: 72, height: 40 })
    expect(code(node)).toBe(null)
    expect(texts(node)).toEqual(['Wi-Fi: FrameOS-1A2B', 'Password: abcdefghjk', 'http://192.168.4.1/'])
  })

  it('has no button: the setup is the phone\'s', () => {
    expect(button(tree({ touch: true, hotspot: { ssid: 'FrameOS-1A2B', password: 'abcdefghjk' } }))).toBe(null)
  })
})
