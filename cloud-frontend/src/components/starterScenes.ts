import type { TemplateType } from '../../../frontend/src/types'
import { keyFlagNamespace, templateAccessFlags, type SceneAccessFlag } from '../../../frontend/src/utils/sceneAccess'
import { knownSceneNeeds, type SceneNeed } from '../../../frontend/src/utils/sceneNeeds'
import { publisherBadgeKind } from '../../../frontend/src/utils/publisherBadge'
import { groupByStoreShelf, storeKindOf } from '../../../frontend/src/utils/storeCategories'

// "Scenes to start with" for a new cloud ESP32 (StarterScenePicker.tsx): what
// flash.frameos.net asks of a standalone frame, asked of the scene store. The
// picks are store scenes, by id; they ride the claim code (`scene_ids`,
// docs/cloud-frames.md "A3") and the cloud installs them as the frame
// enrolls, so they are its scenes like any other from the first minute.

/** Mirrors maxScenesPerFrame (cloud/apps/auth-web/src/lib/frame-scenes.ts). */
export const MAX_STARTER_SCENES = 250

export interface StarterScene {
  /** The store's scene id. */
  id: string
  title: string
  description: string
  category?: string
  needs: SceneNeed[]
  /** What its apps may do on the frame (utils/sceneAccess.ts): anybody's
   * scene is on this list, so the row says it before a tick. */
  access: SceneAccessFlag[]
  picture: string | null
  href: string | null
  /** Published by somebody FrameOS vouches for (publisherBadge.ts). */
  trusted: boolean
}

/** The store's scenes an ESP32 can start with: no layout (it shows nothing of
 * its own), nothing that needs a Raspberry Pi, nothing the cloud refuses to
 * push, and nothing that waits for a key the owner has yet to give it. */
export function starterScenesOf(templates: readonly TemplateType[]): StarterScene[] {
  const scenes: StarterScene[] = []
  for (const template of templates) {
    const needs = knownSceneNeeds(template.needs)
    const flags = template.flags ?? []
    if (
      !template.sceneId ||
      storeKindOf(template) === 'layout' ||
      needs.includes('linux') ||
      needs.includes('video') ||
      flags.includes('shell') ||
      flags.some((flag) => keyFlagNamespace(flag) !== null)
    ) {
      continue
    }
    scenes.push({
      id: template.sceneId,
      title: template.name,
      description: template.description ?? '',
      ...(template.category ? { category: template.category } : {}),
      needs,
      access: templateAccessFlags(template),
      picture: typeof template.image === 'string' ? template.image : null,
      href: template.url ?? null,
      trusted: publisherBadgeKind(template.authorBadge) !== null,
    })
  }
  return scenes
}

// The same few as the flasher's "A few to start" (flasher/standalone.ts), by
// their store names: the first is what the frame shows first.
export const STARTER_TITLES = ['Ticking clock', 'Weather']
export const STARTER_TOUCH_TITLES = ['Scene store', 'Files', 'Calculator', 'To-do']
export const STARTER_KEYS_TITLES = ['Word clock', 'Year progress / memento mori']

/** The scenes ticked to start with. Anybody can publish a scene called Weather:
 * of two the one by a publisher with a badge, else the one the store lists
 * first. */
export function starterPicks(scenes: readonly StarterScene[], touch: boolean): string[] {
  return [...STARTER_TITLES, ...(touch ? STARTER_TOUCH_TITLES : STARTER_KEYS_TITLES)].flatMap((title) => {
    const named = scenes.filter((scene) => scene.title === title)
    const scene = named.find((candidate) => candidate.trusted) ?? named[0]
    return scene ? [scene.id] : []
  })
}

export interface StarterSceneShelf {
  title: string
  scenes: StarterScene[]
}

/** The list by the store's shelves, a search applied, the picked ones nowhere else. */
export function starterShelves(scenes: readonly StarterScene[], query: string): StarterSceneShelf[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const shown = scenes.filter((scene) => {
    const text = `${scene.title} ${scene.description}`.toLowerCase()
    return words.every((word) => text.includes(word))
  })
  return groupByStoreShelf(shown).map(({ shelf, templates }) => ({ title: shelf.title, scenes: templates }))
}

/** The picks with one ticked or unticked: in the order they were picked, and no more than a frame holds. */
export function togglePick(picked: readonly string[], id: string): string[] {
  if (picked.includes(id)) {
    return picked.filter((entry) => entry !== id)
  }
  return picked.length < MAX_STARTER_SCENES ? [...picked, id] : [...picked]
}

/** The store's listing for the release the flasher writes ("v2026.12.2"): each
 * scene at the newest version it runs, and none with no such version. */
export function starterListingUrl(release: string | null | undefined): string {
  const version = /^v?(\d+\.\d+\.\d+)$/.exec((release ?? '').trim())?.[1]
  return version ? `/api/store/${version}/repository.json` : '/api/store/repository.json'
}
