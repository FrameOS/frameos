import type { TemplateType } from '../types'
import { publisherBadgeKind } from '../utils/publisherBadge'
import { PublisherBadge } from './PublisherBadge'

/** "by <name>" of a store scene: the name a link to the publisher's page, their mark beside it. */
export function PublisherName({
  template,
}: {
  template: Pick<TemplateType, 'author' | 'authorUrl' | 'authorBadge'>
}): JSX.Element {
  const badge = publisherBadgeKind(template.authorBadge)
  // The store's own page, or nothing: the index is another server's on a
  // self-hosted backend.
  const href = template.authorUrl && /^(https?:\/\/|\/publishers\/)/.test(template.authorUrl) ? template.authorUrl : null
  return (
    <span>
      by{' '}
      {href ? (
        <a
          href={href}
          className="font-medium hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
          title={`Everything ${template.author} published`}
          {...(href.startsWith('http') ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
        >
          {template.author}
        </a>
      ) : (
        template.author
      )}
      {badge ? (
        <>
          {' '}
          <PublisherBadge kind={badge} />
        </>
      ) : null}
    </span>
  )
}
