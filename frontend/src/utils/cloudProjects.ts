// FrameOS Cloud's organizations, projects and sharing, as the SPA reads them
// (cloud/docs/cloud-frames.md "Projects and sharing"): the shapes of
// GET /api/projects, which frames a project filter shows, and the words for
// what the routes refuse. Pure on purpose (types only): the cloud's own tests
// replay these rules, and its strict type program compiles what they import.

import type { FrameType } from '../types'

export interface CloudOrganization {
  id: string
  name: string
  owner: { name: string }
  /** The one every account gets for itself. */
  personal: boolean
  role: 'owner' | 'member'
}

export interface CloudProject {
  id: string
  name: string
  frame_count: number
  organization: { id: string; name: string }
}

export interface CloudWorkspace {
  organizations: CloudOrganization[]
  projects: CloudProject[]
  shared_frame_count: number
}

/** What the frames home shows: every frame, one project's (its id), or the
 * frames other people shared with this account. */
export type ProjectFilter = string
export const allFramesFilter = 'all'
export const sharedFramesFilter = 'shared'

export interface ProjectFilterOption {
  key: ProjectFilter
  label: string
  count: number
}

/** What a refusal of the projects routes means, in words. */
export function projectErrorMessage(code: string | undefined, fallback: string): string {
  switch (code) {
    case 'invalid_name':
      return 'Give it a name of up to 80 characters.'
    case 'too_many_projects':
      return 'This organization has as many projects as it can hold.'
    case 'project_not_empty':
      return 'Move the frames out of this project first.'
    case 'last_project':
      return 'An organization keeps at least one project: this is its last.'
    case 'other_organization':
      return 'A frame can only move between projects of the organization that owns it.'
    case 'guest_not_allowed':
      return 'This frame is shared with you. Only its owner or a member of their organization can move it.'
    case 'rate_limited':
      return 'Too many changes. Wait a minute and try again.'
    default:
      return fallback
  }
}

/** Whether a frame is one somebody else shared with this account: the list
 * says so (`access`), and a frame only a broadcast has told of so far is one
 * when its project is none of this account's. */
export function frameIsSharedWithMe(
  frame: Pick<FrameType, 'access' | 'project_id'>,
  ownProjectIds: ReadonlySet<string> | null
): boolean {
  if (frame.access) {
    return frame.access === 'guest'
  }
  return ownProjectIds !== null && typeof frame.project_id === 'string' && !ownProjectIds.has(frame.project_id)
}

/** The frames home's choices: every frame, each project, and the frames
 * others shared with this account when there are any. Counted off `frames`. */
export function projectFilterOptions(
  workspace: CloudWorkspace,
  frames: readonly Pick<FrameType, 'access' | 'project_id'>[],
  ownProjectIds: ReadonlySet<string> | null
): ProjectFilterOption[] {
  // More than one organization: a project's name alone does not say whose it is.
  const severalOrganizations = workspace.organizations.length > 1
  const shared = frames.filter((frame) => frameIsSharedWithMe(frame, ownProjectIds))
  const options: ProjectFilterOption[] = [{ key: allFramesFilter, label: 'All frames', count: frames.length }]
  for (const project of workspace.projects) {
    options.push({
      key: project.id,
      label: severalOrganizations ? `${project.organization.name} · ${project.name}` : project.name,
      count: frames.filter((frame) => frame.project_id === project.id && !shared.includes(frame)).length,
    })
  }
  if (shared.length > 0) {
    options.push({ key: sharedFramesFilter, label: 'Shared with me', count: shared.length })
  }
  return options
}

/** Whether the frames home shows this frame under the filter picked. */
export function frameMatchesProjectFilter(
  filter: ProjectFilter,
  frame: Pick<FrameType, 'access' | 'project_id'>,
  ownProjectIds: ReadonlySet<string> | null
): boolean {
  if (filter === allFramesFilter) {
    return true
  }
  const shared = frameIsSharedWithMe(frame, ownProjectIds)
  return filter === sharedFramesFilter ? shared : !shared && frame.project_id === filter
}

/** What a refusal of the sharing routes means, in words. */
export function sharingErrorMessage(code: string | undefined, fallback: string): string {
  switch (code) {
    case 'guest_not_allowed':
      return 'This frame is shared with you. Only its owner or a member of their organization can share it.'
    case 'sharing_limit':
      return 'This cannot be shared with more people. Remove somebody or a link nobody used first.'
    case 'already_member':
      return 'They can use this frame already.'
    case 'unknown_person':
      return 'Send them an invite link: only somebody you already share a frame with can be added like this.'
    case 'is_owner':
      return "An organization's owner cannot be removed: the frames are theirs."
    case 'invalid_frame':
    case 'invalid_frames':
      return 'This frame cannot be shared from here.'
    case 'rate_limited':
      return 'Too many changes. Wait a minute and try again.'
    default:
      return fallback
  }
}

/** "runs out in 6 days": how long an invite link still works. */
export function expiresIn(expiresAt: string, now: number = Date.now()): string {
  const days = Math.ceil((new Date(expiresAt).getTime() - now) / 86_400_000)
  return days <= 0 ? 'runs out today' : days === 1 ? 'runs out tomorrow' : `runs out in ${days} days`
}
