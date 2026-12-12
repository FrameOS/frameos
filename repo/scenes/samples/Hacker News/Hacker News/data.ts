// Fetching, straight from the frame: the HN API for the ranked lists and the
// order of a thread, Algolia's HN search for the stories of a page in one
// request and a whole comment tree in another. Every answer is cut down to
// what the reader draws before it is kept.
import {
  ALGOLIA,
  FIREBASE,
  PER_PAGE,
  algoliaByDateUrl,
  algoliaStoriesUrl,
  flattenThread,
  orderStories,
  pageIds,
  storyFromItem,
} from './hn'
import type { Comment, Story } from './hn'

export interface ListData {
  key: string
  at: number
  pages: number
  stories: Story[]
}

export interface ThreadData {
  id: number
  at: number
  story: Story
  text: string
  comments: Comment[]
  // The comments not loaded: a thread too big to fetch whole on this frame
  // comes a few top-level subtrees at a time (`kids`, from `next`).
  kids: number[]
  next: number
  cut: boolean
}

export interface UserData {
  id: string
  at: number
  karma: number
  created: number
  about: string
}

const json = (url: string): any => frameos.fetchJson(url)

const nowSeconds = () => Math.floor(Date.now() / 1000)

export function fetchList(sectionId: string, page: number, perPage = PER_PAGE): ListData {
  const key = `${sectionId}:${page}:${perPage}`
  if (sectionId === 'new' || sectionId === 'jobs') {
    const answer = json(algoliaByDateUrl(sectionId === 'jobs' ? 'job' : 'story', page, perPage))
    if (!answer || !Array.isArray(answer.hits)) throw new Error('Hacker News did not answer')
    const { stories } = orderStories(
      answer.hits.map((hit: any) => Number(hit.objectID)),
      answer.hits,
    )
    return { key, at: nowSeconds(), pages: Math.min(Number(answer.nbPages) || 1, 10), stories: stories.filter(Boolean) as Story[] }
  }
  const ids = json(`${FIREBASE}/${sectionId}stories.json`)
  if (!Array.isArray(ids)) throw new Error('Hacker News did not answer')
  const wanted = pageIds(ids, page, perPage)
  const pages = Math.max(1, Math.ceil(ids.length / perPage))
  if (!wanted.length) return { key, at: nowSeconds(), pages, stories: [] }
  const answer = json(algoliaStoriesUrl(wanted))
  const { stories, missing } = orderStories(wanted, answer && answer.hits)
  // Stories Algolia does not have yet (minutes old) or never indexes (a job
  // ad on the front page) come one by one from the HN API, a few at most.
  for (const id of missing.slice(0, 8)) {
    const story = storyFromItem(json(`${FIREBASE}/item/${id}.json`))
    if (story) stories[wanted.indexOf(id)] = story
  }
  return { key, at: nowSeconds(), pages, stories: stories.filter(Boolean) as Story[] }
}

export interface ThreadLimitsOnFrame {
  maxComments: number
  maxChars: number
  // The most comments one request may hold on this frame (a whole tree is
  // parsed at once): more than that, and the thread comes in subtrees.
  wholeUpTo: number
}

export function fetchThread(id: number, limits: ThreadLimitsOnFrame, from = 0): ThreadData {
  // The story and its top-level comments in HN's order (Algolia's are by age).
  const item = json(`${FIREBASE}/item/${id}.json`)
  let story = storyFromItem(item)
  const kids: number[] = item && Array.isArray(item.kids) ? item.kids.map(Number) : []
  let text = item && item.text ? String(item.text) : ''
  const comments: Comment[] = []
  let cut = false
  let next = kids.length
  if (!story || story.comments <= limits.wholeUpTo) {
    const tree = json(`${ALGOLIA}/items/${id}`)
    if (!tree && !story) throw new Error('Hacker News did not answer')
    if (tree) {
      if (!story) {
        story = {
          id,
          title: String(tree.title || ''),
          url: tree.url ? String(tree.url) : '',
          by: tree.author ? String(tree.author) : '',
          score: Number(tree.points) || 0,
          comments: 0,
          time: Number(tree.created_at_i) || 0,
          kind: tree.type === 'job' ? 'job' : 'story',
        }
        text = tree.text ? String(tree.text) : ''
      }
      cut = flattenThread(tree, kids, limits, comments).cut
      if (!story.comments) story.comments = comments.length
    }
  } else {
    // A big thread: one top-level comment's subtree a request, until the
    // page's share is in.
    next = from
    for (let requests = 0; next < kids.length && requests < 12 && comments.length < limits.maxComments; requests++) {
      const tree = json(`${ALGOLIA}/items/${kids[next]}`)
      next++
      if (tree) flattenThread({ children: [tree] }, null, limits, comments)
    }
    cut = next < kids.length
  }
  return { id, at: nowSeconds(), story: story as Story, text, comments, kids: cut ? kids : [], next, cut }
}

export function fetchUser(id: string): UserData {
  const name = encodeURIComponent(id)
  const user = json(`${ALGOLIA}/users/${name}`)
  if (!user || !user.username) throw new Error(`No such user: ${id}`)
  // The HN API's whole user lists every submission; only this one number of it.
  const created = json(`${FIREBASE}/user/${name}/created.json`)
  return {
    id: String(user.username),
    at: nowSeconds(),
    karma: Number(user.karma) || 0,
    created: Number(created) || 0,
    about: user.about ? String(user.about) : '',
  }
}
