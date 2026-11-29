import clsx from 'clsx'
import type { ReactElement } from 'react'
import { LinkIcon } from '@heroicons/react/24/outline'
import type { FrameScene } from '../../types'

/** What the tag says: the one scene that shows this one, or how many do. */
export function sceneLinkedLabel(parents: FrameScene[]): string {
  const [only] = parents
  if (parents.length === 1 && only) {
    return `In ${only.name || 'Untitled scene'}`
  }
  return `In ${parents.length} scenes`
}

export function sceneLinkedTitle(parents: FrameScene[]): string {
  const names = parents.map((parent) => parent.name || 'Untitled scene')
  return `Shown inside ${names.join(', ')}. Changes to this scene show there too.`
}

/**
 * The mark on a scene that other scenes show through a scene node (a split's
 * panels). The scene stays in every list in its own right; this says it is
 * also part of another one, and which.
 */
export function SceneLinkedTag({
  parents,
  className,
}: {
  parents: FrameScene[]
  className?: string
}): ReactElement | null {
  if (parents.length === 0) {
    return null
  }
  return (
    <span
      data-scene-linked-tag
      title={sceneLinkedTitle(parents)}
      className={clsx(
        'frameos-scene-linked-tag inline-flex min-w-0 max-w-full items-center gap-1 rounded-full border px-1.5 text-[10px] font-semibold leading-4 shadow-sm backdrop-blur-sm',
        className
      )}
    >
      <LinkIcon aria-hidden className="h-3 w-3 shrink-0" />
      <span className="truncate">{sceneLinkedLabel(parents)}</span>
    </span>
  )
}
