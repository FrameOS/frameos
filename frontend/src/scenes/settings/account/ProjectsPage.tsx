import { useActions, useValues } from 'kea'
import { A } from 'kea-router'
import type { FormEvent } from 'react'
import { UserPlusIcon, XMarkIcon } from '@heroicons/react/24/outline'

import { Box } from '../../../components/Box'
import { Button } from '../../../components/Button'
import { Spinner } from '../../../components/Spinner'
import { Tag } from '../../../components/Tag'
import { TextInput } from '../../../components/TextInput'
import { projectsModel } from '../../../models/projectsModel'
import { sharedFramesFilter, type CloudOrganization, type CloudProject } from '../../../utils/cloudProjects'
import { urls } from '../../../urls'
import { NewLinkBox, PendingLinkRow } from '../../workspace/sharing/FrameSharing'
import type { OrganizationDetails } from '../../workspace/sharing/sharingApi'
import { AccountNotice, AccountPageHeader, AccountSection, AccountTable } from './AccountPageHeader'
import { formatDate } from './format'
import { projectsPageLogic, type RenameDraft } from './projectsPageLogic'

function RenameForm({ draft }: { draft: RenameDraft }): JSX.Element {
  const { setRenameName, cancelRename, submitRename } = useActions(projectsPageLogic)
  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    submitRename()
  }
  return (
    <form onSubmit={submit} className="flex flex-wrap items-center gap-2">
      <TextInput autoFocus value={draft.name} onChange={setRenameName} className="max-w-xs" />
      <Button size="small" color="primary" type="submit" disabled={!draft.name.trim()}>
        Save
      </Button>
      <Button size="small" color="secondary" type="button" onClick={cancelRename}>
        Cancel
      </Button>
    </form>
  )
}

function NewProjectForm({ organizationId }: { organizationId: string | null }): JSX.Element {
  const { newProjectNames } = useValues(projectsPageLogic)
  const { setNewProjectName, submitNewProject } = useActions(projectsPageLogic)
  const key = organizationId ?? ''
  const name = newProjectNames[key] ?? ''
  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    submitNewProject(organizationId, name)
  }
  return (
    <form onSubmit={submit} className="mt-3 flex flex-wrap items-center gap-2">
      <TextInput
        value={name}
        onChange={(value) => setNewProjectName(key, value)}
        placeholder="New project, e.g. Shared frames"
        className="max-w-xs"
      />
      <Button size="small" color="primary" type="submit" disabled={!name.trim()}>
        Add project
      </Button>
    </form>
  )
}

function ProjectsTable({
  organization,
  projects,
}: {
  organization: CloudOrganization
  projects: CloudProject[]
}): JSX.Element {
  const { rename } = useValues(projectsPageLogic)
  const { startRename } = useActions(projectsPageLogic)
  const { deleteProject } = useActions(projectsModel)
  return (
    <Box className="p-4">
      <AccountTable head={['Project', 'Frames', '']}>
        {projects.map((project) => (
          <tr key={project.id}>
            <td className="py-2 pr-3 align-middle">
              {rename?.kind === 'project' && rename.id === project.id ? (
                <RenameForm draft={rename} />
              ) : (
                <span className="frameos-strong font-medium">{project.name}</span>
              )}
            </td>
            <td className="py-2 pr-3 align-middle">{project.frame_count}</td>
            <td className="py-2 align-middle">
              <div className="flex items-center justify-end gap-1">
                <Button
                  size="small"
                  color="secondary"
                  onClick={() => startRename({ kind: 'project', id: project.id, name: project.name })}
                >
                  Rename
                </Button>
                <Button
                  size="small"
                  color="secondary"
                  disabled={project.frame_count > 0 || projects.length < 2}
                  title={
                    project.frame_count > 0
                      ? 'Move its frames to another project first'
                      : projects.length < 2
                        ? 'An organization keeps at least one project'
                        : 'Delete this empty project'
                  }
                  onClick={() => deleteProject(project.id)}
                >
                  Delete
                </Button>
              </div>
            </td>
          </tr>
        ))}
      </AccountTable>
      <NewProjectForm organizationId={organization.id} />
    </Box>
  )
}

function PeopleSection({
  organization,
  details,
}: {
  organization: CloudOrganization
  details: OrganizationDetails
}): JSX.Element {
  const { memberLinks, copiedLinks } = useValues(projectsPageLogic)
  const { createMemberLink, copyMemberLink, revokeLink, removeMember, removeGuestFromFrame } =
    useActions(projectsPageLogic)
  const link = memberLinks[organization.id]
  return (
    <>
      <AccountSection
        title="Members"
        description="A member can use every frame of this organization, in every project, the ones added later too, and can invite and remove people. The frames, their plan and their service keys stay the owner's. To share single frames with somebody, use Share in a frame's menu."
      >
        <Box className="space-y-3 p-4">
          <AccountTable head={['Name', 'Email', 'Role', 'Since', '']}>
            {details.members.map((member) => (
              <tr key={member.account_id}>
                <td className="py-2 pr-3 align-middle">
                  <span className="frameos-strong font-medium">{member.name}</span>
                </td>
                <td className="py-2 pr-3 align-middle">{member.email ?? '–'}</td>
                <td className="py-2 pr-3 align-middle">
                  <Tag color={member.role === 'owner' ? 'teal' : 'gray'}>
                    {member.role === 'owner' ? 'Owner' : 'Member'}
                  </Tag>
                </td>
                <td className="py-2 pr-3 align-middle">{formatDate(member.joined_at)}</td>
                <td className="py-2 align-middle">
                  {member.role === 'owner' ? null : (
                    <div className="flex justify-end">
                      <Button
                        size="small"
                        color="secondary"
                        onClick={() => removeMember(organization.id, member.account_id, member.name)}
                      >
                        Remove
                      </Button>
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </AccountTable>
          {link ? (
            <NewLinkBox
              url={link.url}
              expiresAt={link.expires_at}
              copied={copiedLinks[organization.id] ?? false}
              onCopy={() => copyMemberLink(organization.id)}
            />
          ) : (
            <Button
              size="small"
              color="primary"
              className="inline-flex items-center gap-1.5"
              onClick={() => createMemberLink(organization.id)}
            >
              <UserPlusIcon className="h-4 w-4" />
              Create member link
            </Button>
          )}
        </Box>
      </AccountSection>

      {details.guests.length > 0 ? (
        <AccountSection
          title="Guests"
          description="People you shared single frames with. A guest sees those frames and nothing else of the organization."
        >
          <Box className="p-4">
            <AccountTable head={['Name', 'Email', 'Frames']}>
              {details.guests.map((guest) => (
                <tr key={guest.account_id}>
                  <td className="py-2 pr-3 align-top">
                    <span className="frameos-strong font-medium">{guest.name}</span>
                  </td>
                  <td className="py-2 pr-3 align-top">{guest.email ?? '–'}</td>
                  <td className="py-2 align-top">
                    <div className="flex flex-wrap gap-1">
                      {guest.frames.map((frame) => (
                        <span
                          key={frame.id}
                          className="frameos-inset inline-flex items-center gap-1 rounded-full border py-0.5 pl-2.5 pr-1 text-xs font-medium"
                        >
                          {frame.name}
                          <button
                            type="button"
                            title={`Stop sharing "${frame.name}" with ${guest.name}`}
                            aria-label={`Stop sharing ${frame.name} with ${guest.name}`}
                            onClick={() => removeGuestFromFrame(frame.id, guest.account_id, guest.name, frame.name)}
                            className="frameos-icon-button rounded-full p-0.5 transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
                          >
                            <XMarkIcon className="h-3.5 w-3.5" />
                          </button>
                        </span>
                      ))}
                    </div>
                  </td>
                </tr>
              ))}
            </AccountTable>
          </Box>
        </AccountSection>
      ) : null}

      {details.invitations.length > 0 ? (
        <AccountSection
          title="Links not used yet"
          description="Whoever opens one first gets what it gives. Take back a link you no longer want out there."
        >
          <Box className="px-4 py-2">
            <ul className="divide-y divide-slate-500/15">
              {details.invitations.map((invitation) => (
                <PendingLinkRow
                  key={invitation.id}
                  invitation={invitation}
                  onRevoke={() => revokeLink(invitation.id)}
                />
              ))}
            </ul>
          </Box>
        </AccountSection>
      ) : null}
    </>
  )
}

function OrganizationBlock({ organization }: { organization: CloudOrganization }): JSX.Element {
  const { projects, details, rename } = useValues(projectsPageLogic)
  const { startRename, leaveOrganization } = useActions(projectsPageLogic)
  const own = projects.filter((project: CloudProject) => project.organization.id === organization.id)
  const loaded = details[organization.id]
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          {rename?.kind === 'organization' && rename.id === organization.id ? (
            <RenameForm draft={rename} />
          ) : (
            <h2 className="frameos-heading flex flex-wrap items-center gap-2 text-2xl font-bold">
              <span className="truncate">{organization.name}</span>
              <Tag color={organization.role === 'owner' ? 'teal' : 'gray'}>
                {organization.role === 'owner' ? 'Yours' : `Member · ${organization.owner.name}'s`}
              </Tag>
            </h2>
          )}
        </div>
        <div className="flex items-center gap-2">
          <Button
            size="small"
            color="secondary"
            onClick={() => startRename({ kind: 'organization', id: organization.id, name: organization.name })}
          >
            Rename
          </Button>
          {organization.role === 'member' ? (
            <Button size="small" color="secondary" onClick={() => leaveOrganization(organization)}>
              Leave
            </Button>
          ) : null}
        </div>
      </div>

      <AccountSection
        title="Projects"
        description="Folders for this organization's frames. Move a frame from its menu on the frames page; what a frame shows and who can use it do not change with its project."
      >
        <ProjectsTable organization={organization} projects={own} />
      </AccountSection>

      {loaded ? <PeopleSection organization={organization} details={loaded} /> : <Spinner />}
    </div>
  )
}

// Projects & sharing: the organizations this account is in, their projects
// and people, and the frames others share with it.
export function ProjectsPage(): JSX.Element {
  const { organizations, workspace, workspaceLoaded, pageError } = useValues(projectsPageLogic)
  const { setProjectFilter } = useActions(projectsModel)

  return (
    <div>
      <AccountPageHeader page="projects" />
      <div className="space-y-10">
        {pageError ? <AccountNotice tone="error">{pageError}</AccountNotice> : null}
        {!workspaceLoaded ? (
          <Spinner />
        ) : organizations.length === 0 ? (
          <AccountSection
            title="Projects"
            description="You have no frames of your own yet. Your organization is made with your first frame, or with a project you add here."
          >
            <Box className="p-4">
              <NewProjectForm organizationId={null} />
            </Box>
          </AccountSection>
        ) : (
          organizations.map((organization: CloudOrganization) => (
            <OrganizationBlock key={organization.id} organization={organization} />
          ))
        )}
        {workspace.shared_frame_count > 0 ? (
          <AccountSection
            title="Shared with me"
            description="Frames other people shared with you alone. You can change their scenes and settings; leave one from its menu on the frames page."
          >
            <Box className="p-4 text-sm">
              <A href={urls.frames()} className="underline" onClick={() => setProjectFilter(sharedFramesFilter)}>
                {workspace.shared_frame_count === 1
                  ? '1 frame is shared with you'
                  : `${workspace.shared_frame_count} frames are shared with you`}
              </A>
            </Box>
          </AccountSection>
        ) : null}
      </div>
    </div>
  )
}
