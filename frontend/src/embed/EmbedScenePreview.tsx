import { useActions, useValues } from 'kea'
import clsx from 'clsx'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowTopRightOnSquareIcon,
  CameraIcon,
  CursorArrowRaysIcon,
  KeyIcon,
  PencilSquareIcon,
} from '@heroicons/react/24/outline'

import { Button } from '../components/Button'
import { Checkbox } from '../components/Checkbox'
import { Label } from '../components/Label'
import { Modal } from '../components/Modal'
import { Spinner } from '../components/Spinner'
import { TextInput } from '../components/TextInput'
import { Tooltip } from '../components/Tooltip'
import { visiblePublicStateFields } from '../utils/showIf'
import { locatedValues, locationFieldPair } from '../utils/geolocation'
import { appsModel } from '../models/appsModel'
import { collectSecretSettingsFromScenes, settingsDetailsFor } from '../scenes/frame/panels/secretSettings'
import { collectScenePreviewPayloadScenes } from '../scenes/frame/panels/Scenes/scenesLogic'
import { livePreviewLogic } from '../scenes/frame/panels/Scenes/livePreviewLogic'
import { formatTimestamp, logLineColor, renderLogLine } from '../scenes/frame/panels/Scenes/LivePreviewModal'
import { StateFieldEdit } from '../scenes/frame/panels/Scenes/StateFieldEdit'
import type { FrameId } from '../types'
import { hostMessageTarget, isHostReply } from './embedOrigins'
import { sceneStateFields } from '../utils/refreshInterval'

// The Preview drawer panel of the standalone embedded editor: runs the edited
// scenes through the frameos-wasm runtime, in the browser — canvas, event
// buttons, live scene state and the runtime log. Same livePreviewLogic as the
// main app's "Preview in browser" modal, rendered as panel content and
// without the frame-dependent actions (there is no frame to preview on).
// The embed runs in an iframe on the cloud's origin; re-authentication must
// bring the user back to the page hosting the editor, not the iframe URL.
function reauthHref(): string {
  let returnTo = window.location.href
  try {
    returnTo = window.top?.location.href ?? returnTo
  } catch {
    // Cross-origin host: fall back to our own URL.
  }
  return `/login/reauth?return_to=${encodeURIComponent(returnTo)}`
}

export function EmbedScenePreview({ frameId, sceneId }: { frameId: FrameId; sceneId: string }): JSX.Element {
  const {
    livePreviewScene,
    previewStatus,
    previewError,
    previewLogs,
    previewState,
    previewClickEvents,
    previewDimensions,
    previewHeldButtons,
    wasmUnsupportedApps,
    storedKeysNotice,
    lastRenderMs,
    renderCount,
    previewSettings,
    scenes,
  } = useValues(livePreviewLogic({ frameId }))
  const {
    openLivePreview,
    closeLivePreview,
    registerCanvas,
    dispatchPreviewEvent,
    forcePreviewRender,
    openPreviewImage,
    setPreviewSettings,
    pressPreviewButton,
    releasePreviewButton,
  } = useActions(livePreviewLogic({ frameId }))
  const { apps } = useValues(appsModel)

  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const [screenshotStatus, setScreenshotStatus] = useState<string | null>(null)
  const [showPublicState, setShowPublicState] = useState(true)
  const [showPrivateState, setShowPrivateState] = useState(false)
  // Non-null while the "edit state" modal is open; holds the edited values.
  const [editStateValues, setEditStateValues] = useState<Record<string, any> | null>(null)

  // API keys (etc.) the previewed scenes' apps need. Typed values live here
  // per flat "group.field" key; "Apply" nests them into the settings object
  // the runtime expects and restarts the preview. Seeded from the previously
  // applied settings so reopening the panel shows them.
  const [settingsForm, setSettingsForm] = useState<Record<string, string>>(() => {
    const flat: Record<string, string> = {}
    for (const [group, groupValues] of Object.entries(previewSettings ?? {})) {
      for (const [key, value] of Object.entries(groupValues ?? {})) {
        if (typeof value === 'string') {
          flat[`${group}.${key}`] = value
        }
      }
    }
    return flat
  })
  const requiredSettingKeys = useMemo(() => {
    const scene = scenes.find((item) => item.id === sceneId)
    const payloadScenes = scene ? collectScenePreviewPayloadScenes(scene, scenes, null) : []
    return collectSecretSettingsFromScenes(payloadScenes, apps)
  }, [scenes, sceneId, apps])

  const applySettings = (): void => {
    const nested: Record<string, Record<string, any>> = {}
    for (const settingKey of requiredSettingKeys) {
      for (const field of settingsDetailsFor(settingKey, scenes)?.fields ?? []) {
        const value = settingsForm[field.path.join('.')]?.trim()
        if (value) {
          const [group, key] = field.path.slice(-2) as [string, string]
          nested[group] = { ...(nested[group] ?? {}), [key]: value }
        }
      }
    }
    setPreviewSettings(nested)
  }

  // Screenshots before the first painted frame would capture a fully
  // transparent canvas — those uploads made blank store tiles.
  const canScreenshot = renderCount > 0 && previewStatus === 'running'

  // "Save screenshot": offer the current frame to the embedding page (which
  // can store it — FrameOS Cloud adds it to the scene's image gallery). If no
  // parent acknowledges within a moment, fall back to a plain PNG download.
  const saveScreenshot = (): void => {
    const canvas = canvasRef.current
    if (!canvas || !canScreenshot) {
      setScreenshotStatus('Nothing rendered yet — wait for the first render')
      return
    }
    // Composite over an opaque background before encoding, so stray
    // transparent pixels can never produce a see-through gallery image
    // (same fillRect recipe as utils/splitScreenThumbnail).
    const flattened = document.createElement('canvas')
    flattened.width = canvas.width
    flattened.height = canvas.height
    const context = flattened.getContext('2d')
    if (!context) {
      setScreenshotStatus('Could not capture the canvas')
      return
    }
    context.fillStyle = '#ffffff'
    context.fillRect(0, 0, flattened.width, flattened.height)
    context.drawImage(canvas, 0, 0)
    const dataUrl = flattened.toDataURL('image/png')
    setScreenshotStatus('Saving…')
    let settled = false
    const host = hostMessageTarget()
    const onAck = (event: MessageEvent): void => {
      const message = event.data
      if (!isHostReply(event, host) || !message || message.type !== 'frameos-editor:screenshot-saved') {
        return
      }
      settled = true
      window.removeEventListener('message', onAck)
      setScreenshotStatus(message.ok ? 'Saved to scene images' : message.error || 'Saving failed')
      if (!message.ok && message.fallbackDownload !== false) {
        downloadDataUrl(dataUrl)
        setScreenshotStatus('Screenshot downloaded')
      }
    }
    window.addEventListener('message', onAck)
    // Never '*': the data URL goes only to the origin that drives this editor
    // (EmbeddedEditor's locked parent, or our own window in the direct mount).
    host.target.postMessage({ type: 'frameos-editor:save-screenshot', dataUrl, sceneId }, host.origin)
    window.setTimeout(() => {
      if (!settled) {
        window.removeEventListener('message', onAck)
        downloadDataUrl(dataUrl)
        setScreenshotStatus('Screenshot downloaded')
      }
    }, 3000)
  }

  const downloadDataUrl = (dataUrl: string): void => {
    const link = document.createElement('a')
    link.href = dataUrl
    link.download = `${sceneId}-preview.png`
    link.click()
  }

  // The wasm runtime starts when the panel opens and stops when it closes;
  // switching scenes restarts it on the newly selected scene.
  useEffect(() => {
    openLivePreview(sceneId)
    return () => closeLivePreview()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sceneId])

  // Stick the runtime log to the bottom as new lines arrive — but only while
  // the user hasn't scrolled up to read older lines.
  const logRef = useRef<HTMLDivElement>(null)
  const stickToBottomRef = useRef(true)
  useEffect(() => {
    const el = logRef.current
    if (el && stickToBottomRef.current) {
      el.scrollTop = el.scrollHeight
    }
  }, [previewLogs])

  const publicFields = sceneStateFields(livePreviewScene).filter((field) => field.access === 'public')
  const publicFieldNames = new Set(publicFields.map((field) => field.name))
  const stateEntries = Object.entries(previewState)
  const publicEntries = stateEntries.filter(([key]) => publicFieldNames.has(key))
  const privateEntries = stateEntries.filter(([key]) => !publicFieldNames.has(key))
  const visibleStateEntries = [...(showPublicState ? publicEntries : []), ...(showPrivateState ? privateEntries : [])]

  const openEditState = (): void => {
    const values: Record<string, any> = {}
    for (const field of publicFields) {
      values[field.name] = previewState[field.name] ?? field.value
    }
    setEditStateValues(values)
  }

  const submitEditState = (): void => {
    if (!editStateValues) {
      return
    }
    const state: Record<string, any> = {}
    for (const field of visiblePublicStateFields(publicFields, previewState, editStateValues)) {
      const value = editStateValues[field.name] ?? field.value
      if (value !== undefined && value !== null) {
        state[field.name] = String(value)
      }
    }
    dispatchPreviewEvent('setSceneState', { state, render: true })
    setEditStateValues(null)
  }

  // One ref callback for the canvas's life: an inline one runs again on
  // every render (null, then the element), and each run detached and
  // re-attached the pointer forwarder, which forgot the button it was
  // holding mid-drag and dropped the release.
  const canvasRefCallback = useCallback(
    (element: HTMLCanvasElement | null): void => {
      canvasRef.current = element
      registerCanvas(element)
    },
    [registerCanvas]
  )

  const editableFields = editStateValues ? visiblePublicStateFields(publicFields, previewState, editStateValues) : []
  const locationFields = locationFieldPair(editableFields)

  return (
    <div className="flex h-full min-h-0 flex-col gap-4">
      <div className="relative flex shrink-0 items-center justify-center">
        <canvas
          ref={canvasRefCallback}
          width={previewDimensions.width}
          height={previewDimensions.height}
          tabIndex={0}
          className="max-h-[40vh] max-w-full rounded-lg border border-slate-500/20 outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
          style={{
            imageRendering: 'pixelated',
            // Taps and sideways drags are the scene's; a vertical swipe still
            // scrolls the page on a phone. A pinch is the scene's (two
            // pointers, utils/previewPointer), never the page's zoom.
            touchAction: 'pan-y',
            aspectRatio: `${previewDimensions.width} / ${previewDimensions.height}`,
          }}
        />
        {previewStatus === 'loading' ? (
          <div className="absolute inset-0 flex items-center justify-center gap-2 text-sm">
            <Spinner />
            Rendering scene in your browser…
          </div>
        ) : null}
      </div>

      {previewStatus === 'error' && previewError ? (
        <div className="shrink-0 rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-800">
          {previewError}
        </div>
      ) : null}

      {wasmUnsupportedApps.length > 0 ? (
        <div className="shrink-0 rounded-lg border border-amber-400/40 bg-amber-500/10 p-3 text-sm text-amber-700">
          This scene uses {wasmUnsupportedApps.length === 1 ? 'an app' : 'apps'} not available in the browser preview:{' '}
          {wasmUnsupportedApps.map((app, index) => (
            <span key={app.keyword}>
              {index > 0 ? ', ' : ''}
              <span className="font-semibold">{app.keyword}</span> ({app.reason})
            </span>
          ))}
          . {wasmUnsupportedApps.length === 1 ? 'That node' : 'Those nodes'} will fail here but{' '}
          {wasmUnsupportedApps.length === 1 ? 'works' : 'work'} on a frame.
        </div>
      ) : null}
      {storedKeysNotice ? (
        <div className="shrink-0 rounded-lg border border-amber-400/40 bg-amber-500/10 p-3 text-sm text-amber-700">
          {storedKeysNotice}{' '}
          <a className="font-semibold underline" href={reauthHref()} target="_top">
            Confirm it is you
          </a>
        </div>
      ) : null}

      {requiredSettingKeys.length > 0 ? (
        <div className="frame-tool-row shrink-0 space-y-3 rounded-xl p-3">
          <div className="flex items-center gap-1.5 text-sm font-semibold">
            <KeyIcon className="h-4 w-4 shrink-0" />
            This scene uses services that need API keys
          </div>
          <div className="frame-tool-muted text-xs">
            Keys stay in this browser tab and are used only by the preview.
          </div>
          {requiredSettingKeys.map((settingKey) => {
            const details = settingsDetailsFor(settingKey, scenes)
            if (!details) {
              return null
            }
            return (
              <div key={settingKey} className="space-y-1.5">
                <div className="frameos-muted text-xs font-semibold uppercase tracking-wide">{details.title}</div>
                {details.fields.map((field) => {
                  const formKey = field.path.join('.')
                  return (
                    <label key={formKey} className="block space-y-1">
                      {/* Labels come from the frame-settings screen; "API key
                          for frames" reads wrong next to a browser preview. */}
                      <span className="text-xs">{field.label.replace(/ for frames$/, '')}</span>
                      <TextInput
                        autoComplete="off"
                        type={field.secret ? 'password' : 'text'}
                        value={settingsForm[formKey] ?? ''}
                        onChange={(value) => setSettingsForm((form) => ({ ...form, [formKey]: value }))}
                      />
                    </label>
                  )
                })}
              </div>
            )
          })}
          <Button size="small" color="secondary" onClick={applySettings}>
            Apply keys &amp; restart preview
          </Button>
        </div>
      ) : null}

      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <Button size="small" color="secondary" onClick={forcePreviewRender}>
          Re-render
        </Button>
        <Button
          size="small"
          color="secondary"
          aria-label="Open image in a new tab"
          title="Open image in a new tab"
          onClick={openPreviewImage}
        >
          <ArrowTopRightOnSquareIcon className="h-4 w-4" />
        </Button>
        <Button
          size="small"
          color="secondary"
          className="flex items-center gap-1"
          onClick={saveScreenshot}
          disabled={!canScreenshot}
          title={
            canScreenshot
              ? 'Save the current frame as an image of this scene'
              : 'Available after the preview renders its first frame'
          }
        >
          <CameraIcon className="h-4 w-4" />
          Save screenshot
        </Button>
        {previewClickEvents.map((event) => (
          <Button
            key={`${event.keyword}:${event.label ?? ''}`}
            size="small"
            color="secondary"
            onClick={() => dispatchPreviewEvent(event.keyword, event.label ? { label: event.label } : {})}
          >
            {event.keyword}
            {event.label ? `: ${event.label}` : ''}
          </Button>
        ))}
        {previewHeldButtons.map((button) => (
          <Button
            key={`held:${button.pin}:${button.label}`}
            size="small"
            color="secondary"
            className="flex items-center gap-1"
            title={button.pin >= 0 ? `GPIO pin ${button.pin}: hold for a long press` : 'Hold for a long press'}
            onPointerDown={() => pressPreviewButton(button)}
            onPointerUp={() => releasePreviewButton(button)}
            onPointerLeave={() => releasePreviewButton(button)}
            onPointerCancel={() => releasePreviewButton(button)}
          >
            <CursorArrowRaysIcon className="h-4 w-4" />
            {button.label || `GPIO ${button.pin}`}
          </Button>
        ))}
        <span className="frameos-muted ml-auto flex items-center gap-1.5 text-xs">
          {screenshotStatus ? <span>{screenshotStatus}</span> : null}
          {renderCount > 0 ? (
            <>
              {renderCount} render{renderCount === 1 ? '' : 's'}
              {lastRenderMs !== null ? `, last ${lastRenderMs} ms` : ''}
            </>
          ) : null}
          <Tooltip
            title="Runs the scene with the FrameOS interpreter compiled to WebAssembly, in your browser. Device-only
            apps (screenshots, camera snapshots) are unavailable, and apps that fetch external data may be limited by
            browser CORS rules."
          />
        </span>
      </div>

      <div className="shrink-0 space-y-1">
        <div className="flex flex-wrap items-center gap-4">
          <div className="frameos-muted text-xs font-semibold uppercase">Scene state</div>
          {stateEntries.length > 0 ? (
            <>
              <Checkbox
                value={showPublicState}
                onChange={setShowPublicState}
                label={`public (${publicEntries.length})`}
              />
              <Checkbox
                value={showPrivateState}
                onChange={setShowPrivateState}
                label={`private (${privateEntries.length})`}
              />
            </>
          ) : null}
          {publicFields.length > 0 ? (
            <Button
              size="tiny"
              color="secondary"
              className="!px-2 flex items-center gap-1"
              onClick={openEditState}
              title="Edit the scene's public state and update the preview"
            >
              <PencilSquareIcon className="h-4 w-4" />
              Edit
            </Button>
          ) : null}
        </div>
        {stateEntries.length > 0 ? (
          <div className="max-h-40 overflow-y-auto rounded-lg border border-white/10 bg-slate-900 p-2 font-mono text-xs">
            {visibleStateEntries.length > 0 ? (
              visibleStateEntries.map(([key, value]) => (
                <div key={key} className="break-all">
                  <span className="text-slate-400">{key}</span>
                  <span className="text-slate-500">: </span>
                  <span className="text-slate-100">{typeof value === 'string' ? value : JSON.stringify(value)}</span>
                </div>
              ))
            ) : (
              <div className="text-slate-500">No state fields selected</div>
            )}
          </div>
        ) : null}
      </div>

      <div className="flex min-h-[8rem] flex-1 flex-col gap-1">
        <div className="frameos-muted shrink-0 text-xs font-semibold uppercase">Runtime log</div>
        <div
          ref={logRef}
          onScroll={(event) => {
            const el = event.currentTarget
            stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
          }}
          className="min-h-0 flex-1 overflow-y-auto rounded-lg border border-white/10 bg-slate-900 p-2 font-mono text-sm leading-5"
        >
          {previewLogs.length > 0 ? (
            previewLogs.map((log, index) => (
              <div key={index} className="flex gap-3">
                <div className="shrink-0 whitespace-nowrap text-slate-500">{formatTimestamp(log.timestamp)}</div>
                <div
                  className={clsx('min-w-0 flex-1 break-words', logLineColor(log.line))}
                  style={{ wordBreak: 'break-word' }}
                >
                  {renderLogLine(log.line)}
                </div>
              </div>
            ))
          ) : (
            <div className="flex h-full items-center justify-center text-slate-500">No logs yet</div>
          )}
        </div>
      </div>

      {editStateValues ? (
        <Modal
          open
          onClose={() => setEditStateValues(null)}
          title={`Scene state: ${livePreviewScene?.name ?? 'scene'}`}
        >
          <div className="space-y-4 p-5">
            {editableFields.length > 0 ? (
              <div className="space-y-2 @container">
                {editableFields.map((field) => (
                  <div key={field.name} className="space-y-1">
                    <Label>{field.label || field.name}</Label>
                    <StateFieldEdit
                      field={field}
                      value={editStateValues[field.name]}
                      onChange={(value) => setEditStateValues((values) => ({ ...values, [field.name]: value }))}
                      onLocate={
                        locationFields && field.name === locationFields.first
                          ? (location) =>
                              setEditStateValues((values) => ({
                                ...values,
                                ...locatedValues(locationFields, location),
                              }))
                          : undefined
                      }
                      currentState={previewState}
                      stateChanges={editStateValues}
                    />
                  </div>
                ))}
              </div>
            ) : (
              <div className="frameos-muted text-sm">This scene does not export publicly controllable state.</div>
            )}
            <div className="flex justify-end gap-2 border-t border-slate-500/20 pt-4">
              <Button onClick={() => setEditStateValues(null)} color="secondary">
                Cancel
              </Button>
              <Button onClick={submitEditState} color="primary">
                Update preview
              </Button>
            </div>
          </div>
        </Modal>
      ) : null}
    </div>
  )
}
