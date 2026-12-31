import { useActions, useValues } from 'kea'
import type { FormEvent } from 'react'
import {
  ArchiveBoxIcon,
  ArrowDownTrayIcon,
  ArrowPathIcon,
  ArrowRightStartOnRectangleIcon,
  ArrowUturnLeftIcon,
  CloudArrowDownIcon,
  CommandLineIcon,
  FolderIcon,
  LightBulbIcon,
  MoonIcon,
  NoSymbolIcon,
  PencilSquareIcon,
  PowerIcon,
  RectangleGroupIcon,
  RocketLaunchIcon,
  StopCircleIcon,
  TrashIcon,
  UserPlusIcon,
} from '@heroicons/react/24/outline'
import { HourglassIcon } from '../../components/HourglassIcon'
import { PlayIcon } from '@heroicons/react/24/solid'
import { DropdownMenu, type DropdownMenuProps } from '../../components/DropdownMenu'
import { Modal } from '../../components/Modal'
import { TextInput } from '../../components/TextInput'
import { frameFirmwareUpdateProgress, frameHost, frameUpgradeIsQueued } from '../../decorators/frame'
import { framesModel } from '../../models/framesModel'
import { projectsModel } from '../../models/projectsModel'
import type { FrameType } from '../../types'
import { frameSharingLogic } from './sharing/frameSharingLogic'
import { workspaceLogic } from './workspaceLogic'
import {
  frameMenuActionDisabledReason,
  frameMenuActionIsAllowed,
  workspaceMode,
  type FrameMenuAction,
} from './workspaceSurfaces'
import { frameDeleteCopy } from './frameDeleteCopy'

interface FrameActionsMenuProps {
  frame: FrameType
  archived?: boolean
  className?: string
  buttonColor?: DropdownMenuProps['buttonColor']
}

export function FrameActionsMenu({
  frame,
  archived = frame.archived,
  className,
  buttonColor = 'none',
}: FrameActionsMenuProps): JSX.Element {
  const {
    cancelDeploy,
    deleteFrame,
    deployRemote,
    rebootFrame,
    renderFrame,
    renderStatusScreen,
    restartRemote,
    restartFrame,
    setDisplayPower,
    setFrameArchived,
    stopFrame,
    updateFrameFirmware,
  } = useActions(framesModel)
  const { openFrameChangeDrawer, openRenameFrameDialog } = useActions(workspaceLogic)
  const { openSharing, leaveFrame } = useActions(frameSharingLogic)
  const { openMoveFrame } = useActions(projectsModel)
  const { projects } = useValues(projectsModel)
  const frameName = frame.name || frameHost(frame)
  const agentConfigured = Boolean(frame.agent?.agentEnabled && frame.agent.agentSharedSecret)
  // Which verbs exist is a property of the control plane, not of this menu —
  // see workspaceSurfaces.ts. Reboot and restart DO exist on the cloud (they
  // are two of its four command verbs); deploys, SSH power actions and
  // backend bookkeeping do not. The frame's device profile never hides an
  // entry — an esp32 cloud frame shows Rename disabled with the reason (it
  // rides the set_settings verb, which that firmware answers
  // `unsupported_verb` for) instead of quietly dropping it. Virtual frames
  // are the exception: device-shaped actions (reboot, stop, SD cards …) are
  // hidden because there is no device — see workspaceSurfaces.ts.
  const mode = workspaceMode()
  const allows = (action: FrameMenuAction): boolean => frameMenuActionIsAllowed(mode, action, frame)
  const firmwareProgress = frameFirmwareUpdateProgress(frame)
  // "Delete" is a different act per control plane (frameDeleteCopy.ts): the
  // backend drops the frame and its scenes, the cloud unlinks a device that
  // keeps running. The words come from the same allow-list module as the
  // verbs, so the copy cannot describe an Archive the mode does not have.
  const deleteCopy = frameDeleteCopy(mode)
  const disabledReason = (action: FrameMenuAction): string | null => frameMenuActionDisabledReason(mode, action, frame)
  const renameDisabledReason = disabledReason('rename')
  // Every Linux frame draws `system/index` on request; the ESP32 firmware
  // draws its own boot screen in C and has no such scene.
  const frameHasStatusScreen = (frame.mode ?? 'rpios') !== 'embedded'

  return (
    <DropdownMenu
      buttonColor={buttonColor}
      horizontal
      className={className}
      items={[
        ...(allows('rename')
          ? [
              {
                label: 'Rename',
                title: renameDisabledReason ?? 'Rename frame',
                disabled: Boolean(renameDisabledReason),
                onClick: () => openRenameFrameDialog(frame.id, frameName),
                icon: <PencilSquareIcon className="h-5 w-5" />,
              },
            ]
          : []),
        ...(allows('share')
          ? [
              {
                label: 'Share',
                title: 'Share this frame with somebody: they can change its scenes and settings',
                onClick: () => openSharing(frame.id),
                icon: <UserPlusIcon className="h-5 w-5" />,
              },
            ]
          : []),
        // Nowhere to move with one project.
        ...(allows('moveToProject') && projects.length > 1
          ? [
              {
                label: 'Move to project',
                title: 'File this frame under another project',
                onClick: () => openMoveFrame(frame.id),
                icon: <FolderIcon className="h-5 w-5" />,
              },
            ]
          : []),
        ...(allows('render')
          ? [
              {
                label: 'Re-render',
                title: 'Re-render the current scene',
                onClick: () => renderFrame(frame.id),
                icon: <PlayIcon className="h-5 w-5" />,
              },
            ]
          : []),
        // The built-in status screen is no longer a tile in the scene list, so
        // this menu is the way to it. framesModel sends the activation itself
        // (see renderStatusScreen) — going through controlLogic would mount a
        // per-frame logic for every card on the home page.
        ...(frameHasStatusScreen
          ? [
              {
                label: 'Render status screen',
                title: "Show the frame's built-in name, address and scene list on the display",
                onClick: () => renderStatusScreen(frame.id),
                icon: <RectangleGroupIcon className="h-5 w-5" />,
              },
            ]
          : []),
        // Only for displays whose driver actually powers the panel — the gate
        // is in workspaceSurfaces (displayPowerDevices), so an e-paper frame
        // never sees an entry that would do nothing. Two entries rather than
        // one toggle: nothing reports the panel's power state back, so a
        // toggle would have to guess which way it is pointing.
        ...(allows('displayOff')
          ? [
              {
                label: 'Turn display off',
                title: 'Power the panel down; FrameOS keeps running and the scene keeps rendering',
                onClick: () => setDisplayPower(frame.id, false),
                icon: <MoonIcon className="h-5 w-5" />,
              },
            ]
          : []),
        ...(allows('displayOn')
          ? [
              {
                label: 'Turn display on',
                title: 'Power the panel back up',
                onClick: () => setDisplayPower(frame.id, true),
                icon: <LightBulbIcon className="h-5 w-5" />,
              },
            ]
          : []),
        ...(allows('cancelDeploy') && frame.status === 'deploying'
          ? [
              {
                label: 'Cancel deploy',
                title: 'Abort the running deploy and clear the deploy lock',
                confirm: `Cancel the deploy in progress for "${frameName}"?`,
                onClick: () => cancelDeploy(frame.id),
                icon: <NoSymbolIcon className="h-5 w-5" />,
              },
            ]
          : []),
        ...(allows('deploy')
          ? [
              {
                label: 'Deploy',
                title: 'Open deploy options',
                onClick: () => openFrameChangeDrawer(frame.id, 'deploy'),
                icon: <RocketLaunchIcon className="h-5 w-5" />,
              },
            ]
          : []),
        ...(allows('buildSdCard')
          ? [
              {
                label: 'Build SD card',
                title: 'Build or download a flashable SD card image',
                onClick: () => openFrameChangeDrawer(frame.id, 'deploy', 'sdCard'),
                icon: <ArrowDownTrayIcon className="h-5 w-5" />,
              },
            ]
          : []),
        ...(allows('stop')
          ? [
              {
                label: 'Stop FrameOS',
                title: 'Stop FrameOS service',
                confirm: `Stop FrameOS on "${frameName}"? The display keeps its last image until the service is started again.`,
                onClick: () => stopFrame(frame.id),
                icon: <StopCircleIcon className="h-5 w-5" />,
              },
            ]
          : []),
        ...(allows('restart')
          ? [
              {
                label: 'Restart FrameOS',
                title: 'Restart the FrameOS runtime',
                confirm: `Restart the FrameOS runtime on "${frameName}"?`,
                onClick: () => restartFrame(frame.id),
                icon: <ArrowPathIcon className="h-5 w-5" />,
              },
            ]
          : []),
        ...(allows('reboot')
          ? [
              {
                label: 'Reboot device',
                title: 'Reboot device',
                confirm: `Reboot the device "${frameName}"?`,
                onClick: () => rebootFrame(frame.id),
                icon: <PowerIcon className="h-5 w-5" />,
              },
            ]
          : []),
        // Every cloud frame takes the notify_update_available nudge now: the
        // esp32 fetches its signed OTA image, the Pi runs its own signed
        // release upgrade (frameos/upgrade.nim) — either way the device
        // fetches and verifies everything itself. The capability check still
        // rides menuActionCapabilities (updateNotify) for the day a profile
        // lags behind the verb again.
        ...(allows('updateFirmware')
          ? [
              firmwareProgress?.kind === 'running'
                ? {
                    // The device is already downloading or rebooting into
                    // the update (hub-folded ota / cloud:upgrade lines): say
                    // how far it is instead of offering the nudge again.
                    label: firmwareProgress.label.charAt(0).toUpperCase() + firmwareProgress.label.slice(1),
                    title: firmwareProgress.title,
                    disabled: true,
                    icon: <ArrowPathIcon className="h-5 w-5 animate-spin" />,
                  }
                : frameUpgradeIsQueued(frame)
                  ? {
                      // Already in the queue: a second click would only enqueue
                      // the same nudge behind the first.
                      label: 'Update queued',
                      title: 'The update request is queued and applies when the frame next wakes',
                      disabled: true,
                      icon: <HourglassIcon className="h-5 w-5" />,
                    }
                  : {
                      label: 'Update firmware',
                      title:
                        disabledReason('updateFirmware') ??
                        'Ask the frame to check for new firmware and install it in the background',
                      disabled: Boolean(disabledReason('updateFirmware')),
                      onClick: () => updateFrameFirmware(frame.id),
                      icon: <CloudArrowDownIcon className="h-5 w-5" />,
                    },
            ]
          : []),
        ...(allows('restartRemote') && agentConfigured
          ? [
              {
                label: 'Restart Remote',
                title: 'Restart FrameOS Remote',
                onClick: () => restartRemote(frame.id),
                icon: <CommandLineIcon className="h-5 w-5" />,
              },
            ]
          : []),
        ...(allows('deployRemote') && agentConfigured
          ? [
              {
                label: 'Deploy Remote',
                title: 'Deploy FrameOS Remote',
                onClick: () => deployRemote(frame.id),
                icon: <CommandLineIcon className="h-5 w-5" />,
              },
            ]
          : []),
        ...(allows('archive')
          ? [
              {
                label: archived ? 'Restore frame' : 'Archive frame',
                title: archived
                  ? 'Move this frame back out of the archive'
                  : 'Hide this frame from the frames list without deleting anything — restore it any time',
                onClick: () => setFrameArchived(frame.id, !archived),
                icon: archived ? <ArrowUturnLeftIcon className="h-5 w-5" /> : <ArchiveBoxIcon className="h-5 w-5" />,
              },
            ]
          : []),
        // A guest's delete: the frame stays its owner's and goes from this list.
        ...(allows('leave')
          ? [
              {
                label: 'Leave frame',
                title: frame.shared_by?.name
                  ? `Stop using this frame, which ${frame.shared_by.name} shares with you`
                  : 'Stop using this frame, which is shared with you',
                onClick: () => leaveFrame(frame.id, frameName),
                icon: <ArrowRightStartOnRectangleIcon className="h-5 w-5" />,
              },
            ]
          : []),
        ...(allows('delete')
          ? [
              {
                label: 'Delete frame',
                title: deleteCopy.title,
                confirm: deleteCopy.confirm(frameName),
                onClick: () => deleteFrame(frame.id),
                icon: <TrashIcon className="h-5 w-5" />,
              },
            ]
          : []),
      ]}
    />
  )
}

export function FrameRenameModal(): JSX.Element | null {
  const { renameFrameDialog } = useValues(workspaceLogic)
  const { frames } = useValues(framesModel)
  const { closeRenameFrameDialog, setRenameFrameName } = useActions(workspaceLogic)
  const { renameFrame } = useActions(framesModel)

  if (!renameFrameDialog) {
    return null
  }

  const frame = frames[renameFrameDialog.frameId]
  if (!frame) {
    return null
  }

  const frameName = frame.name || frameHost(frame)
  const nextName = renameFrameDialog.name.trim()
  const canSave = nextName.length > 0 && nextName !== frameName

  const submitRename = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    if (!canSave) {
      return
    }
    renameFrame(frame.id, nextName)
    closeRenameFrameDialog()
  }

  return (
    <Modal open onClose={closeRenameFrameDialog} title="Rename frame">
      <form onSubmit={submitRename} className="space-y-4 p-5">
        <label className="block">
          <span className="frameos-muted mb-2 block text-sm font-semibold">Frame name</span>
          <TextInput autoFocus value={renameFrameDialog.name} onChange={setRenameFrameName} />
        </label>
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={closeRenameFrameDialog}
            className="frameos-secondary-button rounded-lg px-4 py-2 text-sm font-semibold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={!canSave}
            className="frameos-primary-action rounded-lg px-4 py-2 text-sm font-semibold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 disabled:cursor-not-allowed disabled:opacity-40"
          >
            Rename
          </button>
        </div>
      </form>
    </Modal>
  )
}
