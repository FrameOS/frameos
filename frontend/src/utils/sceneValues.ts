// Typed values in scenes.json (docs/greenfield.md step 1.3, docs/scene-apps.md
// "Typed values"): a boolean, integer or float field's value is written as a
// JSON boolean or number, not as its text. Every runtime reads both forms
// (values.valueFromJsonByType, app_config.nim, runtimeConfigFromNode), so this
// changes what is written, never what a frame does. docs/scene-value-fixtures.json
// pins the rule; frameos/tools/convert_scene_fields.py replays the same corpus.
import { parseAppConfig } from './sceneAccess'

const INTEGER = /^-?\d+$/
const DECIMAL = /^-?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/

/** How a value of a field of type `type` is written: booleans and numbers as JSON, anything else as it is. */
export function typedFieldValue(value: unknown, type: string | undefined): unknown {
  if (typeof value !== 'string') {
    return value
  }
  if (type === 'boolean') {
    const text = value.trim().toLowerCase()
    return text === 'true' ? true : text === 'false' ? false : value
  }
  if (type === 'integer') {
    const text = value.trim()
    if (!INTEGER.test(text)) {
      return value
    }
    const number = Number(text)
    return Number.isSafeInteger(number) ? number : value
  }
  if (type === 'float') {
    if (!DECIMAL.test(value)) {
      return value
    }
    const number = Number(value)
    return Number.isFinite(number) ? number : value
  }
  return value
}

type AppFieldTypes = Record<string, string>

/** {name: type} of an app's fields, the first declaration of a name winning, as every reader takes them. */
export function appFieldTypes(config: unknown): AppFieldTypes {
  const types: AppFieldTypes = {}
  const fields = config && typeof config === 'object' ? (config as { fields?: unknown }).fields : undefined
  if (!Array.isArray(fields)) {
    return types
  }
  for (const field of fields) {
    if (field && typeof field === 'object' && typeof field.name === 'string' && !(field.name in types)) {
      types[field.name] = typeof field.type === 'string' ? field.type : ''
    }
  }
  return types
}

/**
 * The scene with its fields' values and its app nodes' config typed. An app's field types come from the
 * scene's own `apps` (its config.json, read strictly) or, for a built-in, from `builtinConfig` (the SPA's is `typedSceneForSave`). Returns the
 * same object when nothing changes, a copy otherwise.
 */
export function typedSceneValues<T extends Record<string, any>>(
  scene: T,
  builtinConfig: (keyword: string) => unknown = () => undefined
): T {
  let changed = false
  const fields = Array.isArray(scene.fields)
    ? scene.fields.map((field: any) => {
        if (!field || typeof field !== 'object' || !('value' in field)) {
          return field
        }
        const value = typedFieldValue(field.value, field.type)
        if (value === field.value) {
          return field
        }
        changed = true
        return { ...field, value }
      })
    : scene.fields
  const cache = new Map<string, AppFieldTypes>()
  const typesOf = (keyword: string): AppFieldTypes => {
    let types = cache.get(keyword)
    if (!types) {
      const own = scene.apps && typeof scene.apps === 'object' ? scene.apps[keyword] : undefined
      const sources = own && typeof own === 'object' ? own.sources : undefined
      types =
        sources && typeof sources === 'object'
          ? appFieldTypes(parseAppConfig(sources['config.json']))
          : appFieldTypes(builtinConfig(keyword))
      cache.set(keyword, types)
    }
    return types
  }
  const nodes = Array.isArray(scene.nodes)
    ? scene.nodes.map((node: any) => {
        const config = node?.type === 'app' ? node.data?.config : undefined
        if (!config || typeof config !== 'object' || Array.isArray(config)) {
          return node
        }
        const types = typesOf(String(node.data?.keyword ?? ''))
        let nodeChanged = false
        const typed: Record<string, unknown> = {}
        for (const [key, value] of Object.entries(config)) {
          typed[key] = typedFieldValue(value, types[key])
          nodeChanged ||= typed[key] !== value
        }
        if (!nodeChanged) {
          return node
        }
        changed = true
        return { ...node, data: { ...node.data, config: typed } }
      })
    : scene.nodes
  if (!changed) {
    return scene
  }
  const result: Record<string, any> = { ...scene }
  if (Array.isArray(scene.fields)) result.fields = fields
  if (Array.isArray(scene.nodes)) result.nodes = nodes
  return result as T
}
