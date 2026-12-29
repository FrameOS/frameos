import clsx from 'clsx'
import type { ReactElement, ReactNode } from 'react'

import { SceneAccessTags } from '../../../frontend/src/scenes/frame/panels/Scenes/SceneAccessTags'
import type { SceneAccessFlag } from '../../../frontend/src/utils/sceneAccess'
import { sceneNeedLabel, type SceneNeed } from '../../../frontend/src/utils/sceneNeeds'

// The list of scenes to tick, by category, each with its picture and its
// store page: what a standalone frame starts with on flash.frameos.net
// (flasher/FlasherApp.tsx) and what a new cloud frame starts with
// (StarterScenePicker.tsx). It shows what it is given; who holds the picks
// decides what a tick does.

export interface SceneChecklistRow {
  /** What a tick names. */
  key: string
  title: string
  description: string
  /** What it needs of a frame (utils/sceneNeeds.ts). */
  needs: readonly SceneNeed[]
  /** What it may do on the frame, as tags. Absent: FrameOS's own samples. */
  access?: SceneAccessFlag[]
  picture: string | null
  /** Its store page, opened in a new tab. */
  href: string | null
  picked: boolean
  /** Always in, or no room for it: the box cannot be changed. */
  disabled?: boolean
  /** At the end of the row (its size, say). */
  aside?: ReactNode
}

export interface SceneChecklistGroup {
  title: string
  rows: SceneChecklistRow[]
  /** The rows the box before the heading picks. */
  pickable: string[]
  picked: 'all' | 'some' | 'none'
}

// The needs a row shows: what decides where a scene fits.
const SHOWN_NEEDS = ['fast', 'touch', 'keys'] as const

export function SceneChecklist({
  groups,
  onToggle,
  onToggleGroup,
  disabled = false,
}: {
  groups: readonly SceneChecklistGroup[]
  onToggle: (key: string) => void
  /** Absent: no box before a heading. */
  onToggleGroup?: (keys: string[], on: boolean) => void
  disabled?: boolean
}): ReactElement {
  return (
    <div className="frameos-inset max-h-[28rem] space-y-4 overflow-y-auto rounded-xl border p-3">
      {groups.length === 0 ? <div className="frameos-muted text-sm">No scenes match your search.</div> : null}
      {groups.map((group) => (
        <section key={group.title} className="space-y-1.5">
          <h3 className="text-xs frameos-strong font-semibold uppercase tracking-wide">
            {onToggleGroup ? (
              // Ticks every scene of the category shown (a search narrows it).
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
                  disabled={disabled || group.pickable.length === 0}
                  onChange={() => onToggleGroup(group.pickable, group.picked !== 'all')}
                />
                {group.title}
              </label>
            ) : (
              <span className="px-1">{group.title}</span>
            )}
          </h3>
          {group.rows.map((row) => {
            const picture = row.picture ? (
              <img src={row.picture} alt="" loading="lazy" className="h-full w-full object-cover" />
            ) : null
            return (
              <label
                key={row.key}
                className={clsx(
                  'flex items-start gap-2 rounded-lg px-1 py-1 text-sm',
                  row.disabled ? 'cursor-default' : 'cursor-pointer'
                )}
              >
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={row.picked}
                  disabled={disabled || row.disabled}
                  onChange={() => onToggle(row.key)}
                />
                {row.href ? (
                  // A link inside the label opens the store page and leaves the box as it is.
                  <a
                    href={row.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    title={`${row.title} on the Scene store`}
                    className="mt-0.5 block h-12 w-16 shrink-0 overflow-hidden rounded-md border border-slate-500/20 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
                  >
                    {picture}
                  </a>
                ) : picture ? (
                  <span className="mt-0.5 block h-12 w-16 shrink-0 overflow-hidden rounded-md border border-slate-500/20">
                    {picture}
                  </span>
                ) : (
                  <span className="mt-0.5 block h-12 w-16 shrink-0" aria-hidden />
                )}
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-baseline gap-x-2">
                    <span className="frameos-strong font-semibold">{row.title}</span>
                    {SHOWN_NEEDS.filter((need) => row.needs.includes(need)).map((need) => (
                      <span key={need} className="frameos-muted text-[11px]">
                        {sceneNeedLabel(need)}
                      </span>
                    ))}
                  </span>
                  <span className="frameos-muted line-clamp-2 block text-xs leading-5">{row.description}</span>
                  {row.access ? <SceneAccessTags flags={row.access} className="mt-0.5" /> : null}
                </span>
                {row.aside ? (
                  <span className="frameos-muted shrink-0 text-xs tabular-nums">{row.aside}</span>
                ) : null}
              </label>
            )
          })}
        </section>
      ))}
    </div>
  )
}
