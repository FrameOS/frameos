// @name Home Assistant issues
// @refresh 600
// What is wrong in a Home Assistant: integrations that failed, devices that
// are unavailable or have gone quiet, empty batteries, alarms, repairs and
// updates, by severity or by area. Hold a problem (or tap it) for its menu,
// which puts it on the ignore list. ha.ts asks Home Assistant and has the
// rules; this file draws.
import {
  INTEGRATIONS, SEVERITIES, grouped, isIgnored, keepRules, lasting, parseRules, readServer, ruleText, serverOf, severityOf, textOf, writeRules,
} from './ha'
import type { Found, Rule } from './ha'

const WEEK = 7 * 86400000

// ---------------------------------------------------------------- looks

const COLOR = {
  page: 'bg-[#0f172a] text-slate-100', muted: 'text-slate-400', row: 'bg-[#1e293b] active:bg-[#334155]',
  chip: 'bg-[#1e293b] text-slate-300 active:bg-[#334155]', chipOn: 'bg-slate-200 text-slate-900',
  marks: ['bg-rose-400 text-rose-950', 'bg-amber-300 text-amber-950', 'bg-sky-300 text-sky-950'],
  good: 'bg-emerald-400 text-emerald-950', plain: 'bg-[#334155] text-slate-200',
  menu: 'bg-[#334155] border border-slate-500', line: 'border-t border-slate-600', item: 'active:bg-[#475569]', lit: 'bg-slate-200 text-slate-900', banner: 'bg-rose-950 text-rose-100',
}
type Theme = typeof COLOR
// Color e-paper: solid inks alone, nothing that needs dots.
const INK: Theme = {
  page: 'bg-white text-black', muted: 'text-black', row: 'bg-white border-2 border-black',
  chip: 'bg-white text-black border-2 border-black', chipOn: 'bg-black text-white border-2 border-black',
  marks: ['bg-[#ff0000] text-white', 'bg-[#ffff00] text-black border-2 border-black', 'bg-white text-black border-2 border-black'],
  good: 'bg-black text-white', plain: 'bg-white text-black border-2 border-black',
  menu: 'bg-white text-black border-4 border-black', line: 'border-t-2 border-black', item: '', lit: 'bg-black text-white', banner: 'bg-black text-white',
}
// No color at all: the worst is filled, the rest outlined.
const HIGH: Theme = { ...INK, marks: ['bg-black text-white border-2 border-black', INK.marks[2], INK.marks[2]] }

const ICONS: Record<string, string> = {
  alarm: 'M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.7 21a2 2 0 0 1-3.4 0',
  unavailable: 'M9 2v6M15 2v6M6 8h12v4a6 6 0 0 1-12 0zM12 18v4M3 3l18 18',
  silent: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7v5l3 2',
  battery: 'M2 7h16v10H2zM22 11v2M6 10v4',
  problem: 'M12 3l10 18H2zM12 10v4M12 17v.01',
  integration: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM14 14l5 5M19 14l-5 5',
  repair: 'M14.7 6.3a4 4 0 0 0-5.4 5.2L3 17.8 6.2 21l6.3-6.3a4 4 0 0 0 5.2-5.4l-2.6 2.6-2.5-.6-.6-2.5z',
  update: 'M12 3v12M7 10l5 5 5-5M5 21h14',
  device: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM5.6 5.6l12.8 12.8',
  area: 'M3 10l9-7 9 7v11h-6v-6H9v6H3z',
  check: 'M5 12l5 5L20 7',
  refresh: 'M21 12a9 9 0 1 1-2.6-6.4L21 8M21 3v5h-5',
  back: 'M15 5l-7 7 7 7',
}
const Icon = ({ name, size }) => (
  <svg className={`w-[${size}px] h-[${size}px] shrink-0`} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
    <path d={ICONS[name]} />
  </svg>
)

// Sizes: 1 at 480 px, a little less on a small panel. On a round one the UI is
// in the square inside the circle; `clear` is what keeps it out of the glass's
// rounded corners.
function sizesOf(app, context) {
  const fullW = context.imageWidth ?? app.frame.width
  const fullH = context.imageHeight ?? app.frame.height
  const round = context.round === true
  const side = Math.floor((Math.min(fullW, fullH) / 2 - 12) * Math.SQRT2)
  const W = round ? side : fullW
  const H = round ? side : fullH
  const k = Math.max(0.85, Math.min(1, Math.min(fullW, fullH) / 480))
  const s = (px: number) => Math.round(px * k)
  const pad = round ? 0 : Math.max(s(W < 400 ? 8 : 14), Math.ceil((context.cornerRadius || 0) * 0.35))
  return { fullW, fullH, W, H, x: (fullW - W) >> 1, y: (fullH - H) >> 1, s, pad, narrow: W < 420 }
}
type Sizes = ReturnType<typeof sizesOf>
type Look = { t: Theme; z: Sizes }

// ---------------------------------------------------------------- what shows

const yes = (value: any, otherwise: boolean) => (value === undefined || value === '' ? otherwise : value === true || value === 'true')
const numberOr = (value: any, otherwise: number) => {
  const n = value === '' || value === null || value === undefined ? NaN : Number(value)
  return Number.isFinite(n) ? n : otherwise
}

// What was read as the settings and the ignore list see it now.
function modelOf(app, found: Found, now: number) {
  const rules = parseRules(app.state.ignored)
  const all = found.issues.map((issue) => ({ ...issue, severity: severityOf(issue, now) }))
  return { rules, all, issues: all.filter((issue) => !isIgnored(issue, rules, now)) }
}
type Model = ReturnType<typeof modelOf>

type MenuItem = { label: string; run: () => void }
type Card = { title: string; lines: string[]; items: MenuItem[] }

function closeMenu() {
  frameos.setState('menu', null)
  frameos.setState('lit', null)
}
function choose(item: MenuItem) {
  item.run()
  closeMenu()
}

// The menu of what was held, null once that is gone.
function menuOf(app, { rules, issues }: Model, now: number): Card | null {
  const key = (app.state.menu as any)?.key
  if (!key) return null
  const write = (list: Rule[]) => frameos.setState('ignored', writeRules(list))
  const close = { label: 'Close', run: () => {} }
  if (app.state.showIgnored === true) {
    const rule = rules.find((r) => ruleKey(r) === key)
    if (!rule) return null
    return {
      title: rule.note || rule.ref, lines: [ruleText(rule, now)],
      items: [{ label: 'Stop ignoring', run: () => write(rules.filter((r) => r !== rule)) }, close],
    }
  }
  const issue = issues.find((each) => each.key === key)
  if (!issue) return null
  const { kind, id, name, area, room } = issue
  const ignore = (what: string, ref: string, note: string, until = '') => {
    const rule = { what, ref, note, until }
    write([...rules.filter((r) => ruleKey(r) !== ruleKey(rule)), rule])
  }
  const items: MenuItem[] = [
    { label: 'Ignore until fixed', run: () => ignore(kind, id, name, 'fixed') },
    { label: 'Ignore for a week', run: () => ignore(kind, id, name, new Date(now + WEEK).toISOString()) },
    { label: 'Always ignore this problem', run: () => ignore(kind, id, name) },
  ]
  if (kind !== 'integration' && kind !== 'repair') items.push({ label: 'Always ignore this device', run: () => ignore('device', id, name) })
  if (area) items.push({ label: `Always ignore ${area}`, run: () => ignore('area', area, '') })
  return { title: name, lines: [`${room} · ${textOf(issue, now)}`, issue.more], items: [...items, close] }
}
const ruleKey = (rule: Rule) => `${rule.what}:${rule.ref}`

// A frame's keys and a keyboard: with a menu open they walk it, else they are
// the frame's own way round the list.
const KEYS: Record<string, string> = {
  next: 'next', down: 'next', ArrowDown: 'next', prev: 'prev', up: 'prev', ArrowUp: 'prev',
  primary: 'pick', refresh: 'pick', Enter: 'pick', back: 'back', menu: 'back', Escape: 'back',
}
export function onEvent(app, context) {
  const p = context.payload || {}
  let key = ''
  if (context.event === 'back') key = 'back'
  else if (context.event === 'button' && p.action === 'press') key = KEYS[p.role] || ''
  else if (context.event === 'keyDown') key = p.key === 'Tab' ? (p.shift ? 'prev' : 'next') : KEYS[p.key] || ''
  if (!key) return false
  if (app.state.menu) {
    const found = frameos.recall('found') as any
    const now = Date.now()
    const card = found && menuOf(app, modelOf(app, found, now), now)
    const count = card ? card.items.length : 0
    const lit = numberOr(app.state.lit, -1)
    if (key === 'back' || !card) closeMenu()
    else if (key === 'pick') choose(card.items[Math.max(0, lit)])
    else frameos.setState('lit', key === 'next' ? (lit + 1) % count : (Math.max(lit, 0) + count - 1) % count)
    return true
  }
  if (key !== 'back' || !app.state.showIgnored) return false
  frameos.setState('showIgnored', false)
  return true
}

// ---------------------------------------------------------------- parts

const Mark = ({ look, z, icon, big }: { look: string; z: Sizes; icon: string; big?: boolean }) => {
  const size = z.s(big ? 72 : 36)
  return (
    <div className={`w-[${size}px] h-[${size}px] shrink-0 rounded-full flex items-center justify-center ${look}`}>
      <Icon name={icon} size={Math.round(size * 0.55)} />
    </div>
  )
}

const Chip = ({ t, z, on, icon, label, onClick }: Look & { on?: boolean; icon?: string; label?: string; onClick?: () => void }) => (
  <div className={`h-[${z.s(36)}px] shrink-0 flex items-center justify-center gap-[${z.s(6)}px] rounded-[${z.s(10)}px] px-[${z.s(label ? 12 : 8)}px] text-[${z.s(15)}px] font-semibold ${on ? t.chipOn : t.chip}`}
    onClick={onClick}>
    {icon ? <Icon name={icon} size={z.s(18)} /> : null}
    {label ? <span>{label}</span> : null}
  </div>
)

// A line of the list.
const Row = ({ t, z, mark, icon, name, text, side, onMenu }: Look & {
  mark: string; icon: string; name: string; text: string; side?: string; onMenu: (e) => void
}) => (
  <div className={`flex items-center gap-[${z.s(12)}px] rounded-[${z.s(12)}px] px-[${z.s(10)}px] py-[${z.s(8)}px] ${t.row}`}
    onClick={onMenu} onLongPress={onMenu}>
    <Mark look={mark} z={z} icon={icon} />
    <div className="flex-1 min-w-0 flex flex-col">
      <span className={`text-[${z.s(17)}px] font-semibold truncate`}>{name}</span>
      <span className={`text-[${z.s(14)}px] truncate ${t.muted}`}>{text}</span>
    </div>
    {side ? <span className={`shrink-0 text-[${z.s(13)}px] ${t.muted}`}>{side}</span> : null}
  </div>
)

// The menu, by the finger that asked for it and inside the panel.
function Menu({ t, z, at, lit, title, lines, items }: Look & Card & { at: any; lit: number }) {
  const w = Math.min(z.W - 2 * z.pad, z.s(330))
  const itemH = z.s(42)
  const said = lines.filter(Boolean)
  // About how tall it is, a line of words at some 7 px a letter.
  const rows = said.reduce((sum, line) => sum + Math.min(3, Math.ceil((line.length * z.s(7)) / (w - z.s(28)))), 0)
  const tall = z.s(46) + rows * z.s(23) + items.length * itemH
  const h = Math.min(tall, z.H - 2 * z.pad)
  // The item the keys are on, kept in sight where the menu scrolls.
  const scroll = h < tall && lit >= 0 ? { scrollTop: Math.max(0, tall - (items.length - 1 - lit) * itemH - h) } : {}
  const place = (want: number, size: number, room: number) => Math.max(z.pad, Math.min(want, room - z.pad - size))
  const x = place(Number(at.x ?? z.W / 2) - w / 2, w, z.W)
  const y = place(Number(at.y ?? z.H / 2) + z.s(8), h, z.H)
  return [
    <div className={`absolute left-0 top-0 w-[${z.fullW}px] h-[${z.fullH}px]`} onClick={closeMenu} />,
    <div className={`absolute left-[${z.x + x}px] top-[${z.y + y}px] w-[${w}px] ${h < tall ? `h-[${h}px] overflow-y-auto` : ''} flex flex-col rounded-[${z.s(14)}px] ${t.menu}`} {...scroll}>
      <div className={`shrink-0 flex flex-col gap-[2px] px-[${z.s(14)}px] py-[${z.s(10)}px]`}>
        <span className={`text-[${z.s(17)}px] font-bold truncate`}>{title}</span>
        {said.map((line) => <span className={`text-[${z.s(14)}px] line-clamp-3`}>{line}</span>)}
      </div>
      {items.map((item, i) => (
        <div className={`shrink-0 h-[${itemH}px] flex items-center px-[${z.s(14)}px] text-[${z.s(16)}px] ${t.line} ${i === lit ? t.lit : t.item}`}
          onClick={() => choose(item)}>
          <span className="truncate">{item.label}</span>
        </div>
      ))}
    </div>,
  ]
}

function Setup({ t, z, problem, base }: Look & { problem: string; base: string }) {
  const line = `text-[${z.s(16)}px]`
  return (
    <div className={`absolute left-[${z.x + z.pad}px] top-[${z.y + z.pad}px] w-[${z.W - 2 * z.pad}px] h-[${z.H - 2 * z.pad}px] flex flex-col gap-[${z.s(12)}px] overflow-y-auto`}>
      <span className={`text-[${z.s(24)}px] font-bold`}>{problem ? 'Check Home Assistant' : 'Connect Home Assistant'}</span>
      <span className={line}>{problem || "This scene lists what is wrong in your Home Assistant. It needs two settings, in this scene's settings or saved for every scene under Service keys."}</span>
      <span className={line}>{`Home Assistant URL: ${base ? `now ${base}` : 'its address, such as http://homeassistant.local:8123'}.`}</span>
      <span className={line}>Access token: make a long-lived one in your Home Assistant profile, under Security. The user has to be an administrator.</span>
      <span className={`text-[${z.s(14)}px] ${t.muted}`}>On a frame managed by FrameOS Cloud, also turn on Local network access in the frame's settings.</span>
    </div>
  )
}

// ---------------------------------------------------------------- the scene

const clock = (at: number) => {
  const d = new Date(at)
  return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`
}

export function get(app, context) {
  const z = sizesOf(app, context)
  const t = app.frame.color === false ? HIGH : app.frame.paper === true ? INK : COLOR
  const page = (children) => <div className={`relative w-full h-full overflow-hidden ${t.page}`}>{children}</div>
  const server = serverOf(app.state)
  if (!server) return page(<Setup t={t} z={z} problem="" base="" />)

  // Home Assistant is asked when the interval is over, or Refresh asks. A tap draws what
  // was read before.
  const every = Math.max(60, numberOr(app.state.refreshInterval, 600)) * 1000
  const limits = {
    silentHours: numberOr(app.state.silentHours, 24),
    lowBattery: numberOr(app.state.lowBattery, 20),
    updates: yes(app.state.updates, true),
  }
  const source = `${server.url} ${server.token.slice(-6)} ${JSON.stringify(limits)}`
  const now = Date.now()
  let found = (frameos.recall('source') === source ? frameos.recall('found') : null) as Found | null
  let problem = found ? String(frameos.recall('problem') || '') : ''
  const triedAt = Number(frameos.recall('triedAt') || 0)
  let due = triedAt + every - now
  if (!found || due < 1000 || due > every) {
    const answer = readServer(server, limits)
    problem = answer.problem
    if (answer.found) {
      found = answer.found
      frameos.remember('source', source)
      frameos.remember('found', found as any)
      const { rules, all } = modelOf(app, found, now)
      const kept = keepRules(rules, all, now, found.settled)
      if (kept.length < rules.length) frameos.setState('ignored', writeRules(kept))
    }
    frameos.remember('problem', problem)
    // No answer: asked again in a minute, not after the whole interval.
    due = problem ? Math.min(every, 60000) : every
    frameos.remember('triedAt', now + due - every)
  }
  frameos.setNextSleep(Math.max(1, due / 1000))
  if (!found) return page(<Setup t={t} z={z} problem={problem} base={server.url} />)

  const model = modelOf(app, found, now)
  const { rules, issues } = model
  const sortBy = app.state.sortBy === 'area' ? 'area' : 'severity'
  const showIgnored = app.state.showIgnored === true
  const menu = app.state.menu as any
  const card = menu ? menuOf(app, model, now) : null
  // A press with a key is one in the middle of the element: its menu starts lit.
  const open = (key: string) => (e) => {
    frameos.setState('menu', { key, x: e.x - z.x, y: e.y - z.y })
    frameos.setState('lit', e.key ? 0 : null)
  }

  // The list, no longer than a small board can lay out until asked for more.
  const most = (app.frame.embedded ? 30 : 100) * Math.max(1, Number(app.state.pages) || 1)
  const columns = z.W >= 900 ? 2 : 1
  const grid = `grid grid-cols-${columns} gap-[${z.s(8)}px]`
  const list = [] as any[]
  if (showIgnored) {
    const rows = rules.map((rule) => (
      <Row t={t} z={z} mark={t.plain} icon={rule.what} name={rule.note || rule.ref} text={ruleText(rule, now)} onMenu={open(ruleKey(rule))} />
    ))
    list.push(<div className={grid}>{rows}</div>)
    if (!rows.length) list.push(<span className={`text-[${z.s(16)}px] ${t.muted}`}>Nothing is ignored. Hold a problem to ignore it.</span>)
  } else {
    let left = most
    for (const group of grouped(issues, sortBy)) {
      if (left <= 0) break
      const shown = group.issues.slice(0, left)
      left -= shown.length
      list.push(
        <div key={group.title} className={`flex flex-col gap-[${z.s(8)}px]`}>
          <span className={`text-[${z.s(15)}px] font-bold truncate`}>{`${group.title} (${group.issues.length})`}</span>
          <div className={grid}>
            {shown.map((issue) => (
              <Row key={issue.key} t={t} z={z} mark={t.marks[issue.severity]} icon={issue.kind} name={issue.name}
                text={[sortBy === 'area' ? '' : issue.room, issue.kind === 'integration' && issue.more ? issue.more : textOf(issue, now)].filter(Boolean).join(' · ')}
                side={sortBy === 'area' && !z.narrow ? SEVERITIES[issue.severity] : ''} onMenu={open(issue.key)} />
            ))}
          </div>
        </div>,
      )
    }
    if (issues.length > most)
      list.push(<Chip t={t} z={z} label={`Show more (${issues.length - most})`} onClick={() => frameos.setState('pages', (Number(app.state.pages) || 1) + 1)} />)
    if (!issues.length)
      list.push(
        <div className={`flex flex-col items-center gap-[${z.s(12)}px] py-[${z.s(40)}px]`}>
          <Mark look={t.good} z={z} icon="check" big />
          <span className={`text-[${z.s(24)}px] font-bold`}>No problems</span>
          <span className={`text-[${z.s(16)}px] ${t.muted}`}>{`${found.entities} entities checked`}</span>
        </div>,
      )
    if (found.untold)
      list.push(<span className={`text-[${z.s(14)}px] ${t.muted}`}>{`${found.untold} more entities have a problem. The list stops here.`}</span>)
    if (found.entriesUnread)
      list.push(<span className={`text-[${z.s(14)}px] ${t.muted}`}>{`${INTEGRATIONS} were not checked: Home Assistant did not list them.`}</span>)
  }

  const age = now - found.at
  const sub = showIgnored ? 'Hold one to stop ignoring it' : `${found.entities} entities, ${age > every * 2 ? `read ${lasting(age)} ago` : `read at ${clock(found.at)}`}`
  const sort = (by: string) => () => frameos.setState('sortBy', by)
  const title = showIgnored ? 'Ignored' : !issues.length ? 'Home Assistant' : issues.length === 1 ? '1 problem' : `${issues.length} problems`
  const go = (ignored: boolean) => () => frameos.setState('showIgnored', ignored)
  return page([
    <div className={`absolute left-[${z.x + z.pad}px] top-[${z.y + z.pad}px] w-[${z.W - 2 * z.pad}px] h-[${z.H - 2 * z.pad}px] flex flex-col gap-[${z.s(10)}px]`}>
      <div className={`shrink-0 flex items-center gap-[${z.s(8)}px]`}>
        {showIgnored ? <Chip t={t} z={z} icon="back" onClick={go(false)} /> : null}
        <div className="flex-1 min-w-0 flex flex-col">
          <span className={`text-[${z.s(22)}px] font-bold leading-tight truncate`}>{title}</span>
          <span className={`text-[${z.s(13)}px] truncate ${t.muted}`}>{sub}</span>
        </div>
        {showIgnored ? null : <Chip t={t} z={z} icon="refresh" onClick={() => frameos.remember('triedAt', 0)} />}
      </div>
      {showIgnored ? null : (
        <div className={`shrink-0 flex items-center gap-[${z.s(8)}px]`}>
          <Chip t={t} z={z} label={z.narrow ? 'Severity' : 'By severity'} on={sortBy === 'severity'} onClick={sort('severity')} />
          <Chip t={t} z={z} label={z.narrow ? 'Area' : 'By area'} on={sortBy === 'area'} onClick={sort('area')} />
          <div className="flex-1" />
          <Chip t={t} z={z} icon={z.narrow ? 'device' : undefined} label={z.narrow ? String(rules.length) : `Ignored (${rules.length})`} onClick={go(true)} />
        </div>
      )}
      {problem ? <span className={`shrink-0 rounded-[${z.s(10)}px] px-[${z.s(12)}px] py-[${z.s(8)}px] text-[${z.s(14)}px] line-clamp-2 ${t.banner}`}>{problem}</span> : null}
      <div className={`flex-1 min-h-0 flex flex-col gap-[${z.s(12)}px] pr-[${z.s(8)}px] overflow-y-auto`}>{list}</div>
    </div>,
    card ? <Menu t={t} z={z} at={menu} lit={numberOr(app.state.lit, -1)} {...card} /> : null,
  ])
}
