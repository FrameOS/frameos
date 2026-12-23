import { KNOWN_SERVICES, OTHER_SETTINGS_GROUPS, type KnownService } from '../generated/services.gen'

/**
 * A field's `settingsKey` ("openAI.apiKey", or a key of the owner's own, "todoist.token"): while the field is empty,
 * the app reads that service key in its place (docs/scene-guide.md "Service keys"; the frame's half is `settingsLinks`
 * in js_runtime/app_runtime.nim). The key's value never enters the scene: what a form shows for it is where it comes
 * from.
 */
export function settingsKeyGroup(settingsKey: unknown): string | null {
  const [, group] =
    typeof settingsKey === 'string' ? (/^([A-Za-z][A-Za-z0-9_]*)\.[A-Za-z0-9_]+$/.exec(settingsKey) ?? []) : []
  return group ?? null
}

/** What an empty field shows: its own placeholder, else where its value comes from. */
export function fieldPlaceholder(field: {
  placeholder?: string | undefined
  settingsKey?: string | undefined
}): string | undefined {
  const group = settingsKeyGroup(field.settingsKey)
  return field.placeholder || (group ? `${serviceTitle(group)} settings` : field.placeholder)
}

/**
 * The services whose keys scenes read (docs/service-keys.md): those FrameOS knows (docs/services.json) and any other,
 * a name with keys of the owner's own. Each is a settings group of its own on both planes and on the frame. The rule
 * for a name is backend/app/utils/services.py's too, pinned by docs/service-key-fixtures.json.
 */
export const MAX_OWN_KEYS = 32
/** All of them together: a frame reads its service settings into a small bounded buffer. */
export const MAX_OWN_KEYS_BYTES = 8192

export function knownService(service: string): KnownService | undefined {
  return KNOWN_SERVICES.find(({ id }) => id === service)
}

export function serviceTitle(service: string): string {
  return knownService(service)?.title ?? service
}

/** What a scene that asks for a service is given, in words: "OpenAI API key", "todoist key". */
export function serviceKeyLabel(service: string): string {
  return knownService(service)?.key ?? `${service} key`
}

const takenNames = new Set(
  [...KNOWN_SERVICES.map(({ id }) => id), ...OTHER_SETTINGS_GROUPS].map((n) => n.toLowerCase())
)

function isKeyName(name: unknown): name is string {
  return typeof name === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(name) && !(name in {})
}

/** A service FrameOS does not know: every field of it is a key of the owner's. */
export function isOwnService(name: unknown): name is string {
  return isKeyName(name) && !takenNames.has(name.toLowerCase())
}

/** Whether a scene may be granted a settings group at all. */
export function isService(name: string): boolean {
  return knownService(name) !== undefined || isOwnService(name)
}

/** "todoist.token" as its service and field, null for no such name. */
export function ownKeyName(name: unknown): { service: string; field: string } | null {
  const [service, field, ...rest] = typeof name === 'string' ? name.split('.') : []
  return isOwnService(service) && isKeyName(field) && rest.length === 0 ? { service, field } : null
}

function entriesOf(value: unknown): [string, unknown][] {
  return value && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value) : []
}

/** The owner's own keys in the settings, by name ("todoist.token"), in order. */
export function ownKeyNames(settings: unknown): string[] {
  return entriesOf(settings)
    .flatMap(([service, fields]) => entriesOf(fields).map(([field]) => `${service}.${field}`))
    .filter((name) => ownKeyName(name) !== null)
    .sort()
}

export interface ServiceField {
  name: string
  label: string
  secret: boolean
  placeholder?: string
}

/** What a form shows of a service: the fields a frame gets, or an own one's keys, those `scenes` name included. */
export function serviceFields(service: string, settings: unknown, scenes: readonly unknown[] = []): ServiceField[] {
  const known = knownService(service)
  if (known) {
    return known.fields.map((field) => ({ ...field, secret: !!field.secret }))
  }
  const held = entriesOf(entriesOf(settings).find(([group]) => group === service)?.[1]).map(([field]) => field)
  return [...new Set([...ownKeyFieldsInScenes(scenes, service), ...held])].map((name) => ({
    name,
    label: name,
    secret: true,
  }))
}

/** The services with a key saved, those FrameOS knows first. */
export function servicesWithKeys(settings: unknown): string[] {
  const groups = Object.fromEntries(entriesOf(settings))
  const filled = (service: string): boolean =>
    serviceFields(service, settings).some(({ name }) => entriesOf(groups[service]).some(([f, v]) => f === name && !!v))
  return [...KNOWN_SERVICES.map(({ id }) => id), ...Object.keys(groups).filter(isOwnService).sort()].filter(filled)
}

/**
 * The fields of a service of the owner's own that scenes name: in a field's `settingsKey`, or in
 * `frameos.getSetting("todoist", "token")` in an app's code.
 */
export function ownKeyFieldsInScenes(scenes: readonly unknown[], service: string): string[] {
  const names = new Set<string>()
  const read = (value: unknown, key?: string): void => {
    if (typeof value === 'string') {
      const found =
        key === 'settingsKey'
          ? [value]
          : [
              ...[...value.matchAll(/"settingsKey"\s*:\s*"([^"]*)"/g)].map((match) => match[1]),
              ...[...value.matchAll(/getSetting\(\s*['"](\w+)['"]\s*,\s*['"](\w+)['"]/g)].map(
                (match) => `${match[1]}.${match[2]}`
              ),
            ]
      for (const text of found) {
        const name = ownKeyName(text)
        if (name?.service === service) {
          names.add(name.field)
        }
      }
    } else if (value && typeof value === 'object') {
      Object.entries(value).forEach(([name, entry]) => read(entry, name))
    }
  }
  scenes.forEach((scene) => read(scene))
  return [...names].sort()
}
