// The day's events from Wikipedia's "On this day" feed, and the words the
// scene says in each of its languages.
//
// The feed's "selected" events are the ones a language's Wikipedia shows on
// its main page: five to twenty a day, from 35 KB (German) to 170 KB
// (English) of JSON, read once a day. Only what the scene shows is kept:
// each event's year, its text and its picture's small thumbnail.

// A thumbnail: its address and size, and the width of the picture it is made from.
export type Thumb = { src: string; w: number; h: number; ow: number }
export type Happening = { year: number; text: string; thumb: Thumb | null }

export const LANGUAGES = ['en', 'de', 'fr', 'es', 'it', 'pt', 'sv', 'ru']

// Wikipedia's API asks every client to say who it is: a User-Agent with a
// way to reach its makers (Api-User-Agent where a browser keeps its own).
const UA = 'FrameOS On this day (https://github.com/FrameOS/frameos)'
export const HEADERS = { 'User-Agent': UA, 'Api-User-Agent': UA, Accept: 'application/json' }

// At most this many events of a day are kept (a language without selected
// events gives all of the day's instead, a hundred or more).
const MOST = 24

const pad = (n: number) => String(n).padStart(2, '0')

/** "2026-11-28" for a moment, in the frame's time zone. */
export const dayOf = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

// An event's text as it reads on a frame: soft hyphens and doubled spaces
// gone, a capital letter in front (the French and Russian feeds start in
// lower case).
function tidy(text: string): string {
  const t = String(text || '').replace(/­/g, '').replace(/\s+/g, ' ').trim()
  return t ? t[0].toUpperCase() + t.slice(1) : ''
}

/** The events of a feed answer, newest first as the feed has them. */
export function fromFeed(json: any): Happening[] {
  const list = Array.isArray(json?.selected) && json.selected.length ? json.selected : Array.isArray(json?.events) ? json.events : []
  const all: Happening[] = []
  for (const e of list) {
    const year = Number(e?.year)
    const text = tidy(e?.text)
    if (!Number.isFinite(year) || !text) continue
    const page = (Array.isArray(e.pages) ? e.pages : []).find((p: any) => p && p.thumbnail && typeof p.thumbnail.source === 'string')
    const t = page ? page.thumbnail : null
    all.push({
      year,
      text,
      // The thumbnail as the feed gives it (330 px wide), its tracking query left off.
      thumb: t
        ? { src: String(t.source).split('?')[0], w: Number(t.width) || 0, h: Number(t.height) || 0, ow: Number(page.originalimage?.width) || 0 }
        : null,
    })
  }
  if (all.length <= MOST) return all
  // A long list: as many as are kept, spread over it.
  return Array.from({ length: MOST }, (_, i) => all[Math.floor((i * all.length) / MOST)])
}

/** The day's events in a language, or an error that says why there are none. */
export function fetchDay(lang: string, date: string, embedded: boolean): Happening[] {
  const [, mm, dd] = date.split('-')
  const base = `https://${lang}.wikipedia.org/api/rest_v1/feed/onthisday`
  const get = (kind: string) => {
    const r = frameos.httpRequest(`${base}/${kind}/${mm}/${dd}`, { headers: HEADERS, timeoutMs: 30000 })
    if (!r.status) throw new Error(`Wikipedia did not answer${r.error ? `: ${r.error}` : ''}`)
    if (r.status === 429) throw new Error('Wikipedia says too many requests')
    if (r.status === 404) throw new Error(`${lang}.wikipedia.org has no "on this day" feed`)
    if (r.status >= 400) throw new Error(`Wikipedia answered HTTP ${r.status}`)
    try {
      return JSON.parse(r.body || '')
    } catch (e) {
      throw new Error('Wikipedia sent something that is not JSON')
    }
  }
  let events = fromFeed(get('selected'))
  // Some days a language picks none (Spanish, often): all of the day's
  // events instead, which is too much JSON for an ESP32.
  if (events.length === 0 && !embedded) events = fromFeed(get('events'))
  if (events.length === 0) throw new Error(`${lang}.wikipedia.org picked no events for this day`)
  return events
}

// ------------------------------------------------------------ words

type Words = {
  title: string
  months: string[]
  date: (day: number, month: string) => string
  ago: (n: number) => string
  thisYear: string
  bc: string
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many)

export const WORDS: Record<string, Words> = {
  en: {
    title: 'On this day',
    months: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'],
    date: (d, m) => `${m} ${d}`,
    ago: (n) => `${n} ${plural(n, 'year', 'years')} ago`,
    thisYear: 'This year',
    bc: 'BC',
  },
  de: {
    title: 'An diesem Tag',
    months: ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'],
    date: (d, m) => `${d}. ${m}`,
    ago: (n) => `vor ${n} ${plural(n, 'Jahr', 'Jahren')}`,
    thisYear: 'Dieses Jahr',
    bc: 'v. Chr.',
  },
  fr: {
    title: 'Ce jour-là',
    months: ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'],
    date: (d, m) => `${d === 1 ? '1er' : d} ${m}`,
    ago: (n) => `il y a ${n} ${plural(n, 'an', 'ans')}`,
    thisYear: 'Cette année',
    bc: 'av. J.-C.',
  },
  es: {
    title: 'Un día como hoy',
    months: ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'],
    date: (d, m) => `${d} de ${m}`,
    ago: (n) => `hace ${n} ${plural(n, 'año', 'años')}`,
    thisYear: 'Este año',
    bc: 'a. C.',
  },
  it: {
    title: 'Accadde oggi',
    months: ['gennaio', 'febbraio', 'marzo', 'aprile', 'maggio', 'giugno', 'luglio', 'agosto', 'settembre', 'ottobre', 'novembre', 'dicembre'],
    date: (d, m) => `${d === 1 ? '1º' : d} ${m}`,
    ago: (n) => `${n} ${plural(n, 'anno', 'anni')} fa`,
    thisYear: "Quest'anno",
    bc: 'a.C.',
  },
  pt: {
    title: 'Neste dia',
    months: ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'],
    date: (d, m) => `${d} de ${m}`,
    ago: (n) => `há ${n} ${plural(n, 'ano', 'anos')}`,
    thisYear: 'Este ano',
    bc: 'a.C.',
  },
  sv: {
    title: 'Denna dag',
    months: ['januari', 'februari', 'mars', 'april', 'maj', 'juni', 'juli', 'augusti', 'september', 'oktober', 'november', 'december'],
    date: (d, m) => `${d} ${m}`,
    ago: (n) => `för ${n} år sedan`,
    thisYear: 'I år',
    bc: 'f.Kr.',
  },
  ru: {
    title: 'В этот день',
    months: ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'],
    date: (d, m) => `${d} ${m}`,
    ago: (n) => {
      const ten = n % 10
      const hundred = n % 100
      const word = ten === 1 && hundred !== 11 ? 'год' : ten >= 2 && ten <= 4 && (hundred < 12 || hundred > 14) ? 'года' : 'лет'
      return `${n} ${word} назад`
    },
    thisYear: 'В этом году',
    bc: 'до н. э.',
  },
}

export const wordsFor = (lang: string) => WORDS[lang] || WORDS.en

/** "November 28" in the language. */
export const dateWords = (lang: string, date: string) => {
  const w = wordsFor(lang)
  const [, mm, dd] = date.split('-')
  return w.date(Number(dd), w.months[Number(mm) - 1] || '')
}

/** The year as it is written: "1443", or "44 BC". */
export const yearWords = (lang: string, year: number) => (year < 0 ? `${-year} ${wordsFor(lang).bc}` : String(year))

/** "10 years ago" from this year; there is no year 0 between 1 BC and AD 1. */
export function agoWords(lang: string, year: number, now: Date): string {
  const n = now.getFullYear() - year - (year < 0 ? 1 : 0)
  return n <= 0 ? wordsFor(lang).thisYear : wordsFor(lang).ago(n)
}
