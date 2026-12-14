import type { FrameScene, LogType } from '../types'
import { publicSceneId, sceneIdsRefer } from './systemScenes'
import { SCENE_APP_FIRST_RUNTIME, sceneAppKey, sceneNodes, sceneEdges } from './sceneApp'

export interface RuntimeNodeError {
  event: string
  logId: number
  message: string
  nodeId: string
  runtimeNodeId?: number
  sceneId: string
  timestamp: string
}

interface RuntimeLogPayload {
  event?: string
  error?: unknown
  message?: unknown
  nodeId?: unknown
  sceneId?: unknown
  sourceNodeId?: unknown
  stack?: unknown
}

const RECENT_RUNTIME_ERROR_LOG_LIMIT = 2000

function valueAsId(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed ? trimmed : null
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value)
  }
  return null
}

function valueAsRuntimeNodeId(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    return Number(value)
  }
  return null
}

function runtimeErrorMessage(payload: RuntimeLogPayload): string {
  for (const value of [payload.message, payload.error, payload.stack]) {
    if (typeof value === 'string' && value.trim()) {
      return value
    }
  }
  return String(payload.event ?? 'Runtime error')
}

function isRuntimeNodeErrorEvent(event: unknown): event is string {
  if (typeof event !== 'string') {
    return false
  }
  // An app's line carries its name: `log:<app>:jsApp:error`.
  if (event === 'runEventInterpreted:error' || /(^|:)jsApp:error$/.test(event)) {
    return true
  }
  return event.startsWith('interpreter:') && event.toLowerCase().includes('error')
}

export function parseRuntimeNodeErrorLog(log: LogType): RuntimeLogPayload | null {
  if (log.type !== 'webhook') {
    return null
  }
  try {
    const payload = JSON.parse(log.line) as RuntimeLogPayload
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return null
    }
    if (!isRuntimeNodeErrorEvent(payload.event) || !valueAsId(payload.sceneId)) {
      return null
    }
    if (
      !valueAsId(payload.sourceNodeId) &&
      valueAsRuntimeNodeId(payload.nodeId) === null &&
      !valueAsId(payload.nodeId)
    ) {
      return null
    }
    return payload
  } catch {
    return null
  }
}

interface RuntimeNodeMapBuilder {
  maps: Record<string, Record<number, string>>
  runtimeNodeIdFor: (sourceId: unknown) => number | null
}

function createRuntimeNodeMapBuilder(): RuntimeNodeMapBuilder {
  const runtimeNodeIdBySourceId = new Map<string, number>()
  const runtimeNodeIdFor = (sourceId: unknown): number | null => {
    const key = valueAsId(sourceId)
    if (!key) {
      return null
    }
    const existing = runtimeNodeIdBySourceId.get(key)
    if (existing !== undefined) {
      return existing
    }
    const next = runtimeNodeIdBySourceId.size + 1
    runtimeNodeIdBySourceId.set(key, next)
    return next
  }

  return { maps: {}, runtimeNodeIdFor }
}

function appendRuntimeNodeMaps(builder: RuntimeNodeMapBuilder, scenes: FrameScene[]): void {
  for (const scene of scenes) {
    const nodeMap: Record<number, string> = {}
    builder.maps[scene.id] = nodeMap
    for (const node of sceneNodes(scene)) {
      const runtimeNodeId = builder.runtimeNodeIdFor(node.id)
      if (runtimeNodeId !== null) {
        nodeMap[runtimeNodeId] = node.id
      }
    }
    for (const edge of sceneEdges(scene)) {
      builder.runtimeNodeIdFor(edge.id)
      builder.runtimeNodeIdFor(edge.source)
      builder.runtimeNodeIdFor(edge.target)
    }
  }
}

// Keyed by the scene's own id: a scene the frame was handed (Preview on
// frame) numbers its nodes the same way, and an older runtime's legacy
// `uploaded/<id>` is looked up through publicSceneId.
function buildRuntimeNodeMaps(scenes: FrameScene[]): Record<string, Record<number, string>> {
  const builder = createRuntimeNodeMapBuilder()
  appendRuntimeNodeMaps(builder, scenes)
  return builder.maps
}

/** Whether a frame runs a diagram as the app written of it (docs/graph-to-app.md). One that never said its version is taken for a current one. */
function runsDiagramsAsApps(frameosVersion: string | null | undefined): boolean {
  const numbers = (version: string): number[] => (version.match(/\d+/g) ?? []).slice(0, 3).map(Number)
  const runs = numbers(frameosVersion ?? '')
  const first = numbers(SCENE_APP_FIRST_RUNTIME)
  const differs = first.findIndex((part, index) => runs[index] !== part)
  return runs.length < 3 || differs < 0 || (runs[differs] ?? 0) > (first[differs] ?? 0)
}

/**
 * The node of a diagram an error of its app came from, by the error's stack:
 * the innermost of the functions the converter writes a node (`value_3`,
 * `flow_7`: the node's place in the scene, from 1), else the module of the
 * app it is in. A diagram that is exactly one app runs as that app, with
 * neither: there it is the node that runs it.
 */
function diagramNodeOfStack(scene: FrameScene, stack: unknown): string | null {
  if (typeof stack !== 'string' || !stack.trim()) {
    return null
  }
  const nodes = sceneNodes(scene)
  const place = /\b(?:value|flow|code)_(\d+) \(app\.tsx?:/.exec(stack)
  if (place) {
    return nodes[Number(place[1]) - 1]?.id ?? null
  }
  const keywordOf = (node: { data: unknown }): string => (node.data as { keyword?: string } | undefined)?.keyword ?? ''
  const own = nodes.filter((node) => node.type === 'app' && scene.apps?.[keywordOf(node)])
  const folder = /\bapps\/([^/]+)\//.exec(stack)?.[1]
  if (!folder) {
    return own.length === 1 && !/\bgraph\.ts:/.test(stack) ? own[0].id : null
  }
  // A folder is named after its app's keyword, `_2` on when a second node has a module of its own.
  const plain = (text: string): string => text.replace(/[^A-Za-z0-9]/g, '').toLowerCase()
  const runs = own.filter((node) =>
    [folder, folder.replace(/_\d+$/, '')].some((name) => plain(name) === plain(keywordOf(node)))
  )
  return runs.length === 1 ? runs[0].id : null
}

export function runtimeNodeErrorsByNodeId(
  logs: LogType[],
  scenes: FrameScene[],
  sceneId: string,
  frameosVersion?: string | null
): Record<string, RuntimeNodeError> {
  const scene = scenes.find((candidate) => candidate.id === sceneId)
  if (!scene) {
    return {}
  }

  const nodeIds = new Set(sceneNodes(scene).map((node) => node.id))
  // The numbers in a written app's lines are of the nodes that app stands for: none of them is the diagram's.
  const ranAsApp = runsDiagramsAsApps(frameosVersion) && !sceneAppKey(scene)
  const runtimeNodeMaps = buildRuntimeNodeMaps(scenes)
  const errors: Record<string, RuntimeNodeError> = {}
  const start = Math.max(0, logs.length - RECENT_RUNTIME_ERROR_LOG_LIMIT)

  for (let index = logs.length - 1; index >= start; index--) {
    const log = logs[index]
    if (!log) {
      continue
    }
    const payload = parseRuntimeNodeErrorLog(log)
    const runtimeSceneId = valueAsId(payload?.sceneId)
    if (!payload || !runtimeSceneId || !sceneIdsRefer(runtimeSceneId, sceneId)) {
      continue
    }

    const runtimeNodeId = valueAsRuntimeNodeId(payload.nodeId)
    const explicitNodeId = valueAsId(payload.sourceNodeId)
    const fallbackNodeId =
      runtimeNodeId !== null
        ? (runtimeNodeMaps[publicSceneId(runtimeSceneId)]?.[runtimeNodeId] ?? valueAsId(payload.nodeId))
        : valueAsId(payload.nodeId)
    const nodeId =
      explicitNodeId && nodeIds.has(explicitNodeId)
        ? explicitNodeId
        : ranAsApp
          ? diagramNodeOfStack(scene, payload.stack)
          : fallbackNodeId
    if (!nodeId || !nodeIds.has(nodeId) || errors[nodeId]) {
      continue
    }

    errors[nodeId] = {
      event: String(payload.event),
      logId: log.id,
      message: runtimeErrorMessage(payload),
      nodeId,
      ...(runtimeNodeId !== null ? { runtimeNodeId } : {}),
      sceneId: runtimeSceneId,
      timestamp: log.timestamp,
    }
  }

  return errors
}
