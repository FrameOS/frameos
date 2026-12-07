import { useActions, useValues } from 'kea'
import clsx from 'clsx'

import { Modal } from '../components/Modal'
import type { FrameId } from '../types'
import { NEW_ONE_APP, oneAppLogic } from './oneAppLogic'

const buttonClassName =
  'frameos-secondary-button inline-flex shrink-0 items-center rounded-lg px-2.5 py-1 text-xs font-semibold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400'

/** A diagram's scene.json header: "Convert to one app" (docs/scene-apps.md
 * "In the editor"), and its dialog. */
export function ConvertToOneApp({ frameId, sceneId }: { frameId: FrameId; sceneId: string }): JSX.Element | null {
  const logic = oneAppLogic({ frameId, sceneId })
  const { scene, isOneApp, dialogOpen } = useValues(logic)
  const { openDialog } = useActions(logic)
  if (!scene || isOneApp) {
    return null
  }
  return (
    <>
      <button
        type="button"
        className={buttonClassName}
        onClick={openDialog}
        title="Make this scene one app: its app drawn over the whole panel, no diagram"
        data-testid="scene-convert-to-one-app"
      >
        Convert to one app
      </button>
      {dialogOpen ? <OneAppDialog frameId={frameId} sceneId={sceneId} /> : null}
    </>
  )
}

/** A scene that is one app's scene.json: "Convert to diagram". */
export function ConvertToDiagram({ frameId, sceneId }: { frameId: FrameId; sceneId: string }): JSX.Element {
  const { convertToDiagram } = useActions(oneAppLogic({ frameId, sceneId }))
  return (
    <button
      type="button"
      className={buttonClassName}
      onClick={convertToDiagram}
      title="Edit this scene as a diagram of nodes: render, the app and the image it draws, to add more to"
      data-testid="scene-convert-to-diagram"
    >
      Convert to diagram
    </button>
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
      title="Convert to one app"
      footer={
        <div className="flex justify-end gap-2">
          <button type="button" onClick={closeDialog} className={clsx(buttonClassName, 'px-4 py-2 text-sm')}>
            Cancel
          </button>
          <button
            type="button"
            onClick={convert}
            className="frameos-primary-action rounded-lg px-4 py-2 text-sm font-semibold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
            data-testid="scene-convert-to-one-app-confirm"
          >
            Convert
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
            <ul className="list-disc space-y-1 pl-5" data-testid="scene-convert-to-one-app-changes">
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
