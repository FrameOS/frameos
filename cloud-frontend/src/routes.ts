// Where the cloud frames SPA lives, in one place.
//
// Two very different consumers need this: the SPA itself (src/main.tsx sets
// route_base_path, and scenes.tsx builds its route table from the shared
// `urls` helper on top of it) and Next.js server components that link INTO
// the SPA (cloud/apps/auth-web/app/account/frames/page.tsx). The Next.js side
// cannot call `urls.frame()` — that reads window.FRAMEOS_APP_CONFIG, which
// does not exist during SSR, so it would silently emit "/frames/<id>" and
// 404 against the SPA's real "/frames/frames/<id>" route.
//
// So: window-free constants here, and a test
// (cloud/apps/auth-web/src/test/cloud-frames-routes.test.ts) asserts these
// agree with what `urls` produces under the SPA's own config. Change one and
// the test fails.

/** SPA mount point. Mirrored in src/index.html for the pre-bundle config. */
export const cloudRouteBasePath = '/frames'

/** Public assets (Next serves cloud-frontend/dist from public/frames-app). */
export const cloudAssetsBasePath = '/frames-app'

/** The frames list — the SPA's home scene. */
export function cloudFramesUrl(): string {
  return cloudRouteBasePath
}

/**
 * A single frame's workspace: /frames/<id>. The shared SPA's `urls.frame()`
 * drops its own "/frames" segment in cloud mode because the route base path
 * is already "/frames" (frontend/src/urls.ts).
 */
export function cloudFrameUrl(frameId: string, tool?: string): string {
  const path = `${cloudRouteBasePath}/${encodeURIComponent(frameId)}`
  return tool && tool !== 'overview' ? `${path}/${encodeURIComponent(tool)}` : path
}

/** A scene of a frame: /frames/<frameId>/scenes/<sceneId>. */
export function cloudSceneUrl(frameId: string, sceneId?: string): string {
  const path = `${cloudRouteBasePath}/${encodeURIComponent(frameId)}/scenes`
  return sceneId ? `${path}/${encodeURIComponent(sceneId)}` : path
}

/**
 * Where the account's pages live: /account/<page>. They are scenes of this
 * SPA (frontend/src/scenes/settings/account/accountPages.ts lists the
 * pages; the bare path lands on the first) but keep the address the Next.js
 * account pages had, so the shell is served here as well as under
 * cloudRouteBasePath (app/account/[[...section]]/route.ts). Mirrored in
 * frontend/src/urls.ts settingsUrl, which cannot import this file.
 */
export const cloudAccountBasePath = '/account'

/** A settings page of the account, or the bare /account for the first. */
export function cloudSettingsUrl(page?: string): string {
  return page ? `${cloudAccountBasePath}/${encodeURIComponent(page)}` : cloudAccountBasePath
}

/** The apps and photos pages: beside the mount, at the origin root. */
export const cloudAppsBasePath = '/apps'
export const cloudPhotosBasePath = '/photos'

/**
 * The flasher as a page of the workspace, beside the mount as well
 * (cloud/docs/flasher.md "Inside FrameOS Cloud"; flasher/cloudLink.ts
 * FLASHER_CLOUD_PAGE is the same path). `tool` opens on one of its board
 * tools: `link` adds a board that already runs FrameOS, without a flash.
 */
export const cloudFlashPath = '/flash'

export function cloudFlashUrl(tool?: 'link'): string {
  return tool ? `${cloudFlashPath}?tool=${tool}` : cloudFlashPath
}

/**
 * The workspace URLs before August 2026 doubled the segment
 * (/frames/frames/<id>, /frames/scenes/<frameId>/<sceneId>), and until
 * 2026.10 the apps and photos pages sat under the mount (/frames/apps/…,
 * /frames/photos, /frames/scenes). Old bookmarks and emails still carry them; this maps one
 * to its current shape, or returns null when the path is already current.
 */
export function legacyCloudPathRedirect(pathname: string): string | null {
  const frameMatch = /^\/frames\/frames\/([^/]+)\/?$/.exec(pathname)
  if (frameMatch) {
    return `${cloudRouteBasePath}/${frameMatch[1]}`
  }
  const sceneMatch = /^\/frames\/scenes\/([^/]+)(?:\/([^/]+))?\/?$/.exec(pathname)
  if (sceneMatch) {
    return `${cloudRouteBasePath}/${sceneMatch[1]}/scenes${sceneMatch[2] ? `/${sceneMatch[2]}` : ''}`
  }
  if (/^\/frames\/photos\/?$/.test(pathname)) {
    return cloudPhotosBasePath
  }
  if (/^\/frames\/scenes\/?$/.test(pathname)) {
    return '/scenes'
  }
  const appsMatch = /^\/frames\/apps(?:\/(.*))?$/.exec(pathname)
  if (appsMatch) {
    const tail = (appsMatch[1] ?? '').replace(/\/$/, '')
    if (!tail || tail === 'system' || tail.startsWith('system/')) {
      return `${cloudAppsBasePath}${tail ? `/${tail}` : ''}`
    }
    return `${cloudAppsBasePath}/frames/${tail}`
  }
  return null
}
