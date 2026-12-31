import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  esp32ReleasePlatforms,
  fetchLatestRelease,
  otaAssets,
  otaPlatformMatchesHardware,
  picoReleasePlatforms,
  provisioningAssets,
  provisioningStreamablePlatforms,
  releaseFreshMs,
  releasePlatformChip,
  releaseRetryMs,
  resetReleaseCacheForTests,
  streamablePlatforms,
} from './firmware-release'

const fetchMock = vi.fn<typeof fetch>()

const releaseA = { assets: [], tag_name: 'v1.0.0' }
const releaseB = { assets: [], tag_name: 'v1.1.0' }

function githubAnswers(...responses: (() => Response | Promise<Response>)[]) {
  for (const make of responses) {
    fetchMock.mockImplementationOnce(() => Promise.resolve(make()))
  }
}

const ok = (release: unknown) => () => Response.json(release)
const rateLimited = () => new Response('rate limited', { status: 403 })

beforeEach(() => {
  resetReleaseCacheForTests()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  fetchMock.mockReset()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('fetchLatestRelease cache', () => {
  it('asks GitHub once while the release is fresh', async () => {
    githubAnswers(ok(releaseA))
    expect(await fetchLatestRelease(1000)).toEqual(releaseA)
    expect(await fetchLatestRelease(1000 + releaseFreshMs - 1)).toEqual(releaseA)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('refreshes once the release goes stale', async () => {
    githubAnswers(ok(releaseA), ok(releaseB))
    expect(await fetchLatestRelease(1000)).toEqual(releaseA)
    expect(await fetchLatestRelease(1000 + releaseFreshMs)).toEqual(releaseB)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('serves the last good release when GitHub rate limits the refresh', async () => {
    githubAnswers(ok(releaseA), rateLimited)
    expect(await fetchLatestRelease(1000)).toEqual(releaseA)
    expect(await fetchLatestRelease(1000 + releaseFreshMs)).toEqual(releaseA)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('serves the stale release through a network error too', async () => {
    githubAnswers(ok(releaseA))
    expect(await fetchLatestRelease(1000)).toEqual(releaseA)
    fetchMock.mockImplementationOnce(() => Promise.reject(new Error('ECONNRESET')))
    expect(await fetchLatestRelease(1000 + releaseFreshMs)).toEqual(releaseA)
  })

  it('backs off after a failed refresh instead of retrying per request', async () => {
    githubAnswers(ok(releaseA), rateLimited, ok(releaseB))
    await fetchLatestRelease(1000)
    const stale = 1000 + releaseFreshMs
    expect(await fetchLatestRelease(stale)).toEqual(releaseA)
    // Inside the retry window: no new GitHub call, still the stale copy.
    expect(await fetchLatestRelease(stale + releaseRetryMs - 1)).toEqual(releaseA)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    // After it: retried, and the fresh answer wins.
    expect(await fetchLatestRelease(stale + releaseRetryMs)).toEqual(releaseB)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('keeps retrying when there is nothing cached to fall back on', async () => {
    githubAnswers(rateLimited, rateLimited, ok(releaseA))
    expect(await fetchLatestRelease(1000)).toBeUndefined()
    expect(await fetchLatestRelease(1001)).toBeUndefined()
    expect(await fetchLatestRelease(1002)).toEqual(releaseA)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('coalesces concurrent lookups into one GitHub call', async () => {
    let resolveGitHub: (response: Response) => void = () => {}
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveGitHub = resolve
        })
    )
    const first = fetchLatestRelease(1000)
    const second = fetchLatestRelease(1000)
    resolveGitHub(Response.json(releaseA))
    expect(await Promise.all([first, second])).toEqual([releaseA, releaseA])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("bypasses Next's fetch cache, which would hand back the previous release", async () => {
    githubAnswers(ok(releaseA))
    await fetchLatestRelease(1000)
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit & { next?: unknown }
    expect(init.cache).toBe('no-store')
    expect(init.next).toBeUndefined()
  })

  it('sends the GitHub token when one is configured', async () => {
    vi.stubEnv('GITHUB_TOKEN', 'ghp_test')
    githubAnswers(ok(releaseA))
    await fetchLatestRelease(1000)
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer ghp_test')
  })

  it('sends no authorization header without a token', async () => {
    vi.stubEnv('GITHUB_TOKEN', '')
    githubAnswers(ok(releaseA))
    await fetchLatestRelease(1000)
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit
    expect(init.headers).not.toHaveProperty('authorization')
  })
})

describe('the ESP32-S31 image', () => {
  // 'esp32-s31-generic' starts with 'esp32-s3': read as an S3 image it would be
  // refused to the Mosaico that asks for it and offered to an S3.
  it('is its own chip, never the S3', () => {
    expect(releasePlatformChip('esp32-s31-generic')).toBe('esp32-s31')
    expect(releasePlatformChip('esp32-s3-generic')).toBe('esp32-s3')
    expect(releasePlatformChip('esp32-s3-16mb')).toBe('esp32-s3')
    expect(releasePlatformChip('esp32-c3-generic')).toBe('esp32-c3')
  })

  it('goes only to a board that says it is an ESP32-S31', () => {
    expect(otaPlatformMatchesHardware('esp32-s31-generic', { platform: 'esp32-s31' })).toBe(true)
    expect(otaPlatformMatchesHardware('esp32-s31-generic', { platform: 'esp32-s3' })).toBe(false)
    expect(otaPlatformMatchesHardware('esp32-s3-generic', { platform: 'esp32-s31' })).toBe(false)
    expect(otaPlatformMatchesHardware('esp32-s3-16mb', { platform: 'esp32-s31' })).toBe(false)
  })

  it('is published with its OTA image', () => {
    expect(esp32ReleasePlatforms).toContain('esp32-s31-generic')
    expect(otaAssets).toContainEqual({ platform: 'esp32-s31-generic', suffix: '-esp32-s31-generic-app.bin' })
  })
})

describe("the Pico family's .uf2", () => {
  // A Pico is set up from the cloud's Add frame panel: its image is a file a
  // person saves and copies, listed and served like the ESP32 images.
  it('is a provisioning asset, one a board', () => {
    expect(provisioningAssets).toContainEqual({ format: 'uf2', platform: 'pico-w', suffix: '-pico-w.uf2' })
    expect(provisioningAssets).toContainEqual({ format: 'uf2', platform: 'pico-2w', suffix: '-pico-2w.uf2' })
    for (const platform of picoReleasePlatforms) {
      expect(provisioningStreamablePlatforms.has(platform)).toBe(true)
    }
  })

  it('is never an OTA image: a Pico has none', () => {
    for (const platform of picoReleasePlatforms) {
      expect(esp32ReleasePlatforms as readonly string[]).not.toContain(platform)
      expect(otaAssets.map((asset): string => asset.platform)).not.toContain(platform)
      // The OTA manifest and download routes gate on this set.
      expect(streamablePlatforms.has(platform)).toBe(false)
      expect(releasePlatformChip(platform)).toBeUndefined()
      expect(otaPlatformMatchesHardware(platform, { platform })).toBe(false)
    }
  })

  it('says what every listed file is for', () => {
    // The self-hosted backend's PROVISIONING_ASSETS says the same of each.
    for (const asset of provisioningAssets) {
      const format = asset.suffix.endsWith('.img.gz') ? 'img.gz' : asset.suffix.endsWith('.uf2') ? 'uf2' : 'bin'
      expect(asset.format).toBe(format)
    }
  })
})
