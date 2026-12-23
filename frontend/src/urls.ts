import { getRouteBasePath } from './utils/getBasePath'
import { frameAdminPath, isInFrameAdminMode } from './utils/frameAdmin'
import { getFrameControlFrameId } from './utils/frameControlMode'
import type { FrameId } from './utils/frameId'
import { isCloudMode } from './utils/cloudMode'

// Self-hosted: the frames home at /frames, a frame at /frames/<id> and
// /scenes/<frameId>/<sceneId> beside them under the base path; the base
// path's root goes to the home page (getRouteRedirects in scenes/scenes.tsx). Cloud: the SPA is mounted AT /frames, so a
// frame is /frames/<id> (not /frames/frames/<id>) and its scenes nest under
// it — /frames/<id>/scenes/<sceneId>. The apps and photos pages are not
// about one frame, so on the cloud they sit beside the mount at the origin
// root — /apps, /apps/system/<keyword>, /apps/frames/<id>/…, /photos — and
// the cloud serves the shell there too (appsUrl below, cloud-frontend/src/
// routes.ts, app/apps and app/photos in auth-web).
//
// A frame tool is a path segment: /frames/<id>/logs. The overview is the
// bare frame path. (`?tool=` is still read by the router for old links.)
function frameUrl(id: FrameId, tool?: string): string {
  const path = isCloudMode() ? getRouteBasePath() + '/' + id : getRouteBasePath() + '/frames/' + id
  if (!tool || tool === 'overview') {
    return path
  }
  // `:tool` is the router pattern (scenes.tsx); encoding it would register
  // `/frames/:id/%3Atool` and no tool route would ever match.
  return path + '/' + (tool.startsWith(':') ? tool : encodeURIComponent(tool))
}

function scenesUrl(frameId?: FrameId, sceneId?: string): string {
  if (isCloudMode() && frameId) {
    return getRouteBasePath() + '/' + frameId + '/scenes' + (sceneId ? '/' + sceneId : '')
  }
  if (isCloudMode()) {
    // The scenes library (the store, the private scenes, the installed
    // ones) sits beside the /frames mount like the apps and photos pages;
    // signed out it is the public store.
    return '/scenes'
  }
  return getRouteBasePath() + '/scenes' + (frameId ? '/' + frameId : '') + (frameId && sceneId ? '/' + sceneId : '')
}

// The global settings page. Self-hosted it is one long page of anchored
// sections (/settings#settings-ai-chat). On the cloud it is a set of pages —
// the account's backends, service keys, SSH keys, usage, backups, activity,
// security and developer pages (scenes/settings/account/accountPages.ts) —
// each at /account/<page>, the address the account pages have always had;
// the bare /account lands on the first. The cloud serves this SPA's shell
// at /account/** as well as at its /frames mount (cloud-frontend/src/routes.ts
// cloudAccountBasePath mirrors the constant), so the rail gear is an in-app
// route on every control plane.
function settingsUrl(page?: string): string {
  if (isInFrameAdminMode()) {
    return frameControlUrl('settings')
  }
  // `:page` is the router pattern (scenes.tsx); encoding it would register
  // `/settings/%3Apage` and the page routes would never match.
  const segment = page ? '/' + (page.startsWith(':') ? page : encodeURIComponent(page)) : ''
  if (isCloudMode()) {
    return '/account' + segment
  }
  return getRouteBasePath() + '/settings' + segment
}

function frameControlUrl(tool?: string): string {
  return frameUrl(getFrameControlFrameId(), tool)
}

function frameControlScenesUrl(sceneId?: string): string {
  return getRouteBasePath() + '/scenes/' + getFrameControlFrameId() + (sceneId ? '/' + sceneId : '')
}

function framesUrl(): string {
  if (isInFrameAdminMode()) {
    return getRouteBasePath() + frameAdminPath()
  }
  // The cloud mounts the SPA AT /frames (its route base path).
  return isCloudMode() ? getRouteBasePath() || '/' : getRouteBasePath() + '/frames'
}

export const urls = {
  /** Cloud only: the account's usage page (quotas, AI usage). */
  accountUsage: () => settingsUrl('usage'),
  frames: framesUrl,
  /** Where the rail's logo goes: the home page (hello, recent frames,
   * scenes and albums, usage), also where a backend's root and its login
   * land; the on-device admin panel is one frame and has none. */
  home: () => (isCloudMode() ? '/home' : isInFrameAdminMode() ? framesUrl() : getRouteBasePath() + '/home'),
  frame: frameUrl,
  frameControl: frameControlUrl,
  scenes: scenesUrl,
  frameControlScenes: frameControlScenesUrl,
  /** The old address of the store front, kept as an alias of the library;
   * the scenes host's root is the store front too. */
  store: () => '/store',
  /** A backend's saved scene (a template, the local scenes page) in the
   * scene editor. Four segments, so no /scenes/:frameId/:sceneId reads it
   * as a frame named "local". `:templateId` is the router pattern. */
  localScene: (templateId: string) =>
    getRouteBasePath() +
    '/scenes/local/' +
    (templateId.startsWith(':') ? templateId : encodeURIComponent(templateId)) +
    '/edit',
  /** The scenes library (the store, the private scenes): the scenes page
   * without a frame, with the page in the query so the frame routes stay
   * what they are. The store is the bare page. Signed out on the cloud the
   * store front at /store is all there is, and its links stay on it. */
  scenesHome: (
    page?: string | null,
    filters?: {
      category?: string | null
      /** The store's Layouts side (`layouts`); scenes are the default. A category names its own kind. */
      kind?: string | null
      visibility?: string | null
      frame?: string | number | null
    }
  ) => {
    const params = new URLSearchParams()
    if (page && page !== 'store') {
      params.set('page', page)
    }
    if (filters?.category) {
      params.set('category', filters.category)
    } else if (filters?.kind === 'layouts') {
      params.set('kind', 'layouts')
    }
    if (filters?.visibility) {
      params.set('visibility', filters.visibility)
    }
    if (filters?.frame !== undefined && filters?.frame !== null && filters.frame !== '') {
      params.set('frame', String(filters.frame))
    }
    const query = params.toString()
    return scenesUrl() + (query ? '?' + query : '')
  },
  /** A frame's apps: /apps/<frameId>/<sceneId>/<nodeId> self-hosted,
   * /apps/frames/<frameId>/… on the cloud (the bare path is the first frame). */
  apps: (frameId?: FrameId, sceneId?: string, nodeId?: string) =>
    (isCloudMode() ? '/apps/frames' : getRouteBasePath() + '/apps') +
    (frameId ? '/' + frameId : '') +
    (frameId && sceneId ? '/' + sceneId : '') +
    (frameId && sceneId && nodeId ? '/' + nodeId : ''),
  /** Where the rail's Apps button lands without a remembered page: the
   * cloud's bare /apps (the system apps), the system apps self-hosted. */
  appsHome: () => (isCloudMode() ? '/apps' : getRouteBasePath() + '/apps/system'),
  // The folder rides in the query (?folder=Summer%2FBeach), not the path, so
  // one route pattern covers every depth.
  photos: (folder?: string | null) =>
    (isCloudMode() ? '/photos' : getRouteBasePath() + '/photos') +
    (folder ? '?' + new URLSearchParams({ folder }).toString() : ''),
  // `:keyword` is the router pattern (scenes.tsx); encoding it would register
  // `/apps/system/%3Akeyword` and the route would never match.
  systemApps: (keyword?: string | null) =>
    (isCloudMode() ? '/apps/system' : getRouteBasePath() + '/apps/system') +
    (keyword ? '/' + (keyword.startsWith(':') ? keyword : encodeURIComponent(keyword)) : ''),
  settings: settingsUrl,
  login: () => getRouteBasePath() + '/login',
  logout: () => getRouteBasePath() + '/logout',
  signup: () => getRouteBasePath() + '/signup',
  setupUnavailable: () => getRouteBasePath() + '/setup-unavailable',
} as const
