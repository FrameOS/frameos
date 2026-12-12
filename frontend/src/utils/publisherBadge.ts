// The marks a scene publisher can wear beside their name in the store. An
// operator gives one (the cloud's /admin/scenes); nobody can ask for or type
// one. Every place that names a publisher reads this table: the store's tiles,
// a scene's page, the publisher's own. A new kind (a company's, say) is a row
// here: the column is text (accounts.publisher_badge) and what is not a key of
// this table is no badge.
//
// Deliberately import-free: the cloud's server routes read it too.

export const publisherBadges = {
  frameos: { label: 'FrameOS', title: 'The FrameOS project itself' },
  staff: { label: 'FrameOS staff', title: 'Works on FrameOS' },
  verified: { label: 'Verified', title: 'FrameOS knows who this publisher is' },
} as const

export type PublisherBadgeKind = keyof typeof publisherBadges

export function publisherBadgeKind(value: unknown): PublisherBadgeKind | null {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(publisherBadges, value)
    ? (value as PublisherBadgeKind)
    : null
}

/** The badge an account wears: none unless it is verified, plain "verified" where nothing else is said. */
export function accountPublisherBadge(account: {
  publisherBadge: string | null
  verifiedPublisherAt: Date | string | null
}): PublisherBadgeKind | null {
  return account.verifiedPublisherAt ? (publisherBadgeKind(account.publisherBadge) ?? 'verified') : null
}
