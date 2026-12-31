import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReactElement } from 'react'

import { cloudStoreRepository } from '../../../frontend/src/utils/cloudStoreRepository'
import type { FlasherSample } from '../flasher/sampleCatalog'
import { FLASHER_SAMPLES_URL, withGroupPicked } from '../flasher/sampleList'
import type { ScenePresetKey } from '../flasher/scenePresets'
import { SceneChecklist } from './SceneChecklist'
import { defaultStarterPreset, starterPresets } from './starterPresets'
import {
  MAX_STARTER_SCENES,
  starterListingUrl,
  starterScenesOf,
  starterShelves,
  togglePick,
  type StarterScene,
} from './starterScenes'

const pillClass = (on: boolean): string =>
  `rounded-full border px-3 py-1.5 text-xs font-semibold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 disabled:opacity-50 ${
    on ? 'border-blue-500 bg-blue-500 text-white' : 'frameos-inset frameos-strong'
  }`

/** A set of the board's, the list ticked by hand, or nothing. */
type Choice = ScenePresetKey | 'none' | 'own'

// "Scenes to start with", in the cloud's ESP32 flasher: the choice
// flash.frameos.net gives a standalone frame, its sets among them ("Best for
// Sticky", starterPresets.ts). Plain state, like the flasher around it; what
// can be picked is starterScenes.ts's.
export function StarterScenePicker({
  board = '',
  touch,
  release,
  disabled,
  onChange,
}: {
  /** The hardware preset picked, whose own set comes first; "" for none. */
  board?: string
  /** The board takes taps: another few to start with. */
  touch: boolean
  /** The release about to be written; undefined while it is being looked up. */
  release: string | null | undefined
  disabled: boolean
  /** The picked store scenes' ids, in the order the frame gets them. */
  onChange: (sceneIds: string[]) => void
}): ReactElement | null {
  const [scenes, setScenes] = useState<StarterScene[] | null>(null)
  // The flasher's samples, which its sets are lists of; without them only
  // "A few to start" is offered.
  const [samples, setSamples] = useState<FlasherSample[] | null>(null)
  // Null until one is pressed: the board's own set, which follows the board.
  const [chosen, setChosen] = useState<Choice | null>(null)
  const [own, setOwn] = useState<string[]>([])
  const [query, setQuery] = useState('')
  const changed = useRef(onChange)
  changed.current = onChange

  useEffect(() => {
    if (release === undefined) {
      return
    }
    let cancelled = false
    const url = starterListingUrl(release)
    fetch(url)
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
      .then((listing: Parameters<typeof cloudStoreRepository>[2]) => {
        if (!cancelled) {
          setScenes(starterScenesOf(cloudStoreRepository('starter', url, listing).templates ?? []))
        }
      })
      .catch(() => {
        // No list, no picker: the frame starts empty, as it always could.
      })
    return () => {
      cancelled = true
    }
  }, [release])

  // Asked for once there is a list to pick from: without one there is no picker.
  const listed = scenes !== null && scenes.length > 0
  useEffect(() => {
    if (!listed) {
      return
    }
    let cancelled = false
    fetch(`${FLASHER_SAMPLES_URL}index.json`)
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
      .then((index: { samples?: unknown }) => {
        if (!cancelled && Array.isArray(index?.samples)) {
          setSamples(index.samples as FlasherSample[])
        }
      })
      .catch(() => {
        // No sets but the few.
      })
    return () => {
      cancelled = true
    }
  }, [listed])

  const presets = useMemo(() => starterPresets(board, touch, samples, scenes ?? []), [board, touch, samples, scenes])
  // A set pressed stays on a board that has it; another board's own does not.
  const choice: Choice =
    chosen === 'own' || chosen === 'none' || presets.some((preset) => preset.key === chosen)
      ? (chosen as Choice)
      : defaultStarterPreset(board, presets)
  const preset = presets.find((option) => option.key === choice) ?? null
  const picked = choice === 'none' ? [] : choice === 'own' ? own : (preset?.ids ?? [])
  const key = picked.join(' ')
  useEffect(() => changed.current(picked), [key])

  if (!scenes || scenes.length === 0) {
    return null
  }
  const full = picked.length >= MAX_STARTER_SCENES
  const titles = picked.flatMap((id) => scenes.find((scene) => scene.id === id)?.title ?? [])
  return (
    <div className="space-y-2" data-testid="starter-scenes">
      <div className="frameos-strong text-sm font-semibold">Scenes to start with</div>
      <div className="flex flex-wrap gap-2" role="group" aria-label="Scenes to start with">
        {(
          [
            ...presets.map((option) => [option.key, option.label, option.ids.length] as const),
            ['own', 'Let me pick', null] as const,
            ['none', 'None', null] as const,
          ] as const
        ).map(([value, label, count]) => (
          <button
            key={value}
            type="button"
            aria-pressed={choice === value}
            className={pillClass(choice === value)}
            disabled={disabled}
            onClick={() => {
              if (value === 'own' && choice !== 'own') {
                // From what is ticked now: "a few, and this one".
                setOwn(picked)
              }
              setChosen(value)
            }}
          >
            {label}
            {/* How many a set ticks, as the flasher says it; the few are named below. */}
            {count !== null && value !== 'starter' ? (
              <span className="font-normal tabular-nums opacity-70"> {count}</span>
            ) : null}
          </button>
        ))}
      </div>
      <p className="frameos-muted text-xs">
        {titles.length === 0
          ? 'The frame starts empty. Add scenes to it from here later.'
          : choice === 'own'
          ? `${titles.length} of ${MAX_STARTER_SCENES} picked. The frame gets them as it links to your account.`
          : choice === 'starter' || !preset
          ? `${titles.join(', ')}. The frame gets them as it links to your account.`
          : `${preset.description} ${titles.length} scene${
              titles.length === 1 ? '' : 's'
            } from the Scene store: the frame gets them as it links to your account.`}
      </p>
      {choice === 'own' ? (
        <>
          <input
            type="search"
            aria-label="Search the scenes"
            className="frameos-control block w-full rounded-lg border px-2.5 py-1.5 text-sm focus:border-blue-500 focus:ring-blue-500 disabled:opacity-50"
            disabled={disabled}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={`Search ${scenes.length} scenes`}
            value={query}
          />
          <SceneChecklist
            disabled={disabled}
            groups={starterShelves(scenes, query).map((shelf) => ({
              title: shelf.title,
              // The box before a shelf ticks every scene of it shown (a
              // search narrows it), as on flash.frameos.net.
              pickable: shelf.scenes.map((scene) => scene.id),
              picked: shelf.scenes.every((scene) => picked.includes(scene.id))
                ? 'all'
                : shelf.scenes.some((scene) => picked.includes(scene.id))
                ? 'some'
                : 'none',
              rows: shelf.scenes.map((scene) => ({
                key: scene.id,
                title: scene.title,
                description: scene.description,
                needs: scene.needs,
                access: scene.access,
                picture: scene.picture,
                href: scene.href,
                picked: picked.includes(scene.id),
                disabled: full && !picked.includes(scene.id),
              })),
            }))}
            onToggle={(id) => setOwn(togglePick(own, id))}
            // No more than a frame holds: a shelf that does not fit is ticked as far as it does.
            onToggleGroup={(ids, on) => setOwn(withGroupPicked(own, ids, on).slice(0, MAX_STARTER_SCENES))}
          />
        </>
      ) : null}
    </div>
  )
}
