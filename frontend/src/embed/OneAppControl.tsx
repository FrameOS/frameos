import { useActions, useValues } from 'kea'
import clsx from 'clsx'

import { Modal } from '../components/Modal'
import type { FrameId } from '../types'
import { NEW_ONE_APP, oneAppLogic } from './oneAppLogic'

const buttonClassName =
  'frameos-secondary-button inline-flex shrink-0 items-center rounded-lg px-2.5 py-1 text-xs font-semibold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400'

/** scene.json's header: whether the scene is one app (docs/scene-apps.md),
 * and when it is not, "Make it one app". */
export function OneAppControl({ frameId, sceneId }: { frameId: FrameId; sceneId: string }): JSX.Element | null {
  const logic = oneAppLogic({ frameId, sceneId })
  const { scene, isOneApp, dialogOpen } = useValues(logic)
  const { openDialog } = useActions(logic)
  if (!scene) {
    return null
  }
  if (isOneApp) {
    return (
      <span
        className="frameos-tag shrink-0 rounded px-2 py-0.5 text-xs font-semibold"
        title="This scene is one app: it is saved as the app, and the frame runs it with no program. Add a node to make it a diagram again."
        data-testid="scene-one-app"
      >
        One app
      </span>
    )
  }
  return (
    <>
      <button
        type="button"
        className={buttonClassName}
        onClick={openDialog}
        title="Make this scene one app: render, the app, its picture over the whole panel"
        data-testid="scene-make-one-app"
      >
        Make it one app
      </button>
      {dialogOpen ? <OneAppDialog frameId={frameId} sceneId={sceneId} /> : null}
    </>
  )
}

function OneAppDialog({ frameId, sceneId }: { frameId: FrameId; sceneId: string }): JSX.Element {
  const logic = oneAppLogic({ frameId, sceneId })
  const { choices, choice, plan } = useValues(logic)
  const { setChoice, closeDialog, convert } = useActions(logic)
  const options = [
    ...choices.map((option) => ({ value: option.key, label: option.name, hint: option.key })),
    { value: NEW_ONE_APP, label: 'A new JSX app', hint: 'config.json and app.tsx' },
  ]
  return (
    <Modal
      open
      onClose={closeDialog}
      title="Make it one app"
      footer={
        <div className="flex justify-end gap-2">
          <button type="button" onClick={closeDialog} className={clsx(buttonClassName, 'px-4 py-2 text-sm')}>
            Cancel
          </button>
          <button
            type="button"
            onClick={convert}
            className="frameos-primary-action rounded-lg px-4 py-2 text-sm font-semibold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
            data-testid="scene-make-one-app-confirm"
          >
            Make it one app
          </button>
        </div>
      }
    >
      <div className="space-y-4 p-5 text-sm">
        <p className="frameos-muted">
          A scene that is one app is the app drawn over the whole panel: no diagram is saved, and the frame runs it
          without a program. Its fields and settings stay.
        </p>
        <fieldset className="space-y-2">
          <legend className="frameos-strong mb-1 font-semibold">The app</legend>
          {options.map((option) => (
            <label
              key={option.value}
              className="frame-tool-row flex cursor-pointer items-center gap-2 rounded-lg px-3 py-2"
            >
              <input
                type="radio"
                name="one-app-choice"
                checked={choice === option.value}
                onChange={() => setChoice(option.value)}
              />
              <span className="frameos-strong font-semibold">{option.label}</span>
              <span className="frameos-muted font-mono text-xs">{option.hint}</span>
            </label>
          ))}
        </fieldset>
        {plan?.changes.length ? (
          <div>
            <div className="frameos-strong mb-1 font-semibold">What changes</div>
            <ul className="list-disc space-y-1 pl-5" data-testid="scene-make-one-app-changes">
              {plan.changes.map((change) => (
                <li key={change}>{change}</li>
              ))}
            </ul>
          </div>
        ) : null}
        <p className="frameos-muted text-xs">Nothing is saved until you save the scene.</p>
      </div>
    </Modal>
  )
}
