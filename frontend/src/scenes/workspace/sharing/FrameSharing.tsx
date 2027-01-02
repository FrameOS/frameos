import { useActions, useValues } from 'kea'
import { A } from 'kea-router'
import { ClipboardDocumentIcon, LinkIcon, UserPlusIcon, XMarkIcon } from '@heroicons/react/24/outline'

import { Modal } from '../../../components/Modal'
import { Spinner } from '../../../components/Spinner'
import { frameHost } from '../../../decorators/frame'
import { projectsModel } from '../../../models/projectsModel'
import { urls } from '../../../urls'
import { expiresIn } from '../../../utils/cloudProjects'
import { frameSharingLogic } from './frameSharingLogic'
import type { PendingInvitation, SharingPerson } from './sharingApi'

const secondaryButton =
  'frameos-secondary-button inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-semibold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 disabled:cursor-not-allowed disabled:opacity-50'
const primaryButton =
  'frameos-primary-action inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-semibold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 disabled:cursor-not-allowed disabled:opacity-50'

function PersonLine({ person, note }: { person: SharingPerson; note?: string }): JSX.Element {
  return (
    <div className="min-w-0">
      <div className="frameos-strong truncate text-sm font-semibold">{person.name}</div>
      <div className="frameos-muted truncate text-xs">
        {[person.email && person.email !== person.name ? person.email : null, note].filter(Boolean).join(' · ')}
      </div>
    </div>
  )
}

/** A link somebody has yet to open. It cannot be shown again: only taken back. */
export function PendingLinkRow({
  invitation,
  onRevoke,
}: {
  invitation: PendingInvitation
  onRevoke: () => void
}): JSX.Element {
  return (
    <li className="flex items-center justify-between gap-3 py-2">
      <div className="min-w-0">
        <div className="frameos-strong flex items-center gap-1.5 text-sm font-semibold">
          <LinkIcon className="h-4 w-4 shrink-0" />
          <span className="truncate">
            {invitation.kind === 'member'
              ? 'Member link'
              : invitation.frames.length > 0
                ? `Invite link for ${invitation.frames.map((frame) => frame.name).join(', ')}`
                : 'Invite link'}
          </span>
        </div>
        <div className="frameos-muted text-xs">
          Not used yet · made by {invitation.created_by} · {expiresIn(invitation.expires_at)}
        </div>
      </div>
      <button type="button" className={secondaryButton} onClick={onRevoke}>
        Take back
      </button>
    </li>
  )
}

/** The link just made, to copy and send. */
export function NewLinkBox({
  url,
  expiresAt,
  copied,
  onCopy,
}: {
  url: string
  expiresAt: string
  copied: boolean
  onCopy: () => void
}): JSX.Element {
  return (
    <div className="frameos-inset space-y-2 rounded-lg border p-3">
      <div className="flex items-center gap-2">
        <input
          readOnly
          value={url}
          aria-label="Invite link"
          onFocus={(event) => event.currentTarget.select()}
          // The link is a credential until somebody uses it: kept out of session recordings.
          className="ph-no-capture frameos-input min-w-0 flex-1 rounded-lg border px-3 py-1.5 font-mono text-xs"
        />
        <button type="button" className={primaryButton} onClick={onCopy}>
          <ClipboardDocumentIcon className="h-4 w-4" />
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <div className="frameos-muted text-xs leading-5">
        Send it yourself: FrameOS mails nothing. It works once, for whoever opens it first, and {expiresIn(expiresAt)}.
        It is not shown again after you close this.
      </div>
    </div>
  )
}

/** Share one frame with people outside its organization. */
export function FrameSharingModal(): JSX.Element | null {
  const { sharingFrame, sharing, sharingError, newLink, creatingLink, linkWasCopied } = useValues(frameSharingLogic)
  const { closeSharing, createLink, copyLink, revokeLink, addPerson, removeGuest } = useActions(frameSharingLogic)

  if (!sharingFrame) {
    return null
  }
  const frameName = sharingFrame.name || frameHost(sharingFrame)
  const otherMembers = sharing ? sharing.members.filter((member) => member.role !== 'owner').length : 0

  return (
    <Modal open onClose={closeSharing} title={`Share "${frameName}"`} panelClassName="max-w-[620px]">
      <div className="space-y-5 p-5">
        <p className="frameos-muted text-sm leading-6">
          A guest can use this frame like you do: install, edit and switch scenes and change its settings. They cannot
          delete it, share it on or give a scene your service keys, and they see nothing else of yours.
        </p>

        {sharingError ? (
          <p role="alert" className="rounded-lg border border-red-500/40 bg-red-500/10 p-3 text-sm text-red-700">
            {sharingError}
          </p>
        ) : null}

        {newLink ? (
          <NewLinkBox url={newLink.url} expiresAt={newLink.expires_at} copied={linkWasCopied} onCopy={copyLink} />
        ) : (
          <button type="button" className={primaryButton} disabled={creatingLink || !sharing} onClick={createLink}>
            {creatingLink ? <Spinner className="h-4 w-4" /> : <UserPlusIcon className="h-4 w-4" />}
            Create invite link
          </button>
        )}

        {!sharing ? (
          sharingError ? null : (
            <Spinner />
          )
        ) : (
          <>
            <section>
              <h3 className="frameos-strong mb-1 text-sm font-bold">Who can use this frame</h3>
              <ul className="divide-y divide-slate-500/15">
                <li className="py-2">
                  <div className="frameos-strong text-sm font-semibold">{sharing.owner.name}</div>
                  <div className="frameos-muted text-xs">
                    Owner
                    {otherMembers > 0
                      ? ` · and ${otherMembers === 1 ? 'the other member' : `the ${otherMembers} other members`} of ${sharing.organization.name}`
                      : ''}
                  </div>
                </li>
                {sharing.guests.map((guest) => (
                  <li key={guest.account_id} className="flex items-center justify-between gap-3 py-2">
                    <PersonLine person={guest} note="Guest" />
                    <button
                      type="button"
                      className={secondaryButton}
                      onClick={() => removeGuest(guest.account_id, guest.name)}
                    >
                      <XMarkIcon className="h-4 w-4" />
                      Remove
                    </button>
                  </li>
                ))}
                {sharing.invitations.map((invitation) => (
                  <PendingLinkRow
                    key={invitation.id}
                    invitation={invitation}
                    onRevoke={() => revokeLink(invitation.id)}
                  />
                ))}
              </ul>
              {sharing.guests.length === 0 && sharing.invitations.length === 0 ? (
                <p className="frameos-muted mt-1 text-xs">
                  Not shared with anybody outside {sharing.organization.name}.
                </p>
              ) : null}
            </section>

            {sharing.people.length > 0 ? (
              <section>
                <h3 className="frameos-strong mb-1 text-sm font-bold">People you share other frames with</h3>
                <ul className="divide-y divide-slate-500/15">
                  {sharing.people.map((person) => (
                    <li key={person.account_id} className="flex items-center justify-between gap-3 py-2">
                      <PersonLine person={person} />
                      <button type="button" className={secondaryButton} onClick={() => addPerson(person.account_id)}>
                        Share this frame too
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}

            <p className="frameos-muted text-xs leading-5">
              In the project {sharing.project.name}. To give somebody every frame of {sharing.organization.name}, now
              and later, invite them as a member under{' '}
              <A href={urls.settings('projects')} className="underline" onClick={closeSharing}>
                Projects & sharing
              </A>
              .
            </p>
          </>
        )}
      </div>
    </Modal>
  )
}

/** Move one frame to another project of the organization that owns it. */
export function FrameMoveModal(): JSX.Element | null {
  const { moveFrameTarget, moveFrameProjects } = useValues(projectsModel)
  const { closeMoveFrame, moveFrame } = useActions(projectsModel)

  if (!moveFrameTarget) {
    return null
  }
  const frameName = moveFrameTarget.name || frameHost(moveFrameTarget)

  return (
    <Modal open onClose={closeMoveFrame} title={`Move "${frameName}" to a project`} panelClassName="max-w-[480px]">
      <div className="space-y-4 p-5">
        <p className="frameos-muted text-sm leading-6">
          A project is a folder of frames. Moving a frame changes nothing about who can use it or what it shows.
        </p>
        <ul className="space-y-1">
          {moveFrameProjects.map((project) => {
            const current = project.id === moveFrameTarget.project_id
            return (
              <li key={project.id}>
                <button
                  type="button"
                  disabled={current}
                  onClick={() => moveFrame(moveFrameTarget.id, project.id)}
                  className="frameos-secondary-button flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left text-sm font-semibold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 disabled:cursor-default disabled:opacity-60"
                >
                  <span className="truncate">{project.name}</span>
                  <span className="frameos-muted shrink-0 text-xs font-normal">
                    {current ? 'It is here' : 'Move here'}
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
        <p className="frameos-muted text-xs">
          <A href={urls.settings('projects')} className="underline" onClick={closeMoveFrame}>
            Make or rename projects
          </A>
        </p>
      </div>
    </Modal>
  )
}
