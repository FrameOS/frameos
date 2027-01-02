// The cloud's sharing routes (cloud/docs/cloud-frames.md "Projects and
// sharing"), as the Share dialog and the Projects page call them.

import { apiFetch } from '../../../utils/apiFetch'
import type { FrameId } from '../../../types'
import { sharingErrorMessage } from '../../../utils/cloudProjects'

export interface SharingPerson {
  account_id: string
  email: string | null
  name: string
}

export interface FrameGuest extends SharingPerson {
  shared_at: string
}

export interface OrganizationMember extends SharingPerson {
  joined_at: string
  role: 'owner' | 'member'
}

export interface OrganizationGuest extends SharingPerson {
  frames: { id: string; name: string }[]
}

/** A link nobody used yet. The link itself is shown once, when it is made. */
export interface PendingInvitation {
  id: string
  kind: 'member' | 'guest'
  created_at: string
  created_by: string
  expires_at: string
  frames: { id: string; name: string }[]
}

/** What `POST /api/invitations` answers: the only time the link is readable. */
export interface NewInvitation {
  id: string
  kind: 'member' | 'guest'
  url: string
  expires_at: string
}

/** GET /api/frames/{id}/sharing for the frame's owner or a member. */
export interface FrameSharing {
  access: 'owner' | 'member'
  guests: FrameGuest[]
  invitations: PendingInvitation[]
  members: OrganizationMember[]
  organization: { id: string; name: string }
  owner: { name: string }
  /** Guests of the organization's other frames: added here without a link. */
  people: SharingPerson[]
  project: { id: string; name: string }
}

/** GET /api/organizations/{id}. */
export interface OrganizationDetails {
  guests: OrganizationGuest[]
  invitations: PendingInvitation[]
  members: OrganizationMember[]
  organization: { id: string; name: string; personal: boolean }
}

export class SharingError extends Error {
  constructor(
    public readonly code: string | undefined,
    fallback: string
  ) {
    super(sharingErrorMessage(code, fallback))
  }
}

async function call<T>(path: string, method: string, fallback: string, body?: unknown): Promise<T> {
  const response = await apiFetch(path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const payload = (await response.json().catch(() => ({}))) as T & { error?: string }
  if (!response.ok) {
    throw new SharingError(payload.error, fallback)
  }
  return payload
}

export function loadFrameSharing(frameId: FrameId): Promise<FrameSharing> {
  return call<FrameSharing>(`/api/frames/${frameId}/sharing`, 'GET', 'Could not load who this frame is shared with.')
}

export function loadOrganization(organizationId: string): Promise<OrganizationDetails> {
  return call<OrganizationDetails>(`/api/organizations/${organizationId}`, 'GET', 'Could not load the organization.')
}

/** A link that puts whoever opens it on these frames, as a guest. */
export async function createGuestInvitation(frameIds: FrameId[]): Promise<NewInvitation> {
  const answer = await call<{ invitation: NewInvitation }>(
    '/api/invitations',
    'POST',
    'Could not make the invite link.',
    { kind: 'guest', frame_ids: frameIds }
  )
  return answer.invitation
}

/** A link that makes whoever opens it a member of the organization. */
export async function createMemberInvitation(organizationId: string): Promise<NewInvitation> {
  const answer = await call<{ invitation: NewInvitation }>(
    '/api/invitations',
    'POST',
    'Could not make the invite link.',
    { kind: 'member', organization_id: organizationId }
  )
  return answer.invitation
}

export async function revokeInvitation(invitationId: string): Promise<void> {
  await call(`/api/invitations/${invitationId}`, 'DELETE', 'Could not take the link back.')
}

/** Put somebody the organization already shares another frame with on this one. */
export async function addKnownGuest(frameId: FrameId, accountId: string): Promise<void> {
  await call(`/api/frames/${frameId}/sharing`, 'POST', 'Could not share the frame.', { account_id: accountId })
}

/** Take a guest off a frame; `me` is a guest leaving it. */
export async function removeFrameGuest(frameId: FrameId, accountId: string): Promise<void> {
  await call(`/api/frames/${frameId}/sharing/${accountId}`, 'DELETE', 'Could not stop sharing the frame.')
}

/** Take a member out of an organization; `me` is a member leaving it. */
export async function removeOrganizationMember(organizationId: string, accountId: string): Promise<void> {
  await call(`/api/organizations/${organizationId}/members/${accountId}`, 'DELETE', 'Could not remove the member.')
}
