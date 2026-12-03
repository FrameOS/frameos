import { useActions, useValues } from 'kea'
import clsx from 'clsx'
import type { ChangeEvent, DragEvent, ReactNode } from 'react'
import { Listbox } from '@headlessui/react'
import { CheckIcon, ChevronUpDownIcon } from '@heroicons/react/20/solid'

import { Spinner } from '../../../frontend/src/components/Spinner'
import { ESP32_HARDWARE_PRESET_CONFIGS } from '../../../frontend/src/scenes/frame/panels/FrameSettings/esp32Hardware'
import { PortAgainPrompt } from '../../../frontend/src/scenes/workspace/PortAgainPrompt'
import { NOT_A_LOGIN } from '../../../frontend/src/utils/notALogin'
import { sceneNeedLabel } from '../../../frontend/src/utils/sceneNeeds'
import { esp32Panels } from '../lib/generated-devices'
import { FLASHER_FRAME_ID, flasherLogic } from './flasherLogic'
import type { FlasherLayout } from './sampleCatalog'
import { FLASHER_SAMPLES_URL } from './sampleList'
import {
  CUSTOM_BOARD,
  sceneBytesLabel,
  scenePresets,
  standaloneBoard,
  standaloneBoards,
  standaloneHostname,
} from './standalone'

// flash.frameos.net's page (cloud/docs/flasher.md). Words and layout only:
// what it does is flasherLogic's.

const primaryButtonClass =
  'frameos-primary-action inline-flex items-center justify-center gap-2 rounded-lg px-4 py-2.5 text-sm font-semibold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 disabled:opacity-40'
const secondaryButtonClass =
  'frameos-secondary-button inline-flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-semibold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 disabled:opacity-40'
const inputClass =
  'frameos-inset w-full rounded-lg border px-3 py-2 text-sm text-[color:var(--tool-strong)] focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400'
const mutedClass = 'frame-tool-muted text-sm leading-6'

function Card({ title, children }: { title?: string; children: ReactNode }): JSX.Element {
  return (
    <section className="frame-tool-card space-y-4 rounded-[22px] p-5">
      {title ? <h2 className="text-base font-semibold text-[color:var(--tool-strong)]">{title}</h2> : null}
      {children}
    </section>
  )
}

function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }): JSX.Element {
  return (
    <label className="block space-y-1.5">
      <span className="text-sm font-semibold text-[color:var(--tool-strong)]">{label}</span>
      {children}
      {hint ? <span className="frame-tool-muted block text-xs leading-5">{hint}</span> : null}
    </label>
  )
}

function settingValue(settings: { key: string; value: string }[], key: string): string | null {
  return settings.find((setting) => setting.key === key)?.value ?? null
}

function RunStatus(): JSX.Element | null {
  const { phase, message, progress } = useValues(flasherLogic)
  if (!message && phase === 'idle') {
    return null
  }
  return (
    <div className="space-y-2">
      <PortAgainPrompt
        frameId={FLASHER_FRAME_ID}
        buttonClassName={primaryButtonClass}
        secondaryButtonClassName={secondaryButtonClass}
      />
      {phase === 'flashing' && progress !== null ? (
        <div className="frameos-inset h-2 w-full overflow-hidden rounded-full border">
          <div className="h-full rounded-full bg-blue-500 transition-all" style={{ width: `${progress}%` }} />
        </div>
      ) : null}
      {message ? (
        <div
          className={clsx(
            'flex items-start gap-2 text-sm leading-6',
            phase === 'error'
              ? 'font-semibold text-red-500'
              : phase === 'done'
                ? 'font-semibold text-green-600'
                : 'text-[color:var(--tool-strong)]'
          )}
        >
          {phase === 'connecting' || phase === 'preparing' || phase === 'flashing' ? (
            <span className="mt-1">
              <Spinner />
            </span>
          ) : null}
          <span>{message}</span>
        </div>
      ) : null}
    </div>
  )
}

function JobCard(): JSX.Element | null {
  const { job, jobFrom, mode, busy, usbSupported } = useValues(flasherLogic)
  const { runSetup, runUpdate, runProvision, setJob, setMode } = useActions(flasherLogic)
  if (!job) {
    return null
  }
  const { setup } = job
  const settings = setup.provisioning.settings
  const backend = settingValue(settings, 'backend') ?? setup.backend?.url ?? null
  const preset = settingValue(settings, 'hardware')
  const board = preset
    ? ((ESP32_HARDWARE_PRESET_CONFIGS as Record<string, { label: string } | undefined>)[preset]?.label ?? preset)
    : settingValue(settings, 'panel')
  const pico = setup.provisioning.releaseFormat === 'uf2'
  const fromHost = (() => {
    try {
      return jobFrom && mode === 'bridge' ? new URL(jobFrom).host : jobFrom
    } catch {
      return jobFrom
    }
  })()
  return (
    <Card title={`Set up “${setup.frame.name}”`}>
      <div className={mutedClass}>
        {mode === 'bridge' ? (
          <>
            Your FrameOS backend at <strong className="text-[color:var(--tool-strong)]">{jobFrom}</strong> sent this
            frame here to be set up over USB. Check the details below. Nothing is written until you click the button and
            choose the board’s port.
          </>
        ) : (
          <>
            From the setup file <strong className="text-[color:var(--tool-strong)]">{fromHost}</strong>. Nothing is
            written until you click the button and choose the board’s port.
          </>
        )}
      </div>
      <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1.5 text-sm">
        <dt className="frame-tool-muted">Frame</dt>
        <dd className="font-semibold">
          {setup.frame.name} (#{String(setup.frame.id)})
        </dd>
        <dt className="frame-tool-muted">Backend</dt>
        <dd className="break-all font-semibold">{backend ?? 'None'}</dd>
        {backend && mode === 'bridge' && jobFrom && !backend.startsWith(jobFrom) ? (
          <>
            <dt />
            <dd className="frame-tool-muted text-xs leading-5">
              This is not the address of the page that sent the frame here. That is fine if the frame reaches your
              backend by another address. If you did not expect it, stop here.
            </dd>
          </>
        ) : null}
        <dt className="frame-tool-muted">Board</dt>
        <dd className="font-semibold">{board ?? setup.provisioning.platform ?? 'as configured'}</dd>
        <dt className="frame-tool-muted">Wi-Fi</dt>
        <dd className="font-semibold">
          {setup.provisioning.wifi?.ssid ?? 'None (the frame asks for it when it starts)'}
        </dd>
        <dt className="frame-tool-muted">Scenes</dt>
        <dd className="font-semibold">{setup.scenes.length}</dd>
        <dt className="frame-tool-muted">Settings</dt>
        <dd className="font-semibold">{settings.length}</dd>
      </dl>
      {setup.provisioning.warnings.length > 0 ? (
        <ul className="frame-tool-muted list-disc space-y-0.5 pl-5 text-xs leading-5">
          {setup.provisioning.warnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
      ) : null}
      {!setup.provisioning.supported ? (
        <div className="text-sm font-semibold text-red-500">
          This frame cannot be set up yet: {setup.provisioning.blockers.join(' ')}
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          {pico || job.kind === 'provision' ? (
            <button
              type="button"
              className={primaryButtonClass}
              disabled={busy || !usbSupported}
              onClick={runProvision}
            >
              Send the settings{job.withWifi && setup.provisioning.wifi ? ' and Wi-Fi' : ''}
            </button>
          ) : job.kind === 'update' ? (
            <button type="button" className={primaryButtonClass} disabled={busy || !usbSupported} onClick={runUpdate}>
              Update firmware, keep settings
            </button>
          ) : (
            <button type="button" className={primaryButtonClass} disabled={busy || !usbSupported} onClick={runSetup}>
              Flash FrameOS & set up {setup.frame.name}
            </button>
          )}
          {mode === 'file' && !pico ? (
            <button
              type="button"
              className={secondaryButtonClass}
              disabled={busy || !usbSupported}
              onClick={runProvision}
            >
              Only send settings (FrameOS is already installed)
            </button>
          ) : null}
          {mode === 'file' ? (
            <button
              type="button"
              className={secondaryButtonClass}
              disabled={busy}
              onClick={() => {
                setJob(null, null)
                setMode('standalone')
              }}
            >
              Close the file
            </button>
          ) : null}
        </div>
      )}
      {pico ? (
        <div className="frame-tool-muted text-xs leading-5">
          A Pico cannot be flashed from this page. Copy the .uf2 file from your backend onto its BOOTSEL drive first,
          then plug it in here to send its settings.
        </div>
      ) : null}
      <RunStatus />
    </Card>
  )
}

/** "about 3 min" for the time the scenes take over the cable. */
function uploadTimeLabel(seconds: number): string {
  return seconds < 90 ? `about ${Math.max(seconds, 1)} s` : `about ${Math.round(seconds / 60)} min`
}

// The needs a row shows: what decides where a scene fits.
const SHOWN_NEEDS = ['fast', 'touch', 'keys'] as const

function LayoutThumb({ layout }: { layout: FlasherLayout | null }): JSX.Element {
  return (
    <span className="block h-9 w-12 shrink-0 overflow-hidden rounded border border-[color:var(--tool-border)]">
      {layout?.thumb ? (
        <img src={`${FLASHER_SAMPLES_URL}${layout.thumb}`} alt="" loading="lazy" className="h-full w-full object-cover" />
      ) : null}
    </span>
  )
}

/** The layout every scene wears (docs/scene-layouts.md): one line closed, the
 * layouts with their pictures open. A reTerminal starts on its own. */
function LayoutPicker(): JSX.Element | null {
  const { layouts, layoutGroups, chosenLayout } = useValues(flasherLogic)
  const { setLayout } = useActions(flasherLogic)
  if (layouts.length === 0) {
    return null
  }
  const optionClass = ({ active }: { active: boolean }): string =>
    clsx('flex cursor-pointer items-center gap-3 rounded-md px-2 py-1.5', active && 'bg-blue-500/10')
  const row = (layout: FlasherLayout | null, selected: boolean): JSX.Element => (
    <>
      <LayoutThumb layout={layout} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-semibold text-[color:var(--tool-strong)]">
          {layout ? layout.title : 'No layout'}
        </span>
        <span className="frame-tool-muted block truncate text-xs">
          {layout ? layout.description : 'Every scene on the whole screen.'}
        </span>
      </span>
      {selected ? <CheckIcon className="h-4 w-4 shrink-0 text-blue-500" aria-hidden /> : null}
    </>
  )
  return (
    <Listbox value={chosenLayout?.name ?? ''} onChange={(name: string) => setLayout(name, true)}>
      <div className="relative">
        <Listbox.Label className="text-sm font-semibold text-[color:var(--tool-strong)]">Layout</Listbox.Label>
        <Listbox.Button
          className={clsx(inputClass, 'mt-1.5 flex items-center gap-3 py-1.5 text-left')}
          aria-label={`Layout: ${chosenLayout ? chosenLayout.title : 'No layout'}`}
        >
          {row(chosenLayout, false)}
          <ChevronUpDownIcon className="frame-tool-muted h-4 w-4 shrink-0" aria-hidden />
        </Listbox.Button>
        <Listbox.Options className="absolute z-20 mt-1 max-h-80 w-full overflow-y-auto rounded-xl border border-[color:var(--tool-border)] bg-white p-1 shadow-lg focus:outline-none dark:bg-slate-900">
          <Listbox.Option value="" className={optionClass}>
            {({ selected }) => row(null, selected)}
          </Listbox.Option>
          {layoutGroups.map((group) => (
            <li key={group.title} role="presentation">
              <div className="frame-tool-muted px-2 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wide">
                {group.title}
              </div>
              <ul role="presentation">
                {group.layouts.map((layout) => (
                  <Listbox.Option key={layout.name} value={layout.name} className={optionClass}>
                    {({ selected }) => row(layout, selected)}
                  </Listbox.Option>
                ))}
              </ul>
            </li>
          ))}
        </Listbox.Options>
      </div>
    </Listbox>
  )
}

function ScenePicker(): JSX.Element {
  const {
    samples,
    samplesError,
    preset,
    noRoom,
    query,
    sampleGroups,
    chosenScenes,
    sceneRoom,
    scenesIssue,
    uploadSeconds,
  } = useValues(flasherLogic)
  const { applyPreset, togglePicked, setGroupPicked, setQuery } = useActions(flasherLogic)
  const presetShown = scenePresets.find((option) => option.key === preset) ?? null
  return (
    <div className="space-y-3">
      <div className="text-sm font-semibold text-[color:var(--tool-strong)]">Scenes to start with</div>
      {samplesError ? <div className="text-xs font-semibold text-red-500">{samplesError}</div> : null}
      {samples === null && !samplesError ? <Spinner /> : null}
      {samples !== null ? (
        <>
          <div className="flex flex-wrap gap-2" role="group" aria-label="Pick a set of scenes">
            {scenePresets.map((option) => (
              <button
                key={option.key}
                type="button"
                aria-pressed={preset === option.key}
                className={clsx(
                  'rounded-full border px-3 py-1.5 text-xs font-semibold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400',
                  preset === option.key
                    ? 'border-blue-500 bg-blue-500 text-white'
                    : 'frameos-inset text-[color:var(--tool-strong)]'
                )}
                onClick={() => applyPreset(option.key)}
              >
                {option.label}
              </button>
            ))}
          </div>
          <div className="frame-tool-muted text-xs leading-5">
            {presetShown ? presetShown.description : 'Picked by hand.'}
            {noRoom.length > 0 ? ` ${noRoom.length} more from this set do not fit on the board.` : ''}
          </div>
          <LayoutPicker />
          <div
            className={clsx('text-sm', scenesIssue ? 'font-semibold text-red-500' : 'text-[color:var(--tool-strong)]')}
          >
            {scenesIssue ??
              `${chosenScenes.scenes} scene${chosenScenes.scenes === 1 ? '' : 's'}${
                chosenScenes.layout ? ` and the ${chosenScenes.layout.title} layout` : ''
              }, ${sceneBytesLabel(chosenScenes.bytes)}. The board has room for about ${sceneBytesLabel(
                sceneRoom.bytes
              )}${sceneRoom.assumed ? ' (if it has 8 MB of flash)' : ''}. Sending them takes ${uploadTimeLabel(
                uploadSeconds
              )}.`}
          </div>
          <input
            className={inputClass}
            type="search"
            placeholder={`Search ${samples.length} scenes`}
            aria-label="Search the scenes"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <div className="frameos-inset max-h-[28rem] space-y-4 overflow-y-auto rounded-xl border p-3">
            {sampleGroups.length === 0 ? (
              <div className="frame-tool-muted text-sm">No scenes match your search.</div>
            ) : null}
            {sampleGroups.map((group) => (
              <section key={group.category} className="space-y-1.5">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-[color:var(--tool-strong)]">
                  {/* Ticks every scene of the category shown (a search narrows it); the store is always in. */}
                  <label
                    className={clsx(
                      'flex items-center gap-2 px-1',
                      group.pickable.length > 0 ? 'cursor-pointer' : 'cursor-default'
                    )}
                  >
                    <input
                      type="checkbox"
                      checked={group.picked === 'all'}
                      ref={(element) => {
                        if (element) {
                          element.indeterminate = group.picked === 'some'
                        }
                      }}
                      disabled={group.pickable.length === 0}
                      onChange={() => setGroupPicked(group.pickable, group.picked !== 'all')}
                    />
                    {group.category}
                  </label>
                </h3>
                {group.rows.map(({ sample, picked, cover, picture }) => (
                  <label
                    key={sample.name}
                    className={clsx(
                      'flex items-start gap-2 rounded-lg px-1 py-1 text-sm',
                      sample.store ? 'cursor-default' : 'cursor-pointer'
                    )}
                  >
                    <input
                      type="checkbox"
                      className="mt-1"
                      checked={picked}
                      disabled={sample.store}
                      onChange={() => togglePicked(sample.name)}
                    />
                    {cover ? (
                      // A link inside the label opens the store page and leaves the box as it is.
                      <a
                        href={cover.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        title={`${sample.title} on the Scene store`}
                        className="mt-0.5 block h-12 w-16 shrink-0 overflow-hidden rounded-md border border-[color:var(--tool-border)] focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
                      >
                        {picture ? (
                          <img src={picture} alt="" loading="lazy" className="h-full w-full object-cover" />
                        ) : null}
                      </a>
                    ) : picture ? (
                      <span className="mt-0.5 block h-12 w-16 shrink-0 overflow-hidden rounded-md border border-[color:var(--tool-border)]">
                        <img src={picture} alt="" loading="lazy" className="h-full w-full object-cover" />
                      </span>
                    ) : (
                      <span className="mt-0.5 block h-12 w-16 shrink-0" aria-hidden />
                    )}
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-baseline gap-x-2">
                        <span className="font-semibold text-[color:var(--tool-strong)]">{sample.title}</span>
                        {SHOWN_NEEDS.filter((need) => sample.needs.includes(need)).map((need) => (
                          <span key={need} className="frame-tool-muted text-[11px]">
                            {sceneNeedLabel(need)}
                          </span>
                        ))}
                      </span>
                      <span className="frame-tool-muted line-clamp-2 block text-xs leading-5">
                        {sample.store ? 'Always included. Use it on the frame to install more scenes. ' : ''}
                        {sample.description}
                      </span>
                    </span>
                    <span className="frame-tool-muted shrink-0 text-xs tabular-nums">
                      {sceneBytesLabel(sample.bytes)}
                    </span>
                  </label>
                ))}
              </section>
            ))}
          </div>
        </>
      ) : null}
    </div>
  )
}

function StandaloneCard(): JSX.Element {
  const {
    board,
    panel,
    pins,
    name,
    ssid,
    password,
    timeZone,
    busy,
    usbSupported,
    standaloneIssue,
    scenesIssue,
    choices,
  } = useValues(flasherLogic)
  const { setBoard, setPanel, setPins, setName, setSsid, setPassword, setTimeZone, runSetup } = useActions(flasherLogic)
  const chosen = standaloneBoard(board)
  const custom = board === CUSTOM_BOARD
  return (
    <Card title="Set up a standalone frame">
      <div className={mutedClass}>
        For an ESP32-S3 or ESP32-S31 frame that runs by itself, with no backend or account. It shows the scenes you pick below and
        works offline. Add more scenes later from the Scene store on the frame. To change its settings, plug it in and
        come back to this page.
      </div>
      <Field
        label="Board"
        hint={
          chosen?.touch
            ? 'This board has a touch screen, so you can also set up Wi-Fi on the frame later: swipe down from the top, then tap the gear.'
            : (
              <>
                ESP32-C3 boards and Inky Frames are not listed: something else has to draw their scenes. With a FrameOS
                backend, add the frame there and use the Flash button on its USB card: it opens this page for that
                frame, also when the backend is on http. An ESP32-C3 can also join{' '}
                <a className="underline" href="https://cloud.frameos.net" target="_blank" rel="noreferrer">
                  FrameOS Cloud
                </a>{' '}
                on a paid plan.
              </>
            )
        }
      >
        <select className={inputClass} value={board} onChange={(event) => setBoard(event.target.value)}>
          <option value="">Choose your board…</option>
          {standaloneBoards.map((option) => (
            <option key={option.key} value={option.key}>
              {option.label}
            </option>
          ))}
          <option value={CUSTOM_BOARD}>Other ESP32-S3 board (pick the panel)</option>
        </select>
      </Field>
      {custom || chosen?.panelSelectable ? (
        <Field
          label="Panel"
          hint={
            custom
              ? 'The e-paper or screen wired to the board.'
              : chosen?.panelChoices.length
                ? "The screen's controller changes from batch to batch, and the frame asks it which. Pick one only if the screen stays blank."
                : 'The panel plugged into the board.'
          }
        >
          <select className={inputClass} value={choices.panel} onChange={(event) => setPanel(event.target.value)}>
            {chosen?.panelChoices.length ? null : <option value="">Choose the panel…</option>}
            {(chosen?.panelChoices.length ? chosen.panelChoices : esp32Panels).map((option) => (
              <option key={option.key} value={option.key}>
                {option.label}
              </option>
            ))}
          </select>
        </Field>
      ) : null}
      {custom ? (
        <Field
          label="Pins (optional)"
          hint="Leave empty for the Seeed XIAO ESP32-S3 wiring. Otherwise list each pin's GPIO, like rst=5,dc=4,cs=3,cs2=-1,busy=6,sck=7,mosi=9,pwr=-1"
        >
          <input className={inputClass} value={pins} onChange={(event) => setPins(event.target.value)} />
        </Field>
      ) : null}
      <Field label="Name" hint={`The frame shows up on your network as ${standaloneHostname(name)}.`}>
        <input className={inputClass} value={name} onChange={(event) => setName(event.target.value)} />
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Wi-Fi network">
          <input
            className={inputClass}
            value={ssid}
            {...NOT_A_LOGIN}
            onChange={(event) => setSsid(event.target.value)}
          />
        </Field>
        <Field label="Wi-Fi password">
          <input
            className={inputClass}
            type="password"
            value={password}
            {...NOT_A_LOGIN}
            onChange={(event) => setPassword(event.target.value)}
          />
        </Field>
      </div>
      <Field label="Time zone" hint="Filled in from this browser. Use a name like Europe/Brussels.">
        <input
          className={inputClass}
          value={timeZone ?? ''}
          onChange={(event) => setTimeZone(event.target.value.trim() || null)}
        />
      </Field>
      <ScenePicker />
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          className={primaryButtonClass}
          disabled={busy || !usbSupported || Boolean(standaloneIssue) || Boolean(scenesIssue)}
          onClick={runSetup}
        >
          Flash FrameOS & set it up
        </button>
        {standaloneIssue && board ? <span className="frame-tool-muted text-xs">{standaloneIssue}</span> : null}
      </div>
      <div className="frame-tool-muted text-xs leading-5">
        This installs the latest FrameOS release on the board, after checking its signature, then sends these settings,
        your Wi-Fi and the scenes over the cable. On its first start the board prepares its storage, which can take a
        few minutes. Keep it plugged in until it is done.
      </div>
      <RunStatus />
    </Card>
  )
}

function SetupFileCard(): JSX.Element {
  const { problem, busy } = useValues(flasherLogic)
  const { openSetupFile } = useActions(flasherLogic)
  const open = (files: FileList | null): void => {
    const file = files?.[0]
    if (file) {
      openSetupFile(file)
    }
  }
  return (
    <Card title="Set up a frame from your FrameOS backend">
      <div
        className="frameos-inset rounded-xl border border-dashed p-5 text-center"
        onDragOver={(event: DragEvent) => event.preventDefault()}
        onDrop={(event: DragEvent) => {
          event.preventDefault()
          open(event.dataTransfer.files)
        }}
      >
        <div className={mutedClass}>
          Drop the frame’s <code>.frameos-setup.json</code> file here. To get it, open the frame’s USB card on your
          FrameOS backend and click Download setup file.
        </div>
        <label className={clsx(secondaryButtonClass, 'mt-2 cursor-pointer')}>
          Choose the file
          <input
            type="file"
            accept=".json,application/json"
            className="hidden"
            disabled={busy}
            onChange={(event: ChangeEvent<HTMLInputElement>) => open(event.target.files)}
          />
        </label>
      </div>
      <div className="frame-tool-muted text-xs leading-5">
        The file is only read in this browser, and its settings go straight to the board over the cable. It contains the
        frame’s API key and Wi-Fi password, so delete it when you are done.
      </div>
      {problem ? <div className="text-sm font-semibold text-red-500">{problem}</div> : null}
    </Card>
  )
}

function BoardToolsCard(): JSX.Element {
  const { boardConnected, toolSsid, toolPassword, toolBusy, toolMessage, busy, usbLogs, usbSupported, lastRun } =
    useValues(flasherLogic)
  const { connectBoard, disconnectBoard, setToolSsid, setToolPassword, applyToolWifi, restartBoard, runUpdate } =
    useActions(flasherLogic)
  return (
    <Card title="Board tools">
      <div className={mutedClass}>
        For a board that already runs FrameOS: see its log, change its Wi-Fi, or update its firmware without losing its
        settings and scenes.
      </div>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className={secondaryButtonClass}
          disabled={busy || !usbSupported}
          onClick={boardConnected ? disconnectBoard : connectBoard}
        >
          {boardConnected ? 'Disconnect' : 'Connect to a board'}
        </button>
        <button type="button" className={secondaryButtonClass} disabled={busy || !usbSupported} onClick={runUpdate}>
          Update firmware, keep settings
        </button>
        <button
          type="button"
          className={secondaryButtonClass}
          disabled={busy || !usbSupported || (!boardConnected && !lastRun)}
          onClick={restartBoard}
        >
          {toolBusy ? <Spinner /> : null}
          Restart
        </button>
      </div>
      <div className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
        <Field label="Wi-Fi network">
          <input
            className={inputClass}
            value={toolSsid}
            {...NOT_A_LOGIN}
            onChange={(event) => setToolSsid(event.target.value)}
          />
        </Field>
        <Field label="Password">
          <input
            className={inputClass}
            type="password"
            {...NOT_A_LOGIN}
            value={toolPassword}
            onChange={(event) => setToolPassword(event.target.value)}
          />
        </Field>
        <button
          type="button"
          className={secondaryButtonClass}
          disabled={busy || !usbSupported || !toolSsid.trim()}
          onClick={applyToolWifi}
        >
          Set Wi-Fi
        </button>
      </div>
      {toolMessage ? <div className="text-sm leading-6 text-[color:var(--tool-strong)]">{toolMessage}</div> : null}
      <div className="space-y-1">
        <div className="text-xs font-semibold uppercase tracking-wide text-[color:var(--tool-strong)]">USB log</div>
        <pre
          className="max-h-80 overflow-auto rounded-xl border p-3 text-xs leading-5"
          style={{
            background: 'var(--tool-terminal-bg)',
            borderColor: 'var(--tool-terminal-border)',
            color: '#e2e8f0',
          }}
          data-frame={FLASHER_FRAME_ID}
        >
          {usbLogs.length > 0
            ? usbLogs
                .slice(-400)
                .map((log) => log.line)
                .join('\n')
            : 'Nothing yet.'}
        </pre>
      </div>
    </Card>
  )
}

export function FlasherApp(): JSX.Element {
  const { mode, job, waitingForBridge, problem, usbSupported, usbBlockedHere } = useValues(flasherLogic)
  const dark = typeof document !== 'undefined' && document.documentElement.dataset.frameosTheme === 'dark'
  return (
    <div className={clsx('frame-tool-panel min-h-screen', dark && 'frameos-theme-dark')}>
      <main className="mx-auto max-w-3xl space-y-5 px-4 py-8">
        <header className="space-y-2">
          <div className="flex items-center gap-3">
            <img src={dark ? '/logo-dark.svg' : '/logo-light.svg'} alt="" className="h-8 w-8" />
            <h1 className="text-2xl font-semibold text-[color:var(--tool-strong)]">FrameOS flasher</h1>
          </div>
          <p className={mutedClass}>
            Install FrameOS on an ESP32 frame from this browser, over a USB cable. No account needed: set up a frame
            that runs by itself, or one for a FrameOS backend you host. Guide:{' '}
            <a className="underline" href="https://frameos.net/guide/flasher" target="_blank" rel="noreferrer">
              frameos.net/guide/flasher
            </a>
            .
          </p>
        </header>
        {!usbSupported ? (
          <Card>
            <div className="text-sm font-semibold text-red-500">
              {usbBlockedHere
                ? 'This page cannot use USB here. Open it in a tab of its own.'
                : 'This browser cannot talk to USB devices. Open this page in Chrome or Edge on a computer.'}
            </div>
          </Card>
        ) : null}
        {mode === 'bridge' && waitingForBridge ? (
          <Card>
            <div className="flex items-center gap-2 text-sm">
              <Spinner /> Waiting for the FrameOS page that opened this window…
            </div>
          </Card>
        ) : null}
        {problem && mode === 'bridge' ? (
          <Card>
            <div className="text-sm font-semibold text-red-500">{problem}</div>
          </Card>
        ) : null}
        {job ? <JobCard /> : mode === 'bridge' ? null : <StandaloneCard />}
        {!job && mode !== 'bridge' ? <SetupFileCard /> : null}
        <BoardToolsCard />
        <footer className="frame-tool-muted pb-8 text-xs leading-5">
          This page only installs official FrameOS releases, and checks each one’s signature in your browser first. Your
          settings and Wi-Fi password go straight to the board over the cable and are never uploaded. It counts visits
          and flashes without cookies and without anything that identifies you.{' '}
          <a className="underline" href="https://cloud.frameos.net/legal/privacy">
            Privacy
          </a>
          {' · '}
          <a className="underline" href="https://github.com/FrameOS/frameos">
            Source
          </a>
        </footer>
      </main>
    </div>
  )
}
