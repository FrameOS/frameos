// The project a frame added now goes in on FrameOS Cloud: the one the frames
// home is looking at (models/projectsModel.ts keeps this in step), else the
// server's choice, the account's own first project.
//
// A module of its own with no imports on purpose: the cloud's Add frame
// components spread it into their requests, and the cloud's strict type
// program compiles what they import.

let projectId: string | null = null

export function setNewFrameProjectId(id: string | null): void {
  projectId = id
}

/** `{ project_id }` for a claim token or a virtual frame, or nothing. */
export function newFrameProjectFields(): { project_id?: string } {
  return projectId ? { project_id: projectId } : {}
}
