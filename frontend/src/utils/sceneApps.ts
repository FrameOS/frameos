import type { AppConfig, AppNodeData, CodeNodeData, FrameScene, SceneApp } from '../types'
import { apiFetch } from './apiFetch'
import { embeddedBuiltinAppSources } from '../generated/builtinApps'
import { embeddedRepoAppConfigs, embeddedRepoAppSources } from '../generated/repoApps'
import { sceneNodes } from './sceneApp'

export const javascriptAppSourceFiles = ['app.ts', 'app.js', 'app.tsx', 'app.jsx']
export const javascriptCatalogAppKeywords = Object.keys(embeddedRepoAppConfigs)

export function isRepoAppKeyword(keyword?: string | null): boolean {
  return !!keyword && keyword.startsWith('repo/')
}

export function isJavaScriptCatalogApp(keyword?: string | null): boolean {
  return !!keyword && javascriptCatalogAppKeywords.includes(keyword)
}

// The starters you write your own code from. Every other catalog app is a
// finished app (Weather, Unsplash, …) and lists under its own category.
const javascriptTemplateAppKeywords = ['jsImage', 'jsLogic', 'jsSvg', 'jsText'].map(
  (name) => repoAppKeywordByName(name) ?? name
)

/** A repo JS app's keyword by its name. The folder it sits in (repo/apps/image,
 * text, json, logic) has changed before: until 2026.10.13 every app was under
 * repo/apps/code, and scenes saved then still name that origin. */
export function repoAppKeywordByName(name: string): string | undefined {
  return javascriptCatalogAppKeywords.find((keyword) => keyword.slice(keyword.lastIndexOf('/') + 1) === name)
}

/** Where an app lists in the apps panel and the new node picker. */
export function appListCategory(keyword: string, app: Pick<AppConfig, 'category'>): string {
  if (javascriptTemplateAppKeywords.includes(keyword)) {
    return 'code'
  }
  return (app.category || 'other').toLowerCase()
}

export function javascriptCatalogAppLabel(keyword: string, app?: Pick<AppConfig, 'name'> | null): string {
  return `code: ${app?.name ?? keyword}`
}

export function hasJavaScriptAppSource(sources?: Record<string, string> | null): boolean {
  return !!sources && javascriptAppSourceFiles.some((file) => !!sources[file])
}

/** Nim app sources, with or without a JavaScript sibling. */
export function hasNimAppSource(sources?: Record<string, string> | null): boolean {
  return !!(sources?.['app.nim'] || sources?.['config.nim'])
}

/** Nim app sources with no JavaScript sibling: nothing runs them since FrameOS 2026.12.0. */
export function hasNimOnlyAppSource(sources?: Record<string, string> | null): boolean {
  return hasNimAppSource(sources) && !hasJavaScriptAppSource(sources)
}

/** A code node written in Nim with no JavaScript twin. */
export function codeNodeCarriesNim(data?: Partial<CodeNodeData> | null): boolean {
  return !!data?.code?.trim() && !data?.codeJS?.trim()
}

/**
 * True when the scene carries Nim that nothing runs any more (compiled scenes
 * were removed in FrameOS 2026.12.0): Nim-only app sources (on the scene's
 * apps or an app node), a Nim code node with no JavaScript twin, or a source
 * node. Such a scene renders what the interpreter can; the converter brings
 * the rest across. Mirrors `scene_carries_nim` in
 * backend/app/utils/scene_execution.py (docs/scene-nim-fixtures.json).
 */
export function sceneCarriesNim(scene: Partial<FrameScene>): boolean {
  if (Object.values(scene.apps ?? {}).some((app) => hasNimOnlyAppSource(app.sources))) {
    return true
  }

  return sceneNodes(scene).some((node) => {
    if (node.type === 'app') {
      const data = node.data as AppNodeData | undefined
      return (
        hasNimOnlyAppSource(data?.sources) || hasNimOnlyAppSource(scene.apps?.[data?.keyword ?? '']?.sources)
      )
    }
    if (node.type === 'code') {
      return codeNodeCarriesNim(node.data as CodeNodeData | undefined)
    }
    return node.type === 'source'
  })
}

function parseAppConfigFromSources(sources?: Record<string, string> | null): Partial<AppConfig> {
  if (!sources?.['config.json']) {
    return {}
  }
  try {
    const config = JSON.parse(sources['config.json'])
    return typeof config === 'object' && config ? config : {}
  } catch {
    return {}
  }
}

type LegacyAppOrigin = { source?: string }

function stripUndefined<T extends Record<string, any>>(object: T): T {
  return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined)) as T
}

export function appOrigin(app?: (Partial<Pick<AppConfig, 'origin'>> & LegacyAppOrigin) | null): string | undefined {
  return app?.origin ?? app?.source
}

function hasSceneAppSources(sources?: Record<string, string> | null): boolean {
  return !!sources && Object.keys(sources).length > 0
}

export function canonicalEmbeddedRepoAppKeyword(keyword?: string | null): string | undefined {
  if (!keyword) {
    return undefined
  }
  if (embeddedRepoAppSources[keyword]) {
    return keyword
  }
  if (!isRepoAppKeyword(keyword)) {
    return undefined
  }

  const parts = keyword.split('/').filter(Boolean)
  const appName = parts[parts.length - 1]
  const current = appName ? repoAppKeywordByName(appName) : undefined
  return current && embeddedRepoAppSources[current] ? current : undefined
}

export function embeddedRepoAppSourcesForOrigin(origin?: string | null): Record<string, string> | undefined {
  const keyword = canonicalEmbeddedRepoAppKeyword(origin)
  const sources = keyword ? embeddedRepoAppSources[keyword] : undefined
  return sources ? { ...sources } : undefined
}

export function sceneAppWithOrigin(sceneApp: SceneApp, fallbackOrigin?: string): SceneApp {
  const { source: _legacySource, ...sceneAppWithoutLegacySource } = sceneApp as SceneApp & LegacyAppOrigin
  const origin = appOrigin(sceneApp) || fallbackOrigin
  const canonicalOrigin = canonicalEmbeddedRepoAppKeyword(origin)
  const sources = hasSceneAppSources(sceneApp.sources)
    ? sceneApp.sources
    : embeddedRepoAppSourcesForOrigin(origin) || sceneApp.sources || {}
  return stripUndefined({
    ...sceneAppWithoutLegacySource,
    origin: canonicalOrigin || origin,
    sources,
  }) as SceneApp
}

export function normalizeSceneApps(sceneApps?: Record<string, SceneApp> | null): Record<string, SceneApp> {
  return Object.fromEntries(
    Object.entries(sceneApps ?? {}).map(([keyword, sceneApp]) => [keyword, sceneAppWithOrigin(sceneApp, keyword)])
  )
}

export function sceneAppToAppConfig(sceneApp: SceneApp): AppConfig {
  const sourceConfig = parseAppConfigFromSources(sceneApp.sources)
  const origin = appOrigin(sceneApp)
  return {
    name: sceneApp.name || sourceConfig.name || origin || 'Scene app',
    category: sceneApp.category || sourceConfig.category,
    description: sceneApp.description || sourceConfig.description,
    version: sceneApp.version || sourceConfig.version,
    settings: sceneApp.settings || sourceConfig.settings,
    apt: sceneApp.apt || sourceConfig.apt,
    fields: sceneApp.fields || sourceConfig.fields,
    output: sceneApp.output || sourceConfig.output,
    cache: sceneApp.cache || sourceConfig.cache,
    origin,
  } as AppConfig
}

export function sceneAppsToAppConfigs(scene?: FrameScene | null): Record<string, AppConfig> {
  return Object.fromEntries(
    Object.entries(normalizeSceneApps(scene?.apps)).map(([keyword, sceneApp]) => [
      keyword,
      sceneAppToAppConfig(sceneApp),
    ])
  )
}

export function mergeSceneAndCatalogApps(
  apps: Record<string, AppConfig>,
  scene?: FrameScene | null
): Record<string, AppConfig> {
  return { ...apps, ...sceneAppsToAppConfigs(scene) }
}

/** The apps to pick a new node from. One on its way out (`deprecated` in its
 * config.json) is not offered; a node that has it is still drawn and edited,
 * so look a keyword up in the whole list, never in this one. */
export function offeredApps(apps: Record<string, AppConfig>): Record<string, AppConfig> {
  return Object.fromEntries(Object.entries(apps).filter(([, app]) => !app.deprecated))
}

export function appTag(app?: (Pick<AppConfig, 'origin'> & LegacyAppOrigin) | null): string | null {
  const origin = appOrigin(app)
  if (!origin) {
    return null
  }
  const parts = origin.split('/')
  if (parts[0] === 'repo' && parts[1] === 'apps' && parts[2]) {
    return parts[2]
  }
  if (parts[0] === 'repo' && parts[1]) {
    return parts[1]
  }
  if (parts[0] === 'scene') {
    return 'scene'
  }
  return parts[0] || null
}

export function appLabel(app: AppConfig, prefix?: string): string {
  const tag = appTag(app)
  return `${prefix ? `${prefix}: ` : ''}${app.name}${tag ? ` [${tag}]` : ''}`
}

export async function loadAppSources(keyword: string): Promise<Record<string, string>> {
  const embeddedSources = embeddedRepoAppSources[keyword] ?? embeddedBuiltinAppSources[keyword]
  if (embeddedSources) {
    return { ...embeddedSources }
  }

  const response = await apiFetch(`/api/apps/source?keyword=${encodeURIComponent(keyword)}`)
  if (!response.ok) {
    return {}
  }
  return await response.json()
}

export function nextSceneAppKey(
  sceneApps: Record<string, SceneApp>,
  keyword: string,
  app?: Partial<Pick<AppConfig, 'name'>> | null
): string {
  const keywordParts = keyword.split('/').filter(Boolean)
  const rawBase = keywordParts[keywordParts.length - 1] || app?.name || 'app'
  const base = rawBase.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/(^-|-$)/g, '') || 'app'
  if (!sceneApps[base]) {
    return base
  }
  let index = 2
  let key = `${base}-${index}`
  while (sceneApps[key]) {
    index += 1
    key = `${base}-${index}`
  }
  return key
}

export function buildSceneApp(
  keyword: string,
  app: Partial<AppConfig> | undefined,
  sources: Record<string, string>,
  previous?: Partial<SceneApp>
): SceneApp {
  const sourceConfig = parseAppConfigFromSources(sources)
  const origin = appOrigin(previous) || appOrigin(app) || (isRepoAppKeyword(keyword) ? keyword : undefined)
  const { source: _legacySource, ...previousWithoutLegacySource } = (previous ?? {}) as Partial<SceneApp> &
    LegacyAppOrigin
  return stripUndefined({
    ...previousWithoutLegacySource,
    origin,
    name: sourceConfig.name || previous?.name || app?.name || keyword,
    category: sourceConfig.category || previous?.category || app?.category,
    description: sourceConfig.description || previous?.description || app?.description,
    version: sourceConfig.version || previous?.version || app?.version,
    settings: sourceConfig.settings || previous?.settings || app?.settings,
    apt: sourceConfig.apt || previous?.apt || app?.apt,
    fields: sourceConfig.fields || previous?.fields || app?.fields,
    output: sourceConfig.output || previous?.output || app?.output,
    cache: sourceConfig.cache || previous?.cache || app?.cache,
    sources,
  }) as SceneApp
}

export interface InstalledSceneApp {
  sceneApps: Record<string, SceneApp>
  keyword: string
  app: AppConfig | null
}

export async function installSceneAppForKeyword(
  sceneApps: Record<string, SceneApp>,
  keyword: string,
  app: Partial<AppConfig> | undefined
): Promise<InstalledSceneApp> {
  if (!isRepoAppKeyword(keyword)) {
    return {
      sceneApps,
      keyword,
      app: (app as AppConfig | undefined) ?? null,
    }
  }
  const sources = await loadAppSources(keyword)
  const sceneKeyword = nextSceneAppKey(sceneApps, keyword, app)
  const sceneApp = buildSceneApp(sceneKeyword, app, sources, { origin: appOrigin(app) || keyword })
  return {
    sceneApps: {
      ...sceneApps,
      [sceneKeyword]: sceneApp,
    },
    keyword: sceneKeyword,
    app: sceneAppToAppConfig(sceneApp),
  }
}

export function updateSceneAppsInScenes(
  scenes: FrameScene[] | undefined,
  sceneId: string,
  apps: Record<string, SceneApp>,
  nodes?: FrameScene['nodes']
): FrameScene[] | undefined {
  const normalizedApps = normalizeSceneApps(apps)
  return scenes?.map((scene) =>
    scene.id === sceneId
      ? {
          ...scene,
          apps: normalizedApps,
          ...(nodes ? { nodes } : {}),
        }
      : scene
  )
}
