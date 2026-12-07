// The SPA's typed save (docs/scene-guide.md "Fields and state"): sceneValues.ts's
// rule with the built-in apps' field types from the generated table. Apart
// from the rule so the cloud's server code, which imports the rule, does not
// take the table (and the built-ins' sources) with it.
import { embeddedBuiltinAppConfigs } from '../generated/builtinApps'
import { typedSceneValues } from './sceneValues'

const builtinAppConfig = (keyword: string): unknown => (embeddedBuiltinAppConfigs as Record<string, unknown>)[keyword]

export function typedSceneForSave<T extends Record<string, any>>(scene: T): T {
  return typedSceneValues(scene, builtinAppConfig)
}
