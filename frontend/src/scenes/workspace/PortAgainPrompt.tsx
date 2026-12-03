import { useValues } from 'kea'
import type { ReactElement } from 'react'
import { choosePortAgain, declinePortAgain, embeddedUsbLogsModel } from '../../models/embeddedUsbLogsModel'
import type { FrameId } from '../../types'

// The question a flash puts when the board came back as another USB device
// (askForPortAgain in embeddedUsbLogsModel): the button's click is the
// gesture the browser's port prompt needs. Shared by every browser flasher
// (the backend's USB card, flash.frameos.net), so it imports no workspace.
export function PortAgainPrompt({
  frameId,
  buttonClassName,
  secondaryButtonClassName,
}: {
  frameId: FrameId
  buttonClassName?: string
  secondaryButtonClassName?: string
}): ReactElement | null {
  const { portAgainRequestsByFrameId } = useValues(embeddedUsbLogsModel)
  const message = portAgainRequestsByFrameId[frameId]
  if (!message) {
    return null
  }
  return (
    <div className="space-y-2 rounded-lg border border-blue-400/60 p-3 text-sm leading-6">
      <div>{message}</div>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className={
            buttonClassName ??
            'frameos-primary-action inline-flex items-center rounded-lg px-3 py-2 text-sm font-semibold'
          }
          onClick={() => void choosePortAgain(frameId)}
        >
          Choose the port
        </button>
        <button
          type="button"
          className={
            secondaryButtonClassName ??
            'frameos-secondary-button inline-flex items-center rounded-lg px-3 py-2 text-sm font-semibold'
          }
          onClick={() => declinePortAgain(frameId)}
        >
          Not now
        </button>
      </div>
    </div>
  )
}
