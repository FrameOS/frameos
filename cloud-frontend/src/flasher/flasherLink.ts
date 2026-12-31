// The form's choices in the page's address (cloud/docs/flasher.md "The choices
// in the address"): flash.frameos.net/#board=xteink_x4_pro&name=Kitchen. Only
// what was changed from what the page starts with is there, a field each, so a
// board picked by itself is `#board=…` alone. After the #, it never reaches a
// server. The Wi-Fi is never among them: a link gets passed on.

/** What a link says; a field it does not name is as the page starts it. */
export interface FlasherLink {
  /** A hardware preset, `custom`, or "" for none. */
  board?: string
  /** The panel's console key, where the board takes a choice of one. */
  panel?: string
  pins?: string
  name?: string
  timeZone?: string
  /** The set of scenes picked ("Everything"). */
  preset?: string
  /** The scenes ticked by hand instead, by sample name; the Scene store is not said. */
  scenes?: string[]
  /** The layouts ticked, by sample name. */
  layouts?: string[]
  /** The default layout, "" for none. */
  layout?: string
  /** Added to the FrameOS Cloud account signed in to: "1", or "0" for a frame
   * with no account. Only once the person said so; nothing of the account. */
  cloud?: string
}

// A name in the address for each field, in the order they are written.
const FIELDS: [keyof FlasherLink, string][] = [
  ['board', 'board'],
  ['panel', 'panel'],
  ['pins', 'pins'],
  ['name', 'name'],
  ['timeZone', 'timezone'],
  ['preset', 'preset'],
  ['scenes', 'scenes'],
  ['layouts', 'layouts'],
  ['layout', 'layout'],
  ['cloud', 'cloud'],
]

const LISTS: readonly string[] = ['scenes', 'layouts']

/** Percent-encoded as a form is (it takes any text), a slash left readable. */
function encode(value: string): string {
  return new URLSearchParams([['', value]]).toString().slice(1).replace(/%2F/g, '/')
}

function decode(value: string): string {
  return new URLSearchParams(`v=${value}`).get('v') ?? ''
}

/** The part after the #, "" when nothing is said. */
export function flasherLinkHash(link: FlasherLink): string {
  return FIELDS.flatMap(([field, name]) => {
    const value = link[field]
    if (value === undefined) {
      return []
    }
    // The commas between a list's entries stand as they are; one inside a name is encoded.
    return [`${name}=${Array.isArray(value) ? value.map(encode).join(',') : encode(value)}`]
  }).join('&')
}

/** What a location's hash says, with or without its #. Its values are anyone's
 * text: the logic checks each against what the page offers. */
export function parseFlasherLink(hash: string): FlasherLink {
  const link: Record<string, string | string[]> = {}
  for (const part of hash.replace(/^#/, '').split('&')) {
    const at = part.indexOf('=')
    const field = FIELDS.find(([, name]) => name === part.slice(0, Math.max(at, 0)))?.[0]
    if (!field) {
      continue
    }
    const value = part.slice(at + 1)
    link[field] = LISTS.includes(field) ? value.split(',').map(decode).filter(Boolean) : decode(value)
  }
  return link as FlasherLink
}
