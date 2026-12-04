import { AppConfig, AppNodeData, DispatchNodeData, EventNodeData, FrameScene, SceneNodeData } from '../types'
import { v4 as uuidv4 } from 'uuid'
import { frameEventsForScene } from './frameEvents'
import { sceneAppKey } from './sceneApp'

/** Duplicate scenes, giving each a new unique ID */
export function duplicateScenes(newScenes: FrameScene[]): FrameScene[] {
  const sceneIds: Record<string, string> = {} // oldId -> newId
  function getNewSceneId(id: string): string {
    if (sceneIds[id]) {
      return sceneIds[id]
    } else {
      const newId = uuidv4()
      sceneIds[id] = newId
      return newId
    }
  }
  return remapSceneIds(newScenes, getNewSceneId).map(remapNodeIds)
}

/**
 * Fresh ids for every node and edge of a copied scene. Node ids key the
 * Monaco models (`inmemory://code-node/<id>.tsx`) and the picker's
 * `updateNodeInternals` calls, so a copy that kept them shared one buffer per
 * code node with the original while both were open.
 */
export function remapNodeIds(scene: FrameScene): FrameScene {
  if (sceneAppKey(scene)) {
    // One app (docs/scene-apps.md): no nodes of its own to give ids.
    return { ...scene }
  }
  const nodeIds = new Map<string, string>()
  const nodes = (scene.nodes ?? []).map((node) => {
    const id = uuidv4()
    nodeIds.set(node.id, id)
    return { ...node, id }
  })
  const edges = (scene.edges ?? []).map((edge) => ({
    ...edge,
    id: uuidv4(),
    source: nodeIds.get(edge.source) ?? edge.source,
    target: nodeIds.get(edge.target) ?? edge.target,
  }))
  return { ...scene, nodes, edges }
}

/** Rewrite each scene's id and every scene-to-scene reference through the given id mapper. */
export function remapSceneIds(newScenes: FrameScene[], getNewSceneId: (id: string) => string): FrameScene[] {
  return newScenes.map((scene: FrameScene): FrameScene => {
    const id = getNewSceneId(scene.id)
    const frameScene: FrameScene = {
      ...scene,
      id,
      nodes: scene.nodes?.map((node) => {
        if (node.type === 'code' || node.type === 'state' || node.type === 'app') {
          return node
        } else if (node.type === 'dispatch' || node.type === 'event') {
          // A dispatch node's config is the payload it sends; an event node's
          // is the filter it listens with (`open` where sceneId is …). Both
          // name scenes through the event's scene-typed fields, and a filter
          // left on the old id never matches in the copy.
          const data = node.data as DispatchNodeData | EventNodeData
          const { keyword, config } = data
          const frameEvent = frameEventsForScene(scene).find((event) => event.name === keyword)
          if (!config || !frameEvent?.fields?.find((field) => field.type === 'scene')) {
            return node
          }
          const newConfig = { ...config }
          for (const field of frameEvent.fields) {
            if (field.type === 'scene' && newConfig[field.name]) {
              newConfig[field.name] = getNewSceneId(String(newConfig[field.name]))
            }
          }
          return { ...node, data: { ...data, config: newConfig } }
        } else if (node.type === 'scene') {
          return { ...node, data: { ...node.data, keyword: getNewSceneId((node.data as SceneNodeData).keyword) } }
        } else if (node.type === 'source') {
          try {
            const data = node.data as AppNodeData
            const configJsonSource = data.sources?.['config.json'] ?? '{}'
            const configSource: AppConfig = JSON.parse(configJsonSource)
            if (configSource.fields?.find((field) => 'type' in field && field.type === 'scene')) {
              const newConfig = { ...data.config }
              for (const field of configSource.fields) {
                if ('type' in field && field.type === 'scene' && newConfig[field.name]) {
                  newConfig[field.name] = getNewSceneId(String(newConfig[field.name]))
                }
              }
              const newConfigFields = configSource.fields.map((field) => {
                if ('type' in field && field.type === 'scene') {
                  return { ...field, value: field.value ? getNewSceneId(field.value) : field.value }
                }
                return field
              })
              // The sources live under node.data; a top-level `sources` key
              // was silently ignored by everything that reads a node (and
              // saved as junk), so the rewrite this branch exists for never
              // took effect.
              return {
                ...node,
                data: {
                  ...data,
                  config: newConfig,
                  sources: {
                    ...data.sources,
                    'config.json': JSON.stringify({ ...configSource, fields: newConfigFields }, null, 2),
                  },
                },
              }
            }
          } catch (e) {
            console.error('Error while parsing config.json', e, node)
          }
          return node
        } else {
          // A node type this mapper does not know carries no scene ids we
          // could remap; copy it as-is. Throwing here aborted whole template
          // and store installs inside a listener with no UI feedback.
          console.warn(`remapSceneIds: unknown node type "${node.type}", copied unchanged`)
          return node
        }
      }),
      edges: scene.edges?.map((edge) => ({ ...edge })),
      fields: scene.fields?.map((field) => {
        if (field.type === 'scene') {
          return { ...field, value: field.value ? getNewSceneId(field.value) : field.value }
        }
        return field
      }),
      customEvents: scene.customEvents?.map((event) => ({
        ...event,
        fields: event.fields?.map((field) => {
          if (field.type === 'scene') {
            return { ...field, value: field.value ? getNewSceneId(field.value) : field.value }
          }
          return field
        }),
      })),
    }
    return structuredClone(frameScene)
  })
}
