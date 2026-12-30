import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReactElement } from 'react'

import { cloudStoreRepository } from '../../../frontend/src/utils/cloudStoreRepository'
import { SceneChecklist } from './SceneChecklist'
import {
  MAX_STARTER_SCENES,
  starterListingUrl,
  starterPicks,
  starterScenesOf,
  starterShelves,
  togglePick,
  type StarterScene,
} from './starterScenes'

const pillClass = (on: boolean): string =>
  `rounded-full border px-3 py-1.5 text-xs font-semibold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 disabled:opacity-50 ${
    on ? 'border-blue-500 bg-blue-500 text-white' : 'frameos-inset frameos-strong'
  }`

type Choice = 'starter' | 'none' | 'own'

// "Scenes to start with", in the cloud's ESP32 flasher: the choice
// flash.frameos.net gives a standalone frame. Plain state, like the flasher
// around it; what can be picked is starterScenes.ts's.
export function StarterScenePicker({
  touch,
  release,
  disabled,
  onChange,
}: {
  /** The board takes taps: another few to start with. */
  touch: boolean
  /** The release about to be written; undefined while it is being looked up. */
  release: string | null | undefined
  disabled: boolean
  /** The picked store scenes' ids, in the order the frame gets them. */
  onChange: (sceneIds: string[]) => void
}): ReactElement | null {
  const [scenes, setScenes] = useState<StarterScene[] | null>(null)
  const [choice, setChoice] = useState<Choice>('starter')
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

  const starter = useMemo(() => starterPicks(scenes ?? [], touch), [scenes, touch])
  const picked = choice === 'starter' ? starter : choice === 'none' ? [] : own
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
            ['starter', 'A few to start'],
            ['own', 'Let me pick'],
            ['none', 'None'],
          ] as const
        ).map(([value, label]) => (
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
              setChoice(value)
            }}
          >
            {label}
          </button>
        ))}
      </div>
      <p className="frameos-muted text-xs">
        {titles.length === 0
          ? 'The frame starts empty. Add scenes to it from here later.'
          : choice === 'own'
          ? `${titles.length} of ${MAX_STARTER_SCENES} picked. The frame gets them as it links to your account.`
          : `${titles.join(', ')}. The frame gets them as it links to your account.`}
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
              pickable: [],
              picked: 'none',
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
          />
        </>
      ) : null}
    </div>
  )
}
