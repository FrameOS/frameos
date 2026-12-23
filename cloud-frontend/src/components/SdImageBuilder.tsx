import { ArrowDownTrayIcon, ArrowRightIcon, CheckCircleIcon, CircleStackIcon } from '@heroicons/react/24/outline'
import { browserTimeZone } from '../lib/browser-time-zone'
import { browserWifiCountry } from '../lib/browser-wifi-country'
import { useEffect, useRef, useState } from 'react'
import type { ReactElement } from 'react'

import {
  CLOUD_CONFIG_REGION_SIZE,
  cloudConfigContentLength,
  normalizeWifiCountry,
  renderCloudConfig,
  sanitizeConfigValue,
  SdImagePatchError,
  patchCloudConfig,
} from '../lib/sd-image-patch'
import {
  Blake2b512,
  ReleaseSignatureError,
  hashingTransform,
  sdImageAssetName,
  verifyReleaseDigest,
} from '../lib/release-signing'
import { useValues } from 'kea'
import { SshKeysSection } from '../../../frontend/src/components/sshKeys/SshKeysSection'
import { sshKeysLogic } from '../../../frontend/src/components/sshKeys/sshKeysLogic'
import { cloudFrameSupportsSettingsFrom } from '../../../frontend/src/utils/cloudFrameSettings'
import { hdmiPanelsMinVersion } from '../../../frontend/src/utils/hdmiPanels'
import { NOT_A_LOGIN } from '../../../frontend/src/utils/notALogin'

// The zone the card's frame should keep its clock in: the browser's, since
// the person making the card is almost always where the frame will hang.
// Undefined when the browser cannot say (the image then stays on UTC).
import { fetchReleaseListing } from '../lib/release-lookup'
import { clearRememberedWifi, loadRememberedWifi, storeRememberedWifi } from '../lib/remembered-wifi'
import { piDeviceGroups } from '../lib/generated-devices'
import { cloudFrameUrl } from '../routes'
import { useEnrollmentWatch } from './enrollmentWatch'

// "Download SD image" for cloud-managed Raspberry Pi frames
// (docs/cloud-frames.md, "Placeholder + in-browser personalization"): the
// browser fetches the GENERIC .img.gz release asset, stream-decompresses it,
// and rewrites the 4096-byte frameos-cloud.txt placeholder on the boot
// partition with this cloud's URL, a multi-use claim code, and (optionally)
// WiFi credentials — entirely client-side, so credentials never reach the
// server. If the release image has no placeholder the UI says so instead of
// shipping a card that will never enrol.
//
// Ported from cloud/apps/auth-web/src/components/SdImageBuilder.tsx so the
// whole add-frame flow lives in one place (the /frames workspace). The only
// changes are cosmetic (Tailwind + the workspace's own control classes) plus
// the two hydration workarounds this bundle no longer needs — see below.

// Server-side, session-gated and cached release lookup. The browser used to
// call api.github.com directly, which burns the unauthenticated 60 req/hr/IP
// budget — a single corporate NAT is enough to turn that into a 403 for
// everyone behind it.
const firmwareApiUrl = '/api/frames/firmware'

const knownBoards = [
  { label: 'Raspberry Pi Zero 2 W / 3 / 4 (64-bit)', platform: 'raspberry-pi-64' },
  { label: 'Raspberry Pi Zero / Zero W / 1 (32-bit)', platform: 'raspberry-pi-32' },
  { label: 'Raspberry Pi 5 / CM5 (64-bit)', platform: 'raspberry-pi-5' },
] as const

// The full device catalog, generated from the backend registry (every
// Pimoroni and Waveshare driver the release image ships). The choice is
// written into the image's frameos-cloud.txt and applied on first boot.
// Empty device = decide later in the on-device setup portal.
/** Whether the release being written has a driver for the display: an HDMI
 * panel by name is newer than some, and an older image would draw nothing. */
function displayIsInRelease(value: string, version: string | undefined): boolean {
  return !value.startsWith('hdmi.') || cloudFrameSupportsSettingsFrom(hdmiPanelsMinVersion, version)
}

function findDeviceOption(value: string) {
  for (const group of piDeviceGroups) {
    const option = group.options.find((entry) => entry.value === value)
    if (option) {
      return option
    }
  }
  return undefined
}

const rotationChoices = ['0', '90', '180', '270'] as const

// How long the multi-use claim code embedded in the image keeps accepting new
// frames. Off by default — the card is a physical artifact that gets flashed
// weeks or months later, and an expired code turns it into a coaster with no
// error message that says so. Expiry only gates NEW enrollments; frames
// already confirmed stay connected either way, every enrollment still needs
// owner confirmation, and the frame quota bounds a leaked image.
const claimValidityChoices = [
  { label: '1 day', value: '1' },
  { label: '1 week', value: '7' },
  { label: '1 month', value: '30' },
  { label: '3 months', value: '90' },
  { label: '1 year', value: '365' },
] as const
const defaultClaimValidity = '90'

// "Remember WiFi" is shared with the ESP32 flasher — one stored network for
// the whole add-frame panel (../lib/remembered-wifi).

interface FirmwareAsset {
  name: string
  platform: string
  size: number
}

interface Board {
  asset?: FirmwareAsset | undefined
  label: string
  platform: string
}

type ReleaseState =
  | { status: 'loading' }
  | { message: string; status: 'error' }
  | { boards: Board[]; status: 'ready'; version: string }

type BuildPhase = 'idle' | 'building' | 'done' | 'error'

// File System Access API (Chrome/Edge); not yet in lib.dom.
interface WritableImageStream {
  abort(): Promise<void>
  close(): Promise<void>
  write(data: Uint8Array): Promise<void>
}

type SaveFilePicker = (options: {
  suggestedName?: string
  types?: { accept: Record<string, string[]>; description?: string }[]
}) => Promise<{ createWritable(): Promise<WritableImageStream> }>

async function* streamChunks(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array, void, undefined> {
  const reader = stream.getReader()
  let drained = false
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        drained = true
        return
      }
      if (value && value.length > 0) {
        yield value
      }
    }
  } finally {
    // Whoever consumes this may bail out early (a patch error, a failed disk
    // write). Releasing the lock alone would leave a multi-hundred-MB
    // download running in the background, so cancel the source too.
    if (!drained) {
      await reader.cancel().catch(() => undefined)
    }
    reader.releaseLock()
  }
}

/**
 * The release's minisign signature for this platform's image, from the same
 * route that serves the image (`app/api/frames/sd-image`, `signature=1`).
 * Without one the image is refused — an unverified card is exactly what
 * this closes.
 */
async function fetchReleaseSignature(platform: string): Promise<string> {
  let response: Response
  try {
    response = await fetch(`/api/frames/sd-image?platform=${encodeURIComponent(platform)}&signature=1`)
  } catch (error) {
    throw new ReleaseSignatureError(
      `The release signature could not be fetched (${
        error instanceof Error ? error.message : String(error)
      }) — refusing to write an unverified image.`,
      'signature_unavailable'
    )
  }
  if (!response.ok) {
    throw new ReleaseSignatureError(
      `The release signature could not be fetched (${response.status}) — refusing to write an unverified image.`,
      'signature_unavailable'
    )
  }
  return await response.text()
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
}

const controlClassName =
  'frameos-control block w-full rounded-lg border px-2.5 py-1.5 text-sm focus:border-blue-500 focus:ring-blue-500 disabled:opacity-50'

// A titled group of the builder form. The form used to be one flat column of
// placeholder-only inputs; each group now says what it is for.
function FormGroup({
  title,
  hint,
  children,
}: {
  title: string
  hint?: string | undefined
  children: ReactElement | ReactElement[] | null | false | (ReactElement | null | false)[]
}): ReactElement {
  return (
    <fieldset className="frameos-card grid min-w-0 gap-2 rounded-xl border border-white/80 p-3">
      <legend className="frameos-strong px-1 text-xs font-semibold uppercase tracking-wide">{title}</legend>
      {hint ? <p className="frameos-muted -mt-1 text-xs">{hint}</p> : null}
      {children}
    </fieldset>
  )
}

function FormRow({ label, children }: { label: string; children: ReactElement | ReactElement[] }): ReactElement {
  return (
    <label className="grid gap-1">
      <span className="frameos-muted text-xs font-semibold">{label}</span>
      {children}
    </label>
  )
}

// A placeholder claim code of the length the provider mints, so the byte
// budget shown while editing matches what the real render will need.
const claimTokenSizePlaceholder = 'FRCT_' + 'x'.repeat(43)

export function SdImageBuilder({
  claimToken,
  claimTokenExpiresAt,
  cloudOrigin,
  mintClaimToken,
  reenrollFrame,
}: {
  claimToken?: string | undefined
  claimTokenExpiresAt?: string | undefined
  // Written into the image's frameos-cloud.txt, so it must be the
  // deployment's public URL rather than whatever host the admin happens to be
  // browsing through (a tunnel, a LAN IP, 127.0.0.1 vs localhost). The panel
  // above resolves it from the shell config the server injects.
  cloudOrigin: string
  mintClaimToken: (opts: { frameId?: string; multiUse: boolean; ttlDays?: number | 'forever' }) => Promise<string>
  // Re-download mode: build another card for a frame this account already
  // owns. The claim code is minted bound to that frame id, so the card
  // re-keys the existing row instead of enrolling a second one — the frame
  // keeps its scenes, its history and its place in the workspace, and the
  // cloud pushes the scenes down as soon as the new card connects. Assets do
  // NOT travel: they live on the old card's disk, and nothing in the image
  // carries them. Bound codes are single-use by contract, so the validity
  // picker and the multi-card copy do not apply here.
  //
  // The display fields seed the form: the frame already knows its driver and
  // panel size, and "pick the display later (setup portal)" is the wrong
  // starting point for hardware that is already configured. Still editable —
  // a re-download is sometimes a move to different hardware.
  reenrollFrame?:
    | {
        id: string
        name: string
        device?: string | undefined
        width?: number | undefined
        height?: number | undefined
        rotate?: number | undefined
        // Canonical buildroot platform key of the board this frame runs on,
        // when the frame records one (the caller maps legacy keys first).
        // The board is the one field a wrong value cannot be recovered from
        // in the setup portal: a 64-bit card in an ARMv6 Pi does not boot far
        // enough to say so. Unknown board = no seed, and the select holds its
        // "Pick a board…" placeholder.
        buildrootPlatform?: string | undefined
      }
    | undefined
}): ReactElement {
  const [release, setRelease] = useState<ReleaseState>({ status: 'loading' })
  const [platform, setPlatform] = useState('')
  const [frameName, setFrameName] = useState(reenrollFrame?.name ?? '')
  // Only a device the catalog actually offers can seed the select — an
  // unknown value would render as the "pick later" option while silently
  // baking itself into the image.
  const knownFrameDevice = reenrollFrame?.device && findDeviceOption(reenrollFrame.device) ? reenrollFrame.device : ''
  const remembered = useRef(loadRememberedWifi()).current
  const [wifiSsid, setWifiSsid] = useState(remembered?.ssid ?? '')
  const [wifiPassword, setWifiPassword] = useState(remembered?.password ?? '')
  // Regulatory domain for the radio, prefilled from the browser's locale.
  // Without one the kernel sits in the world domain and never joins an
  // access point on 2.4 GHz channel 12 or 13 (common in Europe).
  const [wifiCountry, setWifiCountry] = useState(() => browserWifiCountry())
  const [rememberWifi, setRememberWifi] = useState(remembered !== undefined)
  // Console login on the device: either a real root password (written into
  // the image in-browser, applied via chpasswd on first boot — which also
  // re-enables SSH password login), or an explicit opt-in to the image
  // default of passwordless root on the console (physical access only; SSH
  // refuses password logins there). One of the two is required.
  const [rootPassword, setRootPassword] = useState('')
  const [passwordlessRoot, setPasswordlessRoot] = useState(false)
  const [displayChoice, setDisplayChoice] = useState<string>(knownFrameDevice)
  const [width, setWidth] = useState(knownFrameDevice && reenrollFrame?.width ? String(reenrollFrame.width) : '')
  const [height, setHeight] = useState(knownFrameDevice && reenrollFrame?.height ? String(reenrollFrame.height) : '')
  const [rotate, setRotate] = useState(
    knownFrameDevice &&
      reenrollFrame?.rotate &&
      (rotationChoices as readonly string[]).includes(String(reenrollFrame.rotate))
      ? String(reenrollFrame.rotate)
      : '0'
  )
  const [vcom, setVcom] = useState('')
  const [uploadUrl, setUploadUrl] = useState('')
  // SSH public keys for root's authorized_keys: the account's keys, the
  // "default on new frames" ones pre-selected (all of them when none is).
  // null = the user has not touched the selection yet.
  const { keys: sshKeys } = useValues(sshKeysLogic)
  const [chosenSshKeyIds, setChosenSshKeyIds] = useState<string[] | null>(null)
  const defaultSshKeyIds = sshKeys.some((key) => key.use_for_new_frames)
    ? sshKeys.filter((key) => key.use_for_new_frames).map((key) => key.id)
    : sshKeys.map((key) => key.id)
  const selectedSshKeyIds = (chosenSshKeyIds ?? defaultSshKeyIds).filter((id) => sshKeys.some((key) => key.id === id))
  const sshPublicKeys = sshKeys
    .filter((key) => selectedSshKeyIds.includes(key.id) && key.public)
    .map((key) => key.public as string)
  const [limitClaimValidity, setLimitClaimValidity] = useState(false)
  const [claimValidity, setClaimValidity] = useState<string>(defaultClaimValidity)
  const [phase, setPhase] = useState<BuildPhase>('idle')
  const [status, setStatus] = useState('')
  const [progressBytes, setProgressBytes] = useState(0)
  const [error, setError] = useState<string | undefined>()
  const busyRef = useRef(false)

  const origin = cloudOrigin
  // Live readout of the 4096-byte region: SSH keys are the one input that can
  // blow it (an RSA key is ~570 bytes), so the form says so before the build.
  let configBytes = 0
  try {
    configBytes = cloudConfigContentLength({
      claimToken: claimTokenSizePlaceholder,
      cloudUrl: cloudOrigin,
      device: displayChoice || undefined,
      height: height ? Number(height) : undefined,
      name: frameName,
      rotate: displayChoice ? Number(rotate) : undefined,
      uploadUrl: uploadUrl.trim() || undefined,
      vcom: vcom || undefined,
      width: width ? Number(width) : undefined,
      wifiPassword,
      wifiSsid,
      wifiCountry: normalizeWifiCountry(wifiCountry),
      rootPassword: rootPassword || undefined,
      timeZone: browserTimeZone(),
      sshPublicKeys,
    })
  } catch {
    // A value the region cannot hold (quotes, control characters): the
    // build's own validation reports it; the budget just shows nothing.
    configBytes = 0
  }
  const configOverBudget = configBytes > CLOUD_CONFIG_REGION_SIZE
  // In the Next.js version these two were decided in an effect after mount:
  // read during render they made the server emit one branch and the hydrating
  // client another, which is a hydration error. This bundle is client-only
  // with no SSR, so the capability check can happen on the first render — but
  // it stays a lazy state initializer rather than a bare expression, because
  // capabilities cannot change for the lifetime of the page and re-probing on
  // every render would be pure noise.
  const [supported] = useState(
    () => typeof DecompressionStream !== 'undefined' && typeof ReadableStream !== 'undefined'
  )
  const [canStreamToDisk] = useState(() => typeof window !== 'undefined' && 'showSaveFilePicker' in window)

  const seedPlatform = reenrollFrame?.buildrootPlatform
  useEffect(() => {
    let cancelled = false
    async function loadRelease(): Promise<void> {
      try {
        const data = await fetchReleaseListing<{
          assets?: FirmwareAsset[]
          release?: string
        }>(firmwareApiUrl)
        if (cancelled) {
          return
        }
        // The route lists ESP32 firmware alongside the SD images, so match on
        // the board's platform and prefer an .img.gz; a board with no entry
        // stays listed but disabled.
        const boards: Board[] = knownBoards.map((board) => {
          const candidates = (data.assets ?? []).filter((asset) => asset.platform === board.platform)
          return {
            asset: candidates.find((asset) => asset.name?.endsWith('.img.gz')) ?? candidates[0],
            label: board.label,
            platform: board.platform,
          }
        })
        setRelease({
          boards,
          status: 'ready',
          // The route sends "" when the release carries no tag.
          version: data.release || 'latest',
        })
        // Seed the board only from the frame being re-enrolled — never from
        // the first entry in the list. Auto-selecting a board is how an
        // ARMv6 Pi Zero W ends up holding the 64-bit image: every other
        // field is pre-filled from the frame, the two topmost labels both
        // open with "Raspberry Pi Zero", and the card fails with nothing but
        // a dark ACT LED to say why. With no seed the select keeps its
        // disabled "Pick a board…" placeholder and the download button stays
        // disabled until someone chooses.
        const seeded = boards.find((board) => board.asset && board.platform === seedPlatform)
        if (seeded) {
          setPlatform((current) => current || seeded.platform)
        }
      } catch (loadError) {
        if (!cancelled) {
          setRelease({
            message: loadError instanceof Error ? loadError.message : String(loadError),
            status: 'error',
          })
        }
      }
    }
    void loadRelease()
    return () => {
      cancelled = true
    }
  }, [seedPlatform])

  function failWith(message: string): void {
    setError(message)
    setPhase('error')
  }

  const device = displayChoice
  // vcom only matters for panels whose driver reads it (IT8951): the 10.3"
  // is the one such panel in the catalog (portal.nim marks it vcomRequired).
  const showVcom = device === 'waveshare.EPD_10in3'
  const showUploadUrl = device === 'http.upload'
  const showDisplayDetails = displayChoice !== ''
  // The framebuffer driver reads the panel size from the kernel, so the
  // fields are optional overrides there. A driver with no native size in the
  // catalog (http.upload, web_only) has nothing to fall back on and needs
  // both numbers. Catalog panels arrive prefilled.
  const dimensionsRequired = showDisplayDetails && device !== 'framebuffer' && !findDeviceOption(device)?.width
  const dimensionsOptional = device === 'framebuffer'

  function pickDisplay(value: string): void {
    setDisplayChoice(value)
    const choice = findDeviceOption(value)
    // Prefill the panel's native dimensions; clear them when they are
    // unknown (framebuffer autodetects).
    setWidth(choice?.width ? String(choice.width) : '')
    setHeight(choice?.height ? String(choice.height) : '')
  }

  // Returns an error message, or undefined when the display inputs are sane.
  // Validated before the save dialog opens: a half-built image is worse than
  // refusing up front.
  function displayInputError(): string | undefined {
    if (!showDisplayDetails) {
      return undefined
    }
    for (const [value, label] of [
      [width, 'Display width'],
      [height, 'Display height'],
    ] as const) {
      if (value && !/^[1-9][0-9]{0,4}$/.test(value)) {
        return `${label} must be a whole number of pixels.`
      }
      if (dimensionsRequired && !value.trim()) {
        return `${label} is required for this display — it has no default size.`
      }
    }
    if (vcom && !/^-?[0-9]+(\.[0-9]+)?$/.test(vcom)) {
      return 'VCOM must be a number like -1.48 (printed on the panel’s flex cable).'
    }
    if (device === 'http.upload' && !uploadUrl.trim()) {
      return 'HTTP upload needs the URL to POST rendered images to.'
    }
    return undefined
  }

  async function build(): Promise<void> {
    if (busyRef.current || release.status !== 'ready') {
      return
    }
    const board = release.boards.find((entry) => entry.platform === platform)
    if (!board?.asset) {
      setError('Pick a board with a published image first.')
      setPhase('error')
      return
    }
    busyRef.current = true
    setError(undefined)
    setProgressBytes(0)
    setPhase('building')
    let writable: WritableImageStream | undefined
    try {
      // Validate user input before opening the save dialog.
      if (!frameName.trim()) {
        failWith('Name the frame first — that is how its enrollments show up in this workspace.')
        busyRef.current = false
        return
      }
      sanitizeConfigValue(frameName, 'Frame name')
      sanitizeConfigValue(wifiSsid, 'WiFi network name')
      sanitizeConfigValue(wifiPassword, 'WiFi password')
      normalizeWifiCountry(wifiCountry, true)
      sanitizeConfigValue(device, 'Display device')
      sanitizeConfigValue(uploadUrl.trim(), 'Upload URL')
      sanitizeConfigValue(rootPassword, 'Root password')
      for (const key of sshPublicKeys) {
        sanitizeConfigValue(key, 'SSH public key')
      }
      if (!rootPassword && !passwordlessRoot) {
        failWith('Set a root password for the device, or tick "Enable passwordless root login" to accept the default.')
        busyRef.current = false
        return
      }
      const displayError = displayInputError()
      if (displayError) {
        failWith(displayError)
        busyRef.current = false
        return
      }
      if (rememberWifi && wifiSsid) {
        storeRememberedWifi(wifiSsid, wifiPassword)
      } else {
        clearRememberedWifi()
      }

      // Gzipped output: Raspberry Pi Imager and balenaEtcher both read
      // .img.gz directly, it downloads ~10x smaller, and browsers don't flag
      // an archive as a dangerous file the way they do a bare .img.
      //
      // The release version is part of the name because these files outlive
      // the download: a card flashed months ago and a fresh build sit in the
      // same Downloads folder under names that differed only by frame, with
      // nothing saying which FrameOS either one installs.
      // Dots kept — "2026.8.21" is the version people read; slugify() would
      // turn it into "2026-8-21", which looks like a date.
      const versionSuffix = release.version
        .trim()
        .replace(/^v/i, '')
        .replace(/[^0-9A-Za-z.]+/g, '-')
        .replace(/^[-.]+|[-.]+$/g, '')
        .slice(0, 24)
      const suggestedName =
        `frameos-${board.platform}-${slugify(frameName) || 'cloud'}` +
        `${versionSuffix ? `-${versionSuffix}` : ''}.img.gz`
      // Ask for the save location first, while the click's user activation is
      // still fresh (Chrome/Edge; other browsers fall back to a Blob).
      if (canStreamToDisk) {
        const picker = (window as unknown as { showSaveFilePicker: SaveFilePicker }).showSaveFilePicker
        try {
          const handle = await picker({
            suggestedName,
            types: [
              {
                accept: { 'application/gzip': ['.img.gz', '.gz'] },
                description: 'Compressed disk image',
              },
            ],
          })
          writable = await handle.createWritable()
        } catch (pickerError) {
          if (pickerError instanceof DOMException && pickerError.name === 'AbortError') {
            setPhase('idle')
            return
          }
          throw pickerError
        }
      }

      // A bound code is single-use and short-lived by contract, and is never
      // reused across builds — so the cached multi-use token from the panel
      // above must not stand in for it.
      let token = reenrollFrame ? undefined : claimToken
      if (!token) {
        setStatus(reenrollFrame ? 'Creating a claim code for this frame…' : 'Creating a multi-use claim code…')
        // Same lifetime either way: a card is flashed and booted when its
        // owner gets to it, which for a re-download is no sooner than for a
        // new frame. Bound codes still key exactly one card.
        const ttlDays = limitClaimValidity ? Number(claimValidity) : ('forever' as const)
        token = await mintClaimToken(
          reenrollFrame ? { frameId: reenrollFrame.id, multiUse: false, ttlDays } : { multiUse: true, ttlDays }
        )
      }
      const configBytes = renderCloudConfig({
        claimToken: token,
        cloudUrl: origin,
        device: device || undefined,
        height: device && height ? Number(height) : undefined,
        name: frameName,
        rotate: device ? Number(rotate) : undefined,
        uploadUrl: device && showUploadUrl ? uploadUrl.trim() || undefined : undefined,
        vcom: device && showVcom ? vcom || undefined : undefined,
        width: device && width ? Number(width) : undefined,
        wifiPassword: wifiSsid ? wifiPassword : '',
        wifiSsid,
        // Written even without credentials: the setup portal's join uses it too.
        wifiCountry: normalizeWifiCountry(wifiCountry),
        rootPassword: rootPassword || undefined,
        timeZone: browserTimeZone(),
        sshPublicKeys,
      })

      setStatus(`Downloading ${board.asset.name}…`)
      // Same-origin: GitHub's release redirect sends no CORS headers, so the
      // bytes stream through the provider (see app/api/frames/sd-image).
      const response = await fetch(`/api/frames/sd-image?platform=${encodeURIComponent(board.platform)}`)
      if (!response.ok || !response.body) {
        const detail = (await response.json().catch(() => ({}))) as { error?: string }
        throw new Error(
          detail.error === 'image_not_published'
            ? 'No image published for this board in the latest release yet.'
            : `Image download failed (${detail.error ?? response.status})`
        )
      }
      // The release workflow signs every .img.gz and the route pipes GitHub's
      // bytes through unchanged, so the signature is checked here — over the
      // compressed bytes as they stream past, before anything is committed
      // to disk (the writable is only closed once the digest verifies; an
      // abort discards the file). The route hands out the release's .minisig
      // for the same platform with `signature=1`.
      const minisig = await fetchReleaseSignature(board.platform)
      // …and the signature must have been made for THIS release's image for
      // THIS board: the name is built here from the release the download
      // names and the board picked, never read off the signature.
      const expectedImageName = sdImageAssetName(response.headers.get('x-frameos-release'), board.platform)
      const hasher = new Blake2b512()
      const decompressed = response.body
        .pipeThrough(hashingTransform(hasher))
        .pipeThrough(new DecompressionStream('gzip'))

      setStatus('Personalizing and compressing the image…')
      // Re-gzip the patched stream so what lands on disk is a compressed
      // image: smaller, and flashers read it directly.
      const recompressed = new CompressionStream('gzip')
      const recompressedWriter = recompressed.writable.getWriter()
      const blobParts: Uint8Array[] = []
      let written = 0
      let lastShown = 0

      const drain = (async () => {
        for await (const chunk of streamChunks(recompressed.readable)) {
          if (writable) {
            await writable.write(chunk)
          } else {
            blobParts.push(chunk)
          }
        }
      })()
      // The drain side is the one that touches the disk, so it is where a
      // full volume shows up mid-image. Once it dies nobody reads
      // recompressed.readable any more and the loop below would block
      // forever on gzip backpressure — the UI would sit at "Personalizing…"
      // with busyRef stuck true. So race every write against a promise that
      // only ever rejects. The no-op catches keep the same rejection from
      // being reported a second time as unhandled.
      const drainFailure = drain.then(
        () => new Promise<never>(() => undefined),
        (reason: unknown) => Promise.reject(reason)
      )
      drainFailure.catch(() => undefined)
      // A write/close the race abandons still rejects later (we abort the
      // writer), so give it a handler of its own before racing it.
      const raceDrain = (pending: Promise<void>): Promise<void> => {
        pending.catch(() => undefined)
        return Promise.race([pending, drainFailure])
      }

      try {
        for await (const chunk of patchCloudConfig(streamChunks(decompressed), configBytes)) {
          await raceDrain(recompressedWriter.write(chunk as BufferSource))
          written += chunk.length
          if (written - lastShown >= 8 * 1024 * 1024) {
            lastShown = written
            setProgressBytes(written)
          }
        }
        await raceDrain(recompressedWriter.close())
      } catch (pipelineError) {
        // Tear the gzip pipeline down: aborting the writer errors the
        // readable side, which unblocks (and cancels) the drain and the
        // download reader behind it, so `drain` always settles from here.
        await recompressedWriter.abort(pipelineError).catch(() => undefined)
        // Report the drain's reason when it has one: a failed disk write
        // cancels the gzip stream, and the "operation was aborted" that the
        // in-flight write then reports would hide the actual cause.
        throw await drain.then(
          () => pipelineError,
          (reason: unknown) => reason
        )
      }
      await drain
      setProgressBytes(written)
      setStatus('Verifying the release signature…')
      await verifyReleaseDigest(hasher.digest(), minisig, expectedImageName)
      if (writable) {
        await writable.close()
        writable = undefined
      } else {
        const blob = new Blob(blobParts as BlobPart[], {
          type: 'application/gzip',
        })
        blobParts.length = 0
        const url = URL.createObjectURL(blob)
        const anchor = document.createElement('a')
        anchor.href = url
        anchor.download = suggestedName
        anchor.click()
        setTimeout(() => URL.revokeObjectURL(url), 60_000)
      }
      setPhase('done')
    } catch (buildError) {
      if (writable) {
        try {
          await writable.abort()
        } catch {
          // Best effort — the partial file is discarded either way.
        }
      }
      if (
        buildError instanceof SdImagePatchError &&
        (buildError.code === 'marker_not_found' ||
          buildError.code === 'placeholder_invalid' ||
          buildError.code === 'truncated_image')
      ) {
        failWith(
          'This release image predates in-browser personalization — update to a newer FrameOS release, or use the install-script flow instead.'
        )
      } else {
        // Always land on a real message: a DOMException from a failed disk
        // write can carry an empty one, and a blank error would look like a
        // silent hang.
        const message = buildError instanceof Error ? buildError.message : String(buildError)
        failWith(message || 'The image could not be written — check the destination has room and try again.')
      }
    } finally {
      busyRef.current = false
    }
  }

  const building = phase === 'building'
  const progressMb = (progressBytes / 1024 / 1024).toFixed(0)

  // Once the image is saved, keep an eye on the frames list: a card flashed
  // from it enrolls whenever the Pi first boots with network, and users were
  // left refreshing the page by hand to see it. The first successful poll is
  // the baseline — nothing can boot the image before it exists — and polling
  // stops with the drawer (unmount) or when a frame shows up.
  // Nothing new to watch for when re-keying an existing frame: the frames
  // list already contains it, so the watch would either see nothing or
  // latch onto an unrelated enrollment.
  const { enrolledFrame, hintDue } = useEnrollmentWatch({ active: phase === 'done' && !reenrollFrame })

  if (!supported) {
    return (
      <p className="frameos-muted text-xs">
        This browser can&apos;t build the image locally (it needs DecompressionStream — use Chrome, Edge, Firefox or
        Safari 16.4+).
      </p>
    )
  }

  return (
    <div className="space-y-2">
      <p className="frameos-muted text-xs">
        {reenrollFrame ? (
          <>
            Build another card for this frame — for a replacement Pi, a dead SD card, or a move to different hardware.
            The image embeds a claim code bound to this frame, so the new card comes back as{' '}
            <span className="frameos-strong font-semibold">{reenrollFrame.name}</span> rather than as a second frame,
            and the cloud pushes its scenes down as soon as it connects.{' '}
            <span className="frameos-strong font-semibold">Assets do not travel</span>: images and files uploaded to the
            old card live on its disk, and nothing here can copy them. Upload them again once the new card is up.
          </>
        ) : (
          <>
            Build a ready-to-flash image for your board right here: it embeds this cloud&apos;s address and a multi-use
            claim code. WiFi credentials and the root password are written into the image in your browser — they are
            never sent to FrameOS Cloud.
          </>
        )}
      </p>
      {release.status === 'loading' ? (
        <p className="frameos-muted text-xs">Looking up the latest FrameOS release…</p>
      ) : null}
      {release.status === 'error' ? (
        <p className="frameos-warning-button rounded-xl border px-3 py-2 text-xs" role="alert">
          {release.message}
        </p>
      ) : null}
      {release.status === 'ready' ? (
        <div className="grid gap-3">
          <FormGroup title="Board and name">
            <FormRow label="Board">
              <select
                aria-label="Board"
                className={controlClassName}
                disabled={building}
                onChange={(event) => setPlatform(event.target.value)}
                value={platform}
              >
                <option disabled value="">
                  Pick a board…
                </option>
                {release.boards.map((board) => (
                  <option disabled={!board.asset} key={board.platform} value={board.platform}>
                    {board.asset ? `${board.label} (${release.version})` : `${board.label} — image not published yet`}
                  </option>
                ))}
              </select>
            </FormRow>
            <FormRow label="Frame name">
              <input
                aria-label="Frame name"
                className={controlClassName}
                // The name belongs to the frame row being re-keyed; letting the
                // image disagree with the workspace would just be confusing.
                disabled={building || Boolean(reenrollFrame)}
                maxLength={256}
                onChange={(event) => setFrameName(event.target.value)}
                placeholder="Frame name"
                required
                value={frameName}
              />
            </FormRow>
          </FormGroup>
          <FormGroup title="Display" hint="Every driver ships in the image; this only picks the one to start with.">
            <FormRow label="Display">
              <select
                aria-label="Display"
                className={controlClassName}
                disabled={building}
                onChange={(event) => pickDisplay(event.target.value)}
                value={displayChoice}
              >
                <option value="">Pick the display later (setup hotspot)</option>
                {piDeviceGroups.map((group) => (
                  <optgroup key={group.label} label={group.label}>
                    {group.options.filter((choice) => displayIsInRelease(choice.value, release.status === 'ready' ? release.version : undefined)).map((choice) => (
                      <option key={choice.value} value={choice.value}>
                        {choice.label}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </FormRow>
            {showDisplayDetails ? (
              <div className="grid grid-cols-3 gap-2">
                <input
                  aria-label="Display width"
                  className={controlClassName}
                  disabled={building}
                  inputMode="numeric"
                  maxLength={5}
                  onChange={(event) => setWidth(event.target.value)}
                  placeholder="Width"
                  required={dimensionsRequired}
                  value={width}
                />
                <input
                  aria-label="Display height"
                  className={controlClassName}
                  disabled={building}
                  inputMode="numeric"
                  maxLength={5}
                  onChange={(event) => setHeight(event.target.value)}
                  placeholder="Height"
                  required={dimensionsRequired}
                  value={height}
                />
                <select
                  aria-label="Rotation"
                  className={controlClassName}
                  disabled={building}
                  onChange={(event) => setRotate(event.target.value)}
                  value={rotate}
                >
                  {rotationChoices.map((value) => (
                    <option key={value} value={value}>
                      Rotate {value}°
                    </option>
                  ))}
                </select>
              </div>
            ) : null}
            {dimensionsOptional ? (
              <p className="frameos-muted text-xs">
                Width and height are optional for HDMI — the panel size is autodetected.
              </p>
            ) : dimensionsRequired ? (
              <p className="frameos-muted text-xs">Width and height are required — this display has no default size.</p>
            ) : null}
            {showDisplayDetails && showVcom ? (
              <input
                aria-label="VCOM (optional)"
                className={controlClassName}
                disabled={building}
                maxLength={12}
                onChange={(event) => setVcom(event.target.value)}
                placeholder="VCOM (optional — e.g. -1.48, printed on the panel's flex cable)"
                value={vcom}
              />
            ) : null}
            {showDisplayDetails && showUploadUrl ? (
              <input
                aria-label="Upload URL"
                className={controlClassName}
                disabled={building}
                maxLength={512}
                onChange={(event) => setUploadUrl(event.target.value)}
                placeholder={device === 'http.upload' ? 'Upload URL (required)' : 'Upload URL (optional)'}
                value={uploadUrl}
              />
            ) : null}
          </FormGroup>
          <FormGroup
            title="WiFi"
            hint="Optional — without it the frame opens its setup hotspot to be configured."
          >
            <FormRow label="Network name">
              <input
                aria-label="WiFi network name (optional)"
                className={controlClassName}
                disabled={building}
                maxLength={64}
                onChange={(event) => setWifiSsid(event.target.value)}
                placeholder="WiFi network (optional — the setup hotspot works too)"
                value={wifiSsid}
                {...NOT_A_LOGIN}
              />
            </FormRow>
            <FormRow label="Password">
              <input
                aria-label="WiFi password"
                className={controlClassName}
                disabled={building || !wifiSsid}
                maxLength={128}
                onChange={(event) => setWifiPassword(event.target.value)}
                placeholder="WiFi password"
                type="password"
                value={wifiPassword}
                {...NOT_A_LOGIN}
              />
            </FormRow>
            <FormRow label="Country">
              <input
                aria-label="WiFi country (two-letter code)"
                className={controlClassName}
                disabled={building}
                maxLength={2}
                onChange={(event) => setWifiCountry(event.target.value.toUpperCase())}
                placeholder="FR"
                value={wifiCountry}
              />
            </FormRow>
            <p className="frameos-muted text-xs">
              Two-letter country code — the radio&apos;s regulatory domain. Without it the frame cannot join access
              points on 2.4 GHz channels 12 or 13.
            </p>
            <label className="frameos-muted flex items-center gap-2 text-xs">
              <input
                checked={rememberWifi}
                disabled={building}
                onChange={(event) => {
                  setRememberWifi(event.target.checked)
                  if (!event.target.checked) {
                    clearRememberedWifi()
                  }
                }}
                type="checkbox"
              />
              Remember WiFi credentials in this browser (never sent to the cloud)
            </label>
          </FormGroup>
          <FormGroup
            title="Root access"
            hint="How you log in to the frame. Everything here is written into the image in your browser; the cloud keeps only the public keys."
          >
            <FormRow label="Root password">
              <input
                aria-label="Root password"
                className={controlClassName}
                disabled={building || passwordlessRoot}
                maxLength={128}
                onChange={(event) => setRootPassword(event.target.value)}
                placeholder="Root password (written into the image in your browser)"
                type="password"
                value={rootPassword}
              />
            </FormRow>
            <label className="frameos-muted flex items-center gap-2 text-xs">
              <input
                checked={passwordlessRoot}
                disabled={building || rootPassword !== ''}
                onChange={(event) => setPasswordlessRoot(event.target.checked)}
                type="checkbox"
              />
              Enable passwordless root login on this device (console only — needs physical access; SSH password login
              stays disabled)
            </label>
            <div className="grid min-w-0 gap-1">
              <span className="frameos-muted text-xs font-semibold">SSH keys</span>
              <SshKeysSection
                compact
                hideRemove
                selectedIds={selectedSshKeyIds}
                onSelectionChange={setChosenSshKeyIds}
                description="Selected keys become root's authorized keys on the card, so you can ssh in without a password."
              />
            </div>
            <p
              className={
                configOverBudget
                  ? 'frameos-warning-button rounded-lg border px-2 py-1 text-xs'
                  : 'frameos-muted text-xs'
              }
              data-testid="sd-image-config-budget"
              role={configOverBudget ? 'alert' : undefined}
            >
              {configOverBudget
                ? `This configuration needs ${configBytes} bytes but the card's config area holds ${CLOUD_CONFIG_REGION_SIZE} — pick fewer SSH keys (an RSA key is ~570 bytes, ed25519 ~100).`
                : `Config area: ${configBytes} of ${CLOUD_CONFIG_REGION_SIZE} bytes used.`}
            </p>
          </FormGroup>
          <FormGroup title="Claim code">
            {reenrollFrame ? (
              // Bound codes key exactly one card (the claim-tokens route
              // enforces single use), and like a new frame's image they stay
              // valid until that card boots — a card written today is often
              // flashed next week.
              <p className="frameos-muted text-xs">
                The claim code in this image is single-use and bound to this frame. It stays valid until the card boots
                and enrols, so flash it whenever you get to it; build another image here if you need a second card.
              </p>
            ) : (
              <div className="space-y-1.5">
                <label className="frameos-muted flex items-center gap-2 text-xs">
                  <input
                    checked={limitClaimValidity}
                    disabled={building}
                    onChange={(event) => setLimitClaimValidity(event.target.checked)}
                    type="checkbox"
                  />
                  Stop this SD card from adding frames after a while
                </label>
                {limitClaimValidity ? (
                  <label className="frameos-muted flex items-center justify-between gap-2 text-xs">
                    <span>Card stops adding frames after</span>
                    <select
                      aria-label="Claim code validity"
                      className={`${controlClassName} w-auto`}
                      disabled={building}
                      onChange={(event) => setClaimValidity(event.target.value)}
                      value={claimValidity}
                    >
                      {claimValidityChoices.map((choice) => (
                        <option key={choice.value} value={choice.value}>
                          {choice.label}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : (
                  <p className="frameos-muted text-xs">
                    You can flash and boot this image as many times as you like, forever. Each new frame shows up in
                    your account within your frame limit.
                  </p>
                )}
              </div>
            )}
          </FormGroup>
          {!canStreamToDisk ? (
            <p className="frameos-muted flex items-start gap-1.5 text-xs">
              <CircleStackIcon aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                This browser can&apos;t stream straight to disk, so the whole image (~1–2 GB) is assembled in memory
                before the download starts.
              </span>
            </p>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <button
              className="frameos-primary-action inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold text-white transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 disabled:cursor-not-allowed disabled:opacity-50"
              disabled={building || !platform}
              onClick={() => void build()}
              type="button"
            >
              <ArrowDownTrayIcon aria-hidden className="h-4 w-4" />
              {building ? (progressBytes > 0 ? `Writing… ${progressMb} MB` : 'Preparing…') : 'Download SD image'}
            </button>
            {building ? (
              <span className="frameos-muted text-xs" role="status">
                {status}
              </span>
            ) : null}
          </div>
        </div>
      ) : null}
      {phase === 'done' && reenrollFrame ? (
        <div className="frameos-success-button rounded-xl border px-3 py-2 text-xs" data-testid="sd-image-done">
          Image saved. Flash this <code>.img.gz</code> to the card (Raspberry Pi Imager or balenaEtcher, &ldquo;Use
          custom image&rdquo; — both read it compressed) and boot it within the hour. It comes back as{' '}
          <span className="frameos-strong font-semibold">{reenrollFrame.name}</span>, and this frame&apos;s scenes are
          pushed to it automatically. Its assets are not — re-upload those once it is online.
        </div>
      ) : null}
      {phase === 'done' && !reenrollFrame ? (
        <div className="frameos-success-button rounded-xl border px-3 py-2 text-xs" data-testid="sd-image-done">
          Image saved. Flash this <code>.img.gz</code> to as many SD cards as you like (Raspberry Pi Imager or
          balenaEtcher, &ldquo;Use custom image&rdquo; — both read it compressed). Each frame appears in this workspace
          as <em>pending</em> when it first boots — confirm each one.
          {claimTokenExpiresAt
            ? // A "forever" code carries a 100-year expiry; presenting the
              // year 2126 as a deadline would only confuse.
              new Date(claimTokenExpiresAt).getTime() - Date.now() > 50 * 365 * 24 * 60 * 60 * 1000
              ? ' The embedded claim code never expires — every new frame still needs your confirmation here.'
              : ` The embedded claim code accepts new frames until ${new Date(
                  claimTokenExpiresAt
                ).toLocaleString()} — frames added before then stay connected. After that, build a fresh image here to add more.`
            : ''}
        </div>
      ) : null}
      {phase === 'done' && !reenrollFrame ? (
        <div className="frameos-card space-y-2 rounded-xl border px-3 py-2 text-xs" data-testid="sd-image-enrollment">
          {enrolledFrame ? (
            <>
              <p className="frameos-strong flex items-start gap-1.5 text-sm font-semibold">
                <CheckCircleIcon aria-hidden className="mt-0.5 h-5 w-5 shrink-0 text-emerald-500" />
                <span>
                  Frame &ldquo;{enrolledFrame.name || 'New frame'}&rdquo; joined
                  {enrolledFrame.status === 'pending' ? ' and is waiting for your confirmation' : ''}.
                </span>
              </p>
              <a
                data-testid="sd-image-open-frame"
                className="frameos-primary-action inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold text-white transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
                href={cloudFrameUrl(enrolledFrame.id)}
              >
                Open frame
                <ArrowRightIcon aria-hidden className="h-4 w-4" />
              </a>
            </>
          ) : (
            <>
              <p className="frameos-muted">
                Waiting for a device to enroll with this image&apos;s claim code — a frame flashed from it appears here
                (and in the workspace as pending) the moment it reaches the cloud.
              </p>
              {hintDue ? (
                <p className="frameos-muted">
                  Nothing yet — that usually means the frame has not reached the cloud: check its power and WiFi (a
                  first boot can also take a couple of minutes). The claim code stays valid, so it appears here whenever
                  it gets through.
                </p>
              ) : null}
            </>
          )}
        </div>
      ) : null}
      {error ? (
        <p className="frameos-warning-button rounded-xl border px-3 py-2 text-xs" role="alert">
          {error}
        </p>
      ) : null}
      <details className="frameos-muted text-xs">
        <summary className="cursor-pointer">If the frame doesn&apos;t appear here after booting…</summary>
        <ul className="mt-1.5 list-disc space-y-1 pl-4">
          <li>
            Check the Raspberry Pi&apos;s green activity light: it should flicker while booting. No green light at all
            usually means the image doesn&apos;t match the board — pick the image built for your Pi model and flash
            again.
          </li>
          <li>
            First boot writes <code>/boot/frameos-setup-reset.log</code> on the card&apos;s FAT partition (readable on
            any computer) — it records exactly what the personalization did.
          </li>
          <li>
            If <code>/boot/frameos-cloud.txt</code> is still on the card, personalization never ran (a typo&apos;d file
            is kept so you can fix it and reboot). If it&apos;s gone, it was applied and shredded, and the frame keeps
            retrying enrollment itself.
          </li>
          <li>
            There is no rush to boot the frame: as long as it first reaches this cloud within the claim-code validity
            chosen above, it appears here as <em>pending</em>. After the code expires, enrollment is refused — build a
            new image with a fresh code.
          </li>
        </ul>
      </details>
    </div>
  )
}
