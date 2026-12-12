// The pages around the book: the library, the book's menu, its contents and
// marks, a mark, a note being written, a search in the book, the reading
// stats, and the catalogs of free books.

import { Z, px, raw, Icon, I, Btn, Meter, Listing, Title, Page, duration, ago, sizeText } from './ui'
import { cut, kindName } from './marks'

// ---- The library ---------------------------------------------------------------------

export function LibraryView({ ui, list, A, spot, count, where, notice }) {
  const wide = ui.width / Z.zoom >= 480
  const filter = spot.filter || 'all'
  const tab = (id, label) => <Btn ui={ui} small size={32} label={label} on={filter === id} onClick={() => A.go({ filter: id, sel: 0, page: 0 })} />
  const sortLabel = { recent: 'Recent', title: 'Title', author: 'Author' }[spot.sort || 'recent']
  return (
    <Listing
      ui={ui}
      title={<Title ui={ui} title="Books" sub={notice || (count > 0 ? `${count} book${count === 1 ? '' : 's'}` : '')} />}
      actions={[
        <Btn ui={ui} icon={I.download} onClick={() => A.go({ view: 'catalog', lists: null })} />,
        <Btn ui={ui} icon={I.chart} onClick={() => A.go({ view: 'stats' })} />,
        count === 0 ? null : <Btn ui={ui} icon={I.refresh} onClick={() => A.go({ refresh: true, problem: '' })} />,
      ]}
      tabs={
        count === 0
          ? null
          : [
              tab('all', 'All'),
              tab('reading', 'Reading'),
              tab('done', 'Finished'),
              <div className="flex-1" />,
              wide ? <span className={`text-[${px(13)}] ${ui.muted}`}>Sort</span> : null,
              <Btn ui={ui} small size={32} label={sortLabel} onClick={() => A.go({ sort: { recent: 'title', title: 'author', author: 'recent' }[spot.sort || 'recent'], sel: 0, page: 0 })} />,
            ]
      }
      pages={list.pages}
      page={list.page}
      sel={list.sel}
      keys={spot.keys === true}
      onPage={(by) => A.go({ page: list.page + by })}
      onOpen={(i) => A.open(i)}
      empty={
        count === 0
          ? `${spot.looked ? 'Looked again: still no books.' : 'No books yet.'} Get free books here, or put .epub files on ${where}.`
          : filter === 'done'
            ? 'No finished books yet.'
            : 'Nothing being read: open a book from All.'
      }
      emptyAction={
        count === 0 ? (
          <div className={`flex items-center gap-[${px(8)}] mt-[${px(8)}]`}>
            <Btn ui={ui} primary icon={I.download} label="Get free books" onClick={() => A.go({ view: 'catalog', lists: null })} />
            <Btn ui={ui} icon={I.refresh} label="Look again" onClick={() => A.go({ refresh: true, problem: '' })} />
          </div>
        ) : null
      }
    />
  )
}

// ---- A list with a back arrow ---------------------------------------------------------

export function ListPage({ ui, spot, title, sub, list, A, onBack, onOpen, empty, actions, tabs, footer }) {
  return (
    <Listing
      ui={ui}
      title={<Title ui={ui} title={title} sub={sub} onBack={onBack} />}
      actions={actions}
      tabs={tabs}
      footer={footer}
      pages={list.pages}
      page={list.page}
      sel={list.sel}
      keys={spot.keys === true}
      onPage={(by) => A.page(by)}
      onOpen={onOpen}
      empty={empty}
    />
  )
}

// ---- A mark --------------------------------------------------------------------------

export function MarkView({ ui, spot, mark, A, book, now }) {
  const sure = spot.sure === mark.id
  return (
    <Page
      ui={ui}
      title={kindName(mark)}
      sub={`${mark.ch || `Chapter ${mark.s + 1}`} · ${Math.round((mark.f || 0) * 100)}% · ${ago(mark.at, now)}`}
      onBack={() => A.go({ view: 'contents', tab: 'marks' })}
      footer={[
        <Btn ui={ui} primary label="Go to it" icon={I.book} onClick={() => A.goMark(mark)} />,
        mark.k === 'h' ? <Btn ui={ui} label={mark.n ? 'Edit note' : 'Add note'} icon={I.pen} onClick={() => A.editNote(mark)} /> : null,
        <div className="flex-1" />,
        <Btn ui={ui} label={sure ? 'Delete it' : 'Delete'} icon={I.trash} on={sure} onClick={() => (sure ? A.dropMark(mark) : A.go({ sure: mark.id }))} />,
      ]}
    >
      <div className={`flex gap-[${px(10)}] p-[${px(14)}] rounded-[${px(10)}] ${ui.card}`}>
        <div className={`w-[${px(4)}] shrink-0 rounded-full bg-[${ui.ink ? '#000000' : mark.k === 'b' ? '#c0392b' : '#e2b93b'}]`} />
        <span className={`text-[${px(17)}] leading-[${px(25)}]`}>{mark.t ? (mark.k === 'b' ? cut(mark.t, 400) : cut(mark.t, 900)) : 'The page this bookmark keeps.'}</span>
      </div>
      {mark.n ? (
        <div className={`flex flex-col gap-[${px(4)}] p-[${px(14)}] rounded-[${px(10)}] ${ui.card}`}>
          <span className={`text-[${px(13)}] font-bold ${ui.muted}`}>Your note</span>
          <span className={`text-[${px(16)}] leading-[${px(23)}]`}>{mark.n}</span>
        </div>
      ) : null}
      <span className={`text-[${px(13)}] ${ui.muted}`}>{book ? `${book.title}${book.author ? ` · ${book.author}` : ''}` : ''}</span>
    </Page>
  )
}

// ---- A note being written ---------------------------------------------------------------

export function NoteView({ ui, mark, text, A }) {
  return (
    <Page
      ui={ui}
      title={mark.n ? 'Edit note' : 'Add a note'}
      sub={cut(mark.t, 80)}
      onBack={() => A.go({ view: 'mark' })}
      footer={[
        <div className="flex-1" />,
        <Btn ui={ui} label="Cancel" onClick={() => A.go({ view: 'mark' })} />,
        <Btn ui={ui} primary label="Save" icon={I.check} onClick={() => A.saveNote(mark)} />,
      ]}
    >
      <textarea
        className={`w-full h-[${px(150)}] min-h-[${px(90)}] flex-1 p-[${px(10)}] rounded-[${px(8)}] text-[${px(17)}] leading-[${px(24)}] ${ui.card} focus:border-2 focus:border-[${ui.accentColor}]`}
        value={text}
        placeholder="What you thought of it"
        onChange={(e) => A.draft(e.target.value)}
      />
    </Page>
  )
}

// ---- A field and a button: search, a link ------------------------------------------------

export function AskView({ ui, title, sub, value, placeholder, label, A, onBack, onGo, hint, type, children }) {
  return (
    <Page ui={ui} title={title} sub={sub} onBack={onBack}>
      <div className={`flex items-center gap-[${px(8)}]`}>
        <input
          type={type || 'text'}
          className={`flex-1 min-w-0 h-[${px(44)}] px-[${px(12)}] rounded-[${px(10)}] text-[${px(17)}] ${ui.card} focus:border-2 focus:border-[${ui.accentColor}]`}
          value={value}
          placeholder={placeholder}
          onChange={(e) => A.draft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') onGo()
          }}
        />
        <Btn ui={ui} primary label={label} onClick={onGo} />
      </div>
      {hint ? <span className={`text-[${px(13)}] ${ui.muted}`}>{hint}</span> : null}
      {children || null}
    </Page>
  )
}

// ---- Reading stats ----------------------------------------------------------------------

function Figure({ ui, value, label }) {
  return (
    <div className={`flex flex-col gap-[${px(2)}] p-[${px(10)}] rounded-[${px(10)}] ${ui.card}`}>
      <span className={`text-[${px(20)}] font-bold whitespace-nowrap`}>{value}</span>
      <span className={`text-[${px(12)}] ${ui.muted} whitespace-nowrap`}>{label}</span>
    </div>
  )
}

export function StatsView({ ui, s, top, A, notice }) {
  const cols = ui.width / Z.zoom >= 560 ? 4 : 2
  const most = Math.max(60, ...s.week.map((d) => d.secs))
  const chartH = 70
  return (
    <Page
      ui={ui}
      title="Reading"
      sub={notice || (s.streak > 1 ? `${s.streak} days in a row` : 'Your reading, counted page by page')}
      onBack={() => A.go({ view: 'library' })}
      footer={[
        <Btn ui={ui} label="Export notes" icon={I.share} onClick={() => A.exportAll()} />,
        <Btn ui={ui} label="Import" icon={I.inbox} onClick={() => A.importAll()} />,
      ]}
    >
      <div className={`grid grid-cols-${cols} gap-[${px(8)}]`}>
        <Figure ui={ui} value={duration(s.today)} label="Today" />
        <Figure ui={ui} value={duration(s.weekSecs)} label="Last 7 days" />
        <Figure ui={ui} value={`${s.streak} day${s.streak === 1 ? '' : 's'}`} label="Streak" />
        <Figure ui={ui} value={duration(s.total)} label="In all" />
        <Figure ui={ui} value={String(s.pages)} label="Pages turned" />
        <Figure ui={ui} value={String(s.finished)} label="Books finished" />
        <Figure ui={ui} value={String(s.reading)} label="Being read" />
        <Figure ui={ui} value={`${s.wpm} wpm`} label={s.measured ? 'Your pace' : 'Pace (until measured)'} />
      </div>
      <div className={`flex flex-col gap-[${px(6)}] p-[${px(12)}] rounded-[${px(10)}] ${ui.card}`}>
        <span className={`text-[${px(13)}] font-bold ${ui.muted}`}>The last 7 days</span>
        <div className={`flex items-end gap-[${px(8)}] h-[${px(chartH + 18)}]`}>
          {s.week.map((d) => {
            const h = Math.max(d.secs > 0 ? 3 : 1, Math.round((chartH * d.secs) / most))
            return (
              <div className={`flex flex-col items-center justify-end flex-1 h-full gap-[${px(3)}]`}>
                <div className={`w-full h-[${px(h)}] rounded-[${px(3)}] ${d.secs > 0 ? (ui.ink ? 'bg-black' : 'bg-[#3b82f6]') : ui.ink ? 'bg-black' : 'bg-[#232a3a]'}`} />
                <span className={`text-[${px(11)}] ${ui.muted}`}>{d.label}</span>
              </div>
            )
          })}
        </div>
      </div>
      {top.length > 0 ? (
        <div className={`flex flex-col p-[${px(12)}] gap-[${px(6)}] rounded-[${px(10)}] ${ui.card}`}>
          <span className={`text-[${px(13)}] font-bold ${ui.muted}`}>Books</span>
          {top.map((b) => (
            <div className={`flex items-center gap-[${px(10)}]`}>
              <span className={`flex-1 min-w-0 truncate text-[${px(15)}]`}>{b.title}</span>
              <span className={`text-[${px(13)}] ${ui.muted} whitespace-nowrap`}>{`${duration(b.secs)} · ${b.done ? 'finished' : `${Math.round((b.f || 0) * 100)}%`}`}</span>
            </div>
          ))}
        </div>
      ) : null}
    </Page>
  )
}

export const thousands = (n) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')

// ---- A catalog's book ----------------------------------------------------------------------

export function EntryView({ ui, entry, A, dl, exists, path, writable, noCard, onBack }) {
  const coverW = Math.round((ui.width / Z.zoom >= 480 ? 120 : 84) * Z.zoom)
  const coverH = Math.round(coverW * 1.5)
  const busy = dl && dl.path === path && dl.state === 'busy'
  const failed = dl && dl.path === path && dl.state === 'failed'
  const facts = [entry.language ? entry.language.toUpperCase() : '', entry.downloads ? `${thousands(entry.downloads)} downloads` : '', entry.size ? sizeText(entry.size) : '']
    .filter(Boolean)
    .join(' · ')
  return (
    <Page
      ui={ui}
      title={entry.source || 'A book'}
      sub="Free to download"
      onBack={onBack}
      footer={
        busy
          ? [
              <div className={`flex flex-col flex-1 min-w-0 gap-[${px(4)}]`}>
                <span className={`text-[${px(14)}]`}>{`Downloading… ${dl.total ? `${sizeText(dl.offset)} of ${sizeText(dl.total)}` : sizeText(dl.offset)}`}</span>
                <Meter ui={ui} share={dl.total ? dl.offset / dl.total : 0.05} w={ui.width - Math.round(140 * Z.zoom)} />
              </div>,
              <Btn ui={ui} label="Stop" onClick={() => A.stopDownload()} />,
            ]
          : exists
            ? [
                <span className={`flex-1 min-w-0 truncate text-[${px(13)}] ${ui.muted}`}>{`In ${path.replace(/\/[^/]*$/, '')}`}</span>,
                <Btn ui={ui} primary label="Read it" icon={I.book} onClick={() => A.openPath(path)} />,
              ]
            : !writable
              ? [<span className={`flex-1 min-w-0 text-[${px(13)}]`}>{noCard}</span>]
              : [
                  <span className={`flex-1 min-w-0 text-[${px(13)}] ${failed ? '' : ui.muted}`}>{failed ? dl.error : `Into ${path.replace(/\/[^/]*$/, '')}`}</span>,
                  <Btn ui={ui} primary label={failed ? 'Try again' : 'Download'} icon={I.download} onClick={() => A.download(entry, path)} />,
                ]
      }
    >
      <div className={`flex gap-[${px(14)}]`}>
        {entry.cover ? (
          <img className={`w-[${raw(coverW)}] h-[${raw(coverH)}] shrink-0 object-cover rounded-[${px(4)}] ${ui.soft}`} src={entry.cover} />
        ) : (
          <div className={`flex items-center justify-center w-[${raw(coverW)}] h-[${raw(coverH)}] shrink-0 rounded-[${px(4)}] ${ui.soft} ${ui.muted}`}>
            <Icon d={I.book} size={36} stroke width={1.6} />
          </div>
        )}
        <div className={`flex flex-col gap-[${px(6)}] flex-1 min-w-0`}>
          <span className={`text-[${px(20)}] font-bold line-clamp-3`}>{entry.title}</span>
          {entry.author ? <span className={`text-[${px(15)}]`}>{entry.author}</span> : null}
          {facts ? <span className={`text-[${px(12)}] ${ui.muted}`}>{facts}</span> : null}
          {entry.subjects && entry.subjects.length ? <span className={`text-[${px(12)}] ${ui.muted} line-clamp-2`}>{entry.subjects.join(' · ')}</span> : null}
        </div>
      </div>
      {entry.summary ? <span className={`text-[${px(15)}] leading-[${px(22)}]`}>{cut(entry.summary, 900)}</span> : null}
    </Page>
  )
}
