import { isService, serviceFields } from './services'
import { parseAppConfig, sceneNodeIs } from './sceneAccess'
import { sceneNodes } from './sceneApp'

/**
 * Which services a scene's apps declare (`settings` in each app's config.json), and what of the saved keys a preview
 * of those scenes is handed. One reading for everything that asks: the forms that want a key, the grants of an
 * install, the question before a preview, and the keys the preview gets (`previewServiceSettings`). A service this
 * does not find is a key the preview does not have, so a reading that misses one withholds it, never leaks it.
 *
 * The cloud server compiles this file too: no browser, no app catalogue of its own.
 */

type Json = Record<string, unknown>

/** Service settings as the routes answer them: `{service: {field: value}}`. */
export type ServiceSettings = Record<string, Record<string, unknown>>

// App keyword -> services, for the apps a scene names without carrying their files. Built-in Nim apps that were
// retired (data/immich, data/unsplash, ...) stay listed: scenes saved before still name them, and what replaces them
// declares the same. preview-settings.test.ts holds this to the apps' config.json files.
const appServices: Readonly<Record<string, readonly string[]>> = {
  'data/frameOSGallery': ['frameOS'],
  'data/haSensor': ['homeAssistant'],
  'data/immich': ['immich'],
  'data/openaiImage': ['openAI'],
  'data/openaiText': ['openAI'],
  'data/unsplash': ['unsplash'],
}

function record(value: unknown): Json | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : null
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []
}

/** An app's files, null when it carries none (an empty object is none: the frame then looks further). */
export function appFiles(sources: unknown): Record<string, string> | null {
  const files = record(sources)
  return files && Object.keys(files).length > 0 ? (files as Record<string, string>) : null
}

/** The services an app's own config.json lists; null when it has no config.json that is one. */
export function servicesOfFiles(files: Record<string, string> | null): string[] | null {
  const config = parseAppConfig(files?.['config.json'])
  return config ? strings(config['settings']) : null
}

/** By keyword, also the bare name older scenes carry (`unsplash` for `data/unsplash`). */
function byKeyword<T>(table: Readonly<Record<string, T>>, keyword: string): T | undefined {
  if (Object.prototype.hasOwnProperty.call(table, keyword)) {
    return table[keyword]
  }
  const key = keyword.includes('/') ? undefined : Object.keys(table).find((name) => name.endsWith(`/${keyword}`))
  return key === undefined ? undefined : table[key]
}

/**
 * The services the scenes declare, in the order found. An app is picked as the frame picks it: the node's own files,
 * else the scene's app of that keyword, else the app the keyword names in `catalogue` or in the table above.
 */
export function declaredServices(
  scenes: readonly unknown[],
  catalogue: Readonly<Record<string, { settings?: unknown }>> = {}
): string[] {
  const found = new Set<string>()
  for (const scene of scenes) {
    const apps = record(record(scene)?.['apps'])
    for (const node of sceneNodes(record(scene)) as unknown[]) {
      if (!sceneNodeIs(node, 'app')) {
        continue
      }
      const data = record(record(node)?.['data'])
      const keyword = typeof data?.['keyword'] === 'string' ? data['keyword'] : ''
      const sceneApp = apps && Object.prototype.hasOwnProperty.call(apps, keyword) ? record(apps[keyword]) : null
      const files = appFiles(data?.['sources']) ?? appFiles(sceneApp?.['sources'])
      const services = files
        ? (servicesOfFiles(files) ?? [])
        : sceneApp?.['settings'] !== undefined
          ? strings(sceneApp['settings'])
          : strings(byKeyword(catalogue, keyword)?.settings ?? byKeyword(appServices, keyword))
      services.filter(isService).forEach((service) => found.add(service))
    }
  }
  return [...found]
}

/**
 * What a preview is handed of `settings`: the named services alone, and of each the fields a frame gets (never the
 * control plane's own, docs/services.json `planeFields`), where there is a value.
 */
export function previewServiceSettings(settings: unknown, services: readonly string[]): ServiceSettings {
  const groups = record(settings)
  const handed: ServiceSettings = {}
  for (const service of services) {
    const group = isService(service) ? record(groups?.[service]) : null
    if (!group) {
      continue
    }
    const fields = serviceFields(service, settings)
      .filter(({ name }) => typeof group[name] === 'string' && group[name] !== '')
      .map(({ name }) => [name, group[name]] as const)
    if (fields.length > 0) {
      handed[service] = Object.fromEntries(fields)
    }
  }
  return handed
}

/** The query a preview reads the saved keys with: those services, and nothing else of the settings. */
export function revealServicesQuery(services: readonly string[]): string {
  return `reveal=1&services=${encodeURIComponent([...services].sort().join(','))}`
}

/** `services` as a settings route was asked for them. */
export function servicesOfQuery(value: string | null): string[] {
  return (value ?? '').split(',').filter(isService)
}
