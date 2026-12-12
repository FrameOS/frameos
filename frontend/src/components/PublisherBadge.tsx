import type { ReactElement } from 'react'
import { publisherBadges, type PublisherBadgeKind } from '../utils/publisherBadge'

// Heroicons' solid check badge, inline: the cloud's store pages draw it too.
const CHECK_BADGE =
  'M8.603 3.799A4.49 4.49 0 0 1 12 2.25c1.357 0 2.573.6 3.397 1.549a4.49 4.49 0 0 1 3.498 1.307 4.491 4.491 0 0 1 1.307 3.497A4.49 4.49 0 0 1 21.75 12a4.49 4.49 0 0 1-1.549 3.397 4.491 4.491 0 0 1-1.307 3.497 4.491 4.491 0 0 1-3.497 1.307A4.49 4.49 0 0 1 12 21.75a4.49 4.49 0 0 1-3.397-1.549 4.49 4.49 0 0 1-3.498-1.306 4.491 4.491 0 0 1-1.307-3.498A4.49 4.49 0 0 1 2.25 12c0-1.357.6-2.573 1.549-3.397a4.49 4.49 0 0 1 1.307-3.497 4.49 4.49 0 0 1 3.497-1.307Zm7.007 6.387a.75.75 0 1 0-1.22-.872l-3.236 4.53L9.53 12.22a.75.75 0 0 0-1.06 1.06l2.25 2.25a.75.75 0 0 0 1.14-.094l3.75-5.25Z'

const colors: Record<PublisherBadgeKind, string> = {
  frameos: '#1c7c66',
  staff: '#1c7c66',
  verified: '#2563eb',
}

/** A publisher's mark (utils/publisherBadge.ts): the check alone beside a name, with its words when `label`. */
export function PublisherBadge({ kind, label = false }: { kind: PublisherBadgeKind; label?: boolean }): ReactElement {
  const badge = publisherBadges[kind]
  const mark = (
    <svg
      viewBox="0 0 24 24"
      width="1.2em"
      height="1.2em"
      fill={colors[kind]}
      role={label ? undefined : 'img'}
      aria-hidden={label || undefined}
      aria-label={label ? undefined : badge.label}
      style={{ display: 'inline-block', verticalAlign: '-0.25em', flexShrink: 0 }}
    >
      {label ? null : <title>{`${badge.label}: ${badge.title}`}</title>}
      <path d={CHECK_BADGE} />
    </svg>
  )
  return label ? (
    <span
      title={badge.title}
      style={{ color: colors[kind], display: 'inline-flex', alignItems: 'center', gap: '0.25em', whiteSpace: 'nowrap' }}
    >
      {mark}
      {badge.label}
    </span>
  ) : (
    mark
  )
}
