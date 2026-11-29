import type { FrameId } from '../../types'

// Where the workspace remembers what is expanded (`frameAssetFolderExpansion`
// in workspaceLogic), kept apart from the logic so pure helpers such as the
// scene grouping can use the keys without importing the workspace.

export function frameAssetFolderExpansionKey(frameId: FrameId, path: string): string {
  return `${frameId}:${path}`
}

export function sceneChildExpansionPath(sceneId: string): string {
  return `scene-children:${sceneId}`
}

export function sceneChildExpansionKey(frameId: FrameId, sceneId: string): string {
  return frameAssetFolderExpansionKey(frameId, sceneChildExpansionPath(sceneId))
}
