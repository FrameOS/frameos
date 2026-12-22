import { settingsKeyTitle } from './sceneAccess'

/**
 * A field's `settingsKey` ("openAI.apiKey"): while the field is empty, the app reads that service key in its place
 * (docs/scene-guide.md "Service keys"; the frame's half is `settingsLinks` in js_runtime/app_runtime.nim). The key's
 * value never enters the scene: what a form shows for it is where it comes from.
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
  return field.placeholder || (group ? `From your ${settingsKeyTitle(group)} settings` : field.placeholder)
}
