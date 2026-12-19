// The pages over the player: the music to open (the eject button), the skins
// (the options button: Mixtape's own, the ones on the frame and the Winamp
// Skin Museum's), and the equalizer's presets. Plain JSX in the frame's own
// type: they are lists to read and press, not part of a skin.
import { CREDIT } from './museum'
import type { MuseumSkin } from './museum'
import { PRESETS } from './music'

export type Tone = { paper: boolean; fast: boolean; big: boolean }

export const toneOf = (app: any, contrast: string): Tone => {
  const paper = contrast === 'high' || (contrast !== 'color' && app.frame.paper === true && app.frame.color === false)
  const w = Number(app.frame.width) / (Number(app.frame.scale) || 1)
  return { paper, fast: app.frame.fast !== false, big: w >= 900 }
}

const ink = (t: Tone) => (t.paper ? 'bg-white text-black' : 'bg-slate-900 text-slate-100')
const soft = (t: Tone) => (t.paper ? 'text-black' : 'text-slate-400')
const row = (t: Tone) => (t.paper ? 'border-b border-black' : 'border-b border-slate-700 active:bg-slate-700')
const btn = (t: Tone) =>
  t.paper ? 'px-3 py-2 border-2 border-black rounded active:bg-black active:text-white' : 'px-3 py-2 rounded bg-slate-700 active:bg-slate-500 text-white'
const lit = (t: Tone) => (t.paper ? 'px-3 py-2 rounded bg-black text-white' : 'px-3 py-2 rounded bg-teal-600 text-white')

export function Header(props: { t: Tone; title: string; onBack: () => void; right?: any }) {
  const { t } = props
  return (
    <div className={`flex items-center gap-2 px-3 py-2 ${t.paper ? 'border-b-2 border-black' : 'bg-slate-800'}`}>
      <div className={btn(t)} onClick={props.onBack}>
        Back
      </div>
      <div className={`flex-1 truncate font-bold ${t.big ? 'text-2xl' : 'text-lg'}`}>{props.title}</div>
      {props.right}
    </div>
  )
}

export type FileItem = { name: string; path: string; kind: 'folder' | 'audio' | 'playlist' }

export function FilesPage(props: {
  t: Tone
  dir: string
  items: FileItem[]
  error: string
  url: string
  onBack: () => void
  onUp: () => void
  onOpen: (item: FileItem) => void
  onPlayFolder: () => void
  onUrl: (v: string) => void
  onPlayUrl: () => void
  page: number
  pages: number
  onPage: (d: number) => void
}) {
  const { t } = props
  return (
    <div className={`w-full h-full flex flex-col ${ink(t)} ${t.big ? 'text-xl' : 'text-base'}`}>
      <Header t={t} title={props.dir ? `Music: ${props.dir}` : 'Music'} onBack={props.onBack}
        right={props.dir ? <div className={btn(t)} onClick={props.onPlayFolder}>Play all</div> : null} />
      <div className={`flex-1 min-h-0 ${t.fast ? 'overflow-y-auto' : 'overflow-hidden'}`}>
        {props.dir ? (
          <div className={`px-4 py-3 ${row(t)}`} onClick={props.onUp}>
            .. (up a folder)
          </div>
        ) : null}
        {props.items.map((item) => (
          <div className={`flex gap-3 px-4 py-3 ${row(t)}`} onClick={() => props.onOpen(item)}>
            <span className={`w-16 ${soft(t)}`}>{item.kind === 'folder' ? 'Folder' : item.kind === 'playlist' ? 'List' : 'Song'}</span>
            <span className="flex-1 truncate">{item.name}</span>
          </div>
        ))}
        {props.error ? <div className={`px-4 py-3 ${soft(t)}`}>{props.error}</div> : null}
        {!props.items.length && !props.error ? (
          <div className={`px-4 py-3 ${soft(t)}`}>Nothing here. Put MP3, AAC (m4a), FLAC, OGG or WAV files, or .m3u and .pls playlists, in the frame's assets under music.</div>
        ) : null}
      </div>
      {!t.fast && props.pages > 1 ? (
        <div className="flex items-center gap-2 px-3 py-2">
          <div className={btn(t)} onClick={() => props.onPage(-1)}>Previous</div>
          <div className="flex-1 text-center">{`Page ${props.page + 1} of ${props.pages}`}</div>
          <div className={btn(t)} onClick={() => props.onPage(1)}>Next</div>
        </div>
      ) : null}
      <div className={`flex items-center gap-2 px-3 py-2 ${t.paper ? 'border-t-2 border-black' : 'bg-slate-800'}`}>
        <input className={`flex-1 h-10 px-2 rounded ${t.paper ? 'border-2 border-black' : 'bg-slate-700'}`} value={props.url}
          placeholder="Or a stream: https://..." onChange={(e) => props.onUrl(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') props.onPlayUrl() }} />
        <div className={btn(t)} onClick={props.onPlayUrl}>Play</div>
      </div>
    </div>
  )
}

export type SkinItem = { name: string; path: string; mine: boolean }

export function SkinsPage(props: {
  t: Tone
  current: string
  items: SkinItem[]
  status: string
  onBack: () => void
  onUse: (path: string) => void
  onDelete: (path: string) => void
  onMuseum: () => void
  confirm: string
}) {
  const { t } = props
  const all: SkinItem[] = [{ name: 'Mixtape (its own look)', path: '', mine: false }, ...props.items]
  return (
    <div className={`w-full h-full flex flex-col ${ink(t)} ${t.big ? 'text-xl' : 'text-base'}`}>
      <Header t={t} title="Skins" onBack={props.onBack} right={<div className={lit(t)} onClick={props.onMuseum}>Skin Museum</div>} />
      <div className={`flex-1 min-h-0 ${t.fast ? 'overflow-y-auto' : 'overflow-hidden'}`}>
        {all.map((item) => (
          <div className={`flex items-center gap-3 px-4 py-3 ${row(t)}`}>
            <span className="w-6">{item.path === props.current ? '>' : ''}</span>
            <span className="flex-1 truncate" onClick={() => props.onUse(item.path)}>{item.name}</span>
            {item.mine ? (
              <div className={props.confirm === item.path ? lit(t) : btn(t)} onClick={() => props.onDelete(item.path)}>
                {props.confirm === item.path ? 'Delete it' : 'Delete'}
              </div>
            ) : null}
          </div>
        ))}
        <div className={`px-4 py-3 ${soft(t)}`}>
          {props.status || 'Classic Winamp 2 skins (.wsz) in the assets folder skins are listed here. The Skin Museum has over a hundred thousand.'}
        </div>
      </div>
    </div>
  )
}

export function MuseumPage(props: {
  t: Tone
  W: number
  H: number
  list: string
  query: string
  skins: MuseumSkin[]
  status: string
  busy: string
  more: boolean
  detail: MuseumSkin | null
  have: Record<string, string>
  page: number
  perPage: number
  onBack: () => void
  onList: (kind: string) => void
  onQuery: (q: string) => void
  onSearch: () => void
  onPick: (s: MuseumSkin) => void
  onUse: (s: MuseumSkin) => void
  onMore: () => void
  onPage: (d: number) => void
  onScroll: (top: number) => boolean
}) {
  const { t } = props
  const tab = (kind: string, label: string) => (
    <div className={props.list === kind ? lit(t) : btn(t)} onClick={() => props.onList(kind)}>{label}</div>
  )
  const credit = <div className={`px-3 py-1 text-xs ${soft(t)}`}>{CREDIT}</div>
  if (props.detail) {
    const s = props.detail
    const readme = String(s.readme || '').replace(/\r/g, '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 6).join(' / ')
    return (
      <div className={`w-full h-full flex flex-col ${ink(t)} ${t.big ? 'text-xl' : 'text-base'}`}>
        <Header t={t} title={s.name} onBack={props.onBack} />
        <div className="flex-1 min-h-0 flex gap-4 p-3 overflow-hidden">
          <div className="flex-1 min-w-0 flex items-center justify-center">
            <img src={s.shot} className="w-full h-full object-contain" />
          </div>
          <div className="flex-1 min-w-0 flex flex-col gap-3">
            <div className="font-bold">{s.name}</div>
            <div className={`text-sm ${soft(t)}`}>{s.file}</div>
            {readme ? <div className="text-sm line-clamp-6">{readme}</div> : null}
            <div className={`text-sm ${soft(t)}`}>{s.page}</div>
            {props.have[s.md5] ? <div className={`text-sm ${soft(t)}`}>{`On this frame as ${props.have[s.md5]}`}</div> : null}
            <div className={lit(t)} onClick={() => props.onUse(s)}>{props.busy ? props.busy : 'Use this skin'}</div>
            {props.status ? <div className="text-sm">{props.status}</div> : null}
          </div>
        </div>
        {credit}
      </div>
    )
  }
  const cols = Math.max(2, Math.floor(props.W / (t.big ? 200 : 150)))
  const cardW = Math.floor((props.W - 16 - (cols - 1) * 8) / cols)
  const shotH = Math.round((cardW * 348) / 275)
  const shown = t.fast ? props.skins : props.skins.slice(props.page * props.perPage, (props.page + 1) * props.perPage)
  const rows: MuseumSkin[][] = []
  for (let i = 0; i < shown.length; i += cols) rows.push(shown.slice(i, i + cols))
  return (
    <div className={`w-full h-full flex flex-col ${ink(t)} ${t.big ? 'text-lg' : 'text-sm'}`}>
      <Header t={t} title="Winamp Skin Museum" onBack={props.onBack} />
      <div className="flex items-center gap-2 px-2 py-2">
        {tab('popular', 'Popular')}
        {tab('random', 'Random')}
        <input className={`flex-1 h-10 px-2 rounded ${t.paper ? 'border-2 border-black' : 'bg-slate-700'}`} value={props.query}
          placeholder="Search by name" onChange={(e) => props.onQuery(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') props.onSearch() }} />
        <div className={props.list === 'search' ? lit(t) : btn(t)} onClick={props.onSearch}>Search</div>
      </div>
      <div className={`flex-1 min-h-0 px-2 ${t.fast ? 'overflow-y-auto' : 'overflow-hidden'}`} onScroll={(e) => props.onScroll(e.scrollTop)}>
        {rows.map((r) => (
          <div className="flex gap-2 pb-2">
            {r.map((s) => (
              <div className={`flex flex-col w-[${cardW}px] ${t.paper ? 'border-2 border-black' : 'bg-slate-800 rounded'}`} onClick={() => props.onPick(s)}>
                <div className={`flex items-center justify-center overflow-hidden h-[${shotH}px]`}>
                  <img src={s.shot} className="w-full h-full object-contain" />
                </div>
                <div className="px-1 py-1 truncate">{(props.have[s.md5] ? '* ' : '') + s.name}</div>
              </div>
            ))}
          </div>
        ))}
        {props.status ? <div className="px-2 py-3">{props.status}</div> : null}
        {t.fast && props.more ? (
          <div className="flex justify-center py-3">
            <div className={btn(t)} onClick={props.onMore}>{props.busy || 'More skins'}</div>
          </div>
        ) : null}
      </div>
      {!t.fast ? (
        <div className="flex items-center gap-2 px-3 py-1">
          <div className={btn(t)} onClick={() => props.onPage(-1)}>Previous</div>
          <div className="flex-1 text-center">{`Page ${props.page + 1}`}</div>
          <div className={btn(t)} onClick={() => props.onPage(1)}>Next</div>
        </div>
      ) : null}
      {credit}
    </div>
  )
}

export function PresetsPage(props: { t: Tone; onBack: () => void; onPick: (name: string) => void; current: string }) {
  const { t } = props
  return (
    <div className={`w-full h-full flex flex-col ${ink(t)} ${t.big ? 'text-xl' : 'text-base'}`}>
      <Header t={t} title="Equalizer presets" onBack={props.onBack} />
      <div className={`flex-1 min-h-0 grid grid-cols-2 gap-2 p-3 ${t.fast ? 'overflow-y-auto' : 'overflow-hidden'}`}>
        {PRESETS.map(([name]) => (
          <div className={name === props.current ? lit(t) : btn(t)} onClick={() => props.onPick(name)}>{name}</div>
        ))}
      </div>
    </div>
  )
}
