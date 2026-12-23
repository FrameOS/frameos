import { SETTINGS_KEY_TITLES, settingsKeyTitle } from './sceneAccess'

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
  return field.placeholder || (group ? `${settingsKeyTitle(group)} settings` : field.placeholder)
}

/**
 * The settings group of the owner's own keys, `{service: {field: value}}` (docs/service-keys.md), on both planes and
 * on the frame. The names it may have are pinned to backend/app/utils/custom_keys.py by docs/custom-key-fixtures.json.
 */
export const CUSTOM_KEYS_GROUP = 'custom'
export type CustomKeys = Record<string, Record<string, string>>
export const MAX_CUSTOM_KEYS = 32
/** All of them together: a frame reads its service settings into a small bounded buffer. */
export const MAX_CUSTOM_KEYS_BYTES = 8192

// What names something else: the services every runtime knows and the other settings groups.
const reservedServices = new Set(
  [
    ...Object.keys(SETTINGS_KEY_TITLES),
    CUSTOM_KEYS_GROUP,
    'defaults',
    'posthog',
    'repositories',
    'personal',
    'ssh_keys',
    'buildEnvironment',
    'buildHost',
    'modalSandbox',
    'frame',
    'schedule',
  ].map((name) => name.toLowerCase())
)

function isKeyName(name: unknown): name is string {
  return typeof name === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(name) && !(name in {})
}

/** Whether a settings namespace is a service of the owner's own. */
export function isCustomKeyService(name: unknown): name is string {
  return isKeyName(name) && !reservedServices.has(name.toLowerCase())
}

/** Whether an app may be granted a settings namespace: a service every runtime knows, or one of the owner's own. */
export function isServiceKeyGroup(name: string): boolean {
  return Object.keys(SETTINGS_KEY_TITLES).includes(name) || isCustomKeyService(name)
}

/** "todoist.token" as its service and field, null for no such name. */
export function customKeyName(name: unknown): { service: string; field: string } | null {
  const [service, field, ...rest] = typeof name === 'string' ? name.split('.') : []
  return isCustomKeyService(service) && isKeyName(field) && rest.length === 0 ? { service, field } : null
}

function entriesOf(value: unknown): [string, unknown][] {
  return value && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value) : []
}

/** The owner's own keys out of the settings, by name ("todoist.token"), in order. */
export function customKeyNames(settings: unknown): string[] {
  const custom = entriesOf(settings).find(([group]) => group === CUSTOM_KEYS_GROUP)?.[1]
  return entriesOf(custom)
    .flatMap(([service, fields]) => entriesOf(fields).map(([field]) => `${service}.${field}`))
    .filter((name) => customKeyName(name) !== null)
    .sort()
}

/** The settings with each service of the owner's own a group like the others, as a scene names it. */
export function withCustomKeyGroups(settings: Record<string, unknown>): Record<string, unknown> {
  const { [CUSTOM_KEYS_GROUP]: custom, ...groups } = settings
  return { ...groups, ...Object.fromEntries(entriesOf(custom).filter(([service]) => isCustomKeyService(service))) }
}

/** The settings without one namespace a scene may ask for, the owner's own included. */
export function withoutKeyGroup<T extends Record<string, unknown>>(settings: T, group: string): T {
  const result: Record<string, unknown> = { ...settings }
  delete result[group]
  if (result[CUSTOM_KEYS_GROUP]) {
    result[CUSTOM_KEYS_GROUP] = Object.fromEntries(
      entriesOf(result[CUSTOM_KEYS_GROUP]).filter(([service]) => service !== group)
    )
  }
  return result as T
}

/**
 * The fields of a service of the owner's own that scenes name: in a field's `settingsKey`, or in
 * `frameos.getSetting("todoist", "token")` in an app's code.
 */
export function customKeyFieldsInScenes(scenes: readonly unknown[], service: string): string[] {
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
        const name = customKeyName(text)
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
