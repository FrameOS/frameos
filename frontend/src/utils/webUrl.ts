/**
 * An address another server gave us, when it is a web page's: `null` for
 * anything else, `javascript:` above all, which runs in the page that is told
 * to go there. React refuses one in an `href`; `window.location` does not, so
 * an address from an answer goes through here before the page follows it.
 */
export function webUrl(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null
  }
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : null
  } catch {
    return null
  }
}
