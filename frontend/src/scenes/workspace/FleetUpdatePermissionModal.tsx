import { useActions, useValues } from 'kea'
import clsx from 'clsx'
import { useRef } from 'react'

import { buttonColor, buttonSize } from '../../components/Button'
import { Modal } from '../../components/Modal'
import { isCloudMode } from '../../utils/cloudMode'
import { SceneAccessTags } from '../frame/panels/Scenes/SceneAccessTags'
import { fleetUpdateLogic } from './fleetUpdateLogic'

/**
 * The one question "Update all" asks before it starts, when a scene's new
 * version gains a permission or a service key, or could not be checked
 * (fleetUpdateLogic): every such scene by frame, with the tags of what it
 * gains, then allow them all, update without them, or cancel.
 */
export function FleetUpdatePermissionModal(): JSX.Element | null {
  const { updateAllPermissionRequest, updateAllPermissionFrames, updateAllUncheckedAsks } = useValues(fleetUpdateLogic)
  const { answerUpdateAll } = useActions(fleetUpdateLogic)
  const cancelRef = useRef<HTMLButtonElement | null>(null)
  const allowRef = useRef<HTMLButtonElement | null>(null)

  if (!updateAllPermissionRequest) {
    return null
  }
  const { risky, keys } = updateAllPermissionRequest
  const gaining = updateAllPermissionFrames.length > 0
  const sceneCount = updateAllPermissionFrames.reduce((count, frame) => count + frame.asks.length, 0)

  return (
    <Modal
      title={gaining ? 'New permissions in scene updates' : 'Some scene updates could not be checked'}
      onClose={() => answerUpdateAll('cancel')}
      initialFocus={risky ? cancelRef : allowRef}
      panelClassName="max-w-[640px]"
      footer={
        <div className="frameos-divider flex flex-wrap items-center justify-end gap-2 border-t p-4">
          <button
            ref={cancelRef}
            type="button"
            className={clsx(buttonSize('normal'), buttonColor('secondary'))}
            onClick={() => answerUpdateAll('cancel')}
          >
            Cancel
          </button>
          {gaining ? (
            <button
              type="button"
              data-testid="fleet-update-without"
              className={clsx(buttonSize('normal'), buttonColor('secondary'))}
              onClick={() => answerUpdateAll('without')}
            >
              {sceneCount === 1 ? 'Update without this scene' : 'Update without these scenes'}
            </button>
          ) : null}
          <button
            ref={allowRef}
            type="button"
            data-testid="fleet-update-allow"
            className={clsx(buttonSize('normal'), buttonColor(risky ? 'red' : 'primary'))}
            onClick={() => answerUpdateAll('all')}
          >
            {gaining ? 'Allow and update all' : 'Update all'}
          </button>
        </div>
      }
    >
      <div className="space-y-4 p-5" data-testid="fleet-update-permissions">
        {gaining ? (
          <p className="frameos-strong text-sm">
            Update all also moves your scenes to their latest versions.{' '}
            {sceneCount === 1
              ? 'This new version can do more on its frame than the one installed now:'
              : 'These new versions can do more on their frames than the ones installed now:'}
          </p>
        ) : null}
        {updateAllPermissionFrames.map((frame) => (
          <div key={frame.frameId} className="space-y-2">
            <div className="frameos-muted text-xs font-semibold uppercase tracking-wide">{frame.frameName}</div>
            <ul className="space-y-2">
              {frame.asks.map((ask) => (
                <li key={ask.key} className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span className="frameos-strong text-sm font-medium">{ask.name}</span>
                  <SceneAccessTags flags={ask.gained} />
                </li>
              ))}
            </ul>
          </div>
        ))}
        {keys && isCloudMode() ? (
          <p className="frameos-muted text-xs">
            An update gives a scene no service key it did not have: if it needs a new one, share it under Service
            settings in the frame's settings.
          </p>
        ) : null}
        {updateAllUncheckedAsks.length > 0 ? (
          <p className="frameos-muted text-sm">
            {updateAllUncheckedAsks.length === 1 ? 'This scene update' : 'These scene updates'} could not be checked, so{' '}
            {updateAllUncheckedAsks.length === 1 ? 'it stays' : 'they stay'} as{' '}
            {updateAllUncheckedAsks.length === 1 ? 'it is' : 'they are'}:{' '}
            {updateAllUncheckedAsks.map((ask) => `"${ask.name}" on ${ask.frameName}`).join(', ')}.
          </p>
        ) : null}
      </div>
    </Modal>
  )
}
