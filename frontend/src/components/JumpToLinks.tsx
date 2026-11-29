import type { MouseEvent } from 'react'
import { clsx } from 'clsx'
import { buttonColor } from './Button'

export interface JumpToLink {
  /** The `id` of the heading the link scrolls to. */
  id: string
  label: string
}

/**
 * "Jump to:" and a small button per section, at the top of a long page of
 * sections (a frame's settings, the global settings). Each is a real link to
 * `#id`, so it opens in a new tab or copies like one; a plain click is
 * handed to `onJump`, which scrolls the page's own scroller.
 */
export function JumpToLinks({
  links,
  onJump,
  className,
}: {
  links: readonly JumpToLink[]
  onJump: (id: string) => void
  className?: string
}): JSX.Element | null {
  if (links.length < 2) {
    return null
  }
  const handleClick = (event: MouseEvent<HTMLAnchorElement>, id: string): void => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return
    }
    event.preventDefault()
    onJump(id)
  }
  return (
    <nav aria-label="Jump to" className={clsx('flex flex-wrap items-center gap-1.5', className)} data-jump-to>
      <span className="frameos-muted mr-1 text-xs font-semibold">Jump to:</span>
      {links.map((link) => (
        <a
          key={link.id}
          href={`#${link.id}`}
          onClick={(event) => handleClick(event, link.id)}
          className={clsx(
            'frameos-button rounded-md px-2 py-0.5 text-xs font-medium no-underline focus:outline-none focus:ring-1',
            buttonColor('secondary')
          )}
        >
          {link.label}
        </a>
      ))}
    </nav>
  )
}
