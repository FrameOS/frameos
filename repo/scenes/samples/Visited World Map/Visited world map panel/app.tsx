import { COUNTRY_PATHS } from './countries'

const TOTAL_COUNTRIES = 249

function parseVisited(text) {
  const visited = {}
  const parts = String(text || '').toUpperCase().split(/[^A-Z]+/)
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].length === 2) visited[parts[i]] = true
  }
  return visited
}

function daysUntil(dateText) {
  const match = String(dateText || '').match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (!match) return { show: true, label: 'SET TRIP DATE' }
  const target = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  const days = Math.ceil((target - Date.now()) / 86400000)
  if (days <= 0) return { show: false, label: '' }
  return { show: true, label: days === 1 ? '1 DAY' : `${days} DAYS` }
}

function paletteFor(theme) {
  const palettes = {
    classic: { bg: '#ffffff', land: '#ffffff', visited: '#000000', stroke: '#000000', text: '#000000', border: '#000000' },
    atlas: { bg: '#f6efe1', land: '#fffaf0', visited: '#2f6f73', stroke: '#203a43', text: '#17252a', border: '#203a43' },
    midnight: { bg: '#0f172a', land: '#1e293b', visited: '#f59e0b', stroke: '#e2e8f0', text: '#f8fafc', border: '#94a3b8' },
    forest: { bg: '#eef7ed', land: '#fbfff8', visited: '#2f7d32', stroke: '#234427', text: '#14331a', border: '#2f4f2f' },
    terracotta: { bg: '#fff1e6', land: '#fffaf5', visited: '#b85c38', stroke: '#5a2e2a', text: '#3f241f', border: '#7a3d2c' },
    plum: { bg: '#f5eef8', land: '#fffaff', visited: '#6d4c8d', stroke: '#31213f', text: '#241631', border: '#513269' },
    ocean: { bg: '#eaf6f8', land: '#fbffff', visited: '#0f766e', stroke: '#134e4a', text: '#0b2f33', border: '#155e75' },
    graphite: { bg: '#f2f2f0', land: '#ffffff', visited: '#3f3f46', stroke: '#18181b', text: '#18181b', border: '#27272a' },
    candy: { bg: '#fff0f5', land: '#fffafd', visited: '#db2777', stroke: '#831843', text: '#4a1730', border: '#be185d' },
    blue: { bg: '#eef4ff', land: '#ffffff', visited: '#2563eb', stroke: '#1e3a8a', text: '#172554', border: '#1d4ed8' }
  }
  return palettes[String(theme || 'classic').toLowerCase()] || palettes.classic
}

function fitTextSize(text, maxWidth, preferred) {
  return Math.max(preferred * 0.55, Math.min(preferred, maxWidth / Math.max(1, String(text).length * 0.56)))
}

// A round panel: the border is a circle, its visited share a ring along it,
// the destination and the countdown in the arc at the top, the map in the
// widest 2:1 box the circle holds, and the tally in the arc at the bottom.
function roundMap(app, W, H) {
  const cx = W / 2, cy = H / 2, r = Math.min(W, H) / 2, R = r - 12
  const unit = Math.min(W, H) / 100
  const lineWeight = Math.max(0.5, Math.min(5, Number(app.config.lineWeight || 2)))
  const palette = paletteFor(app.config.theme)
  const visited = parseVisited(app.config.visitedCountries)
  const count = Object.keys(visited).length
  const share = Math.min(1, count / TOTAL_COUNTRIES)
  const percent = Math.round(share * 100)
  const next = String(app.config.nextDestination || 'Next destination')
  const countdown = daysUntil(app.config.tripStartDate)
  const showBorder = String(app.config.showBorder == null ? 'true' : app.config.showBorder) !== 'false'
  const chord = (dy) => 2 * Math.sqrt(Math.max(0, R * R - dy * dy))
  const mapW = Math.floor(R * 1.72)
  const mapH = mapW / MAP_RATIO
  const mapX = cx - mapW / 2
  const mapY = cy - mapH / 2 + unit
  const titleY = cy - R * 0.62
  const titleSize = fitTextSize(next, chord(R * 0.62 + unit * 5) * 0.92, unit * 5.2)
  const smallSize = Math.max(14, unit * 3.2)
  const statSize = unit * 6
  const ringR = r - 7
  const a = share * 2 * Math.PI
  const arc = `M ${cx} ${cy - ringR} A ${ringR} ${ringR} 0 ${share > 0.5 ? 1 : 0} 1 ${(cx + ringR * Math.sin(a)).toFixed(1)} ${(cy - ringR * Math.cos(a)).toFixed(1)}`
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H}>
      <rect x="0" y="0" width={W} height={H} fill={palette.bg} />
      {showBorder && <circle cx={cx} cy={cy} r={ringR} fill="none" stroke={palette.border} strokeWidth={Math.max(2, lineWeight * unit * 0.35)} />}
      {share > 0 && share < 1 ? <path d={arc} fill="none" stroke={palette.visited} strokeWidth={8} strokeLinecap="round" /> : null}
      {share >= 1 ? <circle cx={cx} cy={cy} r={ringR} fill="none" stroke={palette.visited} strokeWidth={8} /> : null}
      <text x={cx} y={titleY} fontFamily="PT Sans" fontSize={titleSize} fontWeight="700" textAnchor="middle" fill={palette.text}>{next}</text>
      {countdown.show && (
        <text x={cx} y={titleY + smallSize * 1.5} fontFamily="PT Sans" fontSize={smallSize} fontWeight="700" textAnchor="middle" fill={palette.text}>{countdown.label === 'SET TRIP DATE' ? countdown.label : `${countdown.label} TO GO`}</text>
      )}
      {worldMap(mapX, mapY, mapW, palette, visited, lineWeight)}
      <text x={cx} y={cy + R * 0.7} fontFamily="PT Sans" fontSize={statSize} fontWeight="700" textAnchor="middle" fill={palette.visited}>{percent}%</text>
      <text x={cx} y={cy + R * 0.7 + smallSize * 1.4} fontFamily="PT Sans" fontSize={smallSize} fontWeight="700" textAnchor="middle" fill={palette.text}>{count}/{TOTAL_COUNTRIES} VISITED</text>
    </svg>
  )
}

// The map's lines in their 360x180 space: the land runs from y 6 (the north of
// Greenland) to 174.3, where Antarctica's outline closes with a straight line
// across the whole map. The map is drawn from 6 to that line, which is painted
// over, so it is not taken for a rule under the map.
const MAP_TOP = 6
const MAP_BOTTOM = 174.3
const MAP_RATIO = 360 / (MAP_BOTTOM - MAP_TOP)

function worldMap(x, y, w, palette, visited, lineWeight) {
  const k = w / 360
  const strokeWidth = (0.5 * lineWeight) / k
  return (
    <g transform={`translate(${x} ${y}) scale(${k}) translate(0 ${-MAP_TOP})`}>
      {Object.keys(COUNTRY_PATHS).map((code) => (
        <path d={COUNTRY_PATHS[code]} fill={visited[code] ? palette.visited : palette.land} stroke={palette.stroke} strokeWidth={strokeWidth} />
      ))}
      <rect x={-strokeWidth} y={174.7 - strokeWidth - 1.5 / k} width={360 + strokeWidth * 2} height={180 - 174.7 + strokeWidth * 2 + 1.5 / k} fill={palette.bg} />
    </g>
  )
}

// Words broken into lines no wider than `width` at `size` (an estimate of the
// face's widths: whole words only, never cut).
function wrap(text, width, size) {
  const most = Math.max(1, Math.floor(width / (size * 0.56)))
  const lines = []
  for (const word of String(text).split(/\s+/).filter(Boolean)) {
    const last = lines[lines.length - 1]
    if (last !== undefined && (last + ' ' + word).length <= most) lines[lines.length - 1] = last + ' ' + word
    else lines.push(word)
  }
  return lines
}

// The biggest size up to `preferred` at which the text takes `maxLines` lines
// or fewer of `width`, and its lines.
function fitLines(text, width, preferred, least, maxLines) {
  let size = preferred
  let lines = wrap(text, width, size)
  while (size > least && (lines.length > maxLines || lines.some((line) => line.length * size * 0.56 > width))) {
    size = Math.max(least, size * 0.94)
    lines = wrap(text, width, size)
  }
  return { size, lines }
}

function Lines({ x, y, lines, size, anchor, fill, lead = 1.18 }) {
  return (
    <g>
      {lines.map((line, i) => (
        <text x={x} y={y + size + i * size * lead} fontFamily="PT Sans" fontSize={size} fontWeight="700" textAnchor={anchor} fill={fill}>{line}</text>
      ))}
    </g>
  )
}

// A tall or square panel: the destination, the countdown, the map across the
// panel's width, and the share visited, one under the other and spread over
// the height; the words smaller where a square leaves them less room.
function tallMap(app, W, H, facts) {
  const { palette, visited, count, percent, next, countdown, lineWeight, showBorder } = facts
  const u = W / 100
  const margin = u * 4
  const borderWidth = Math.max(2, lineWeight * u * 0.35)
  const pad = u * 2.5
  const innerW = W - 2 * (margin + pad)
  const room = H - 2 * (margin + pad)
  const mapW = innerW
  const mapH = mapW / MAP_RATIO
  const countText = countdown.label === 'SET TRIP DATE' ? countdown.label : `${countdown.label} TO GO`
  const sized = (f) => {
    const title = fitLines(next, innerW, u * 7.5 * f, Math.max(12, u * 4 * f), 2)
    const countSize = Math.max(12, u * 6.2 * f)
    const statSize = Math.max(24, u * 19 * f)
    const visitSize = Math.max(12, u * 5 * f)
    const titleH = title.lines.length * title.size * 1.18 + title.size * 0.3
    const countH = countdown.show ? countSize * 1.5 : 0
    const statH = statSize + visitSize * 1.6
    return { title, countSize, statSize, visitSize, titleH, countH, statH, total: titleH + countH + mapH + statH }
  }
  let f = 1
  let fit = sized(f)
  while (f > 0.5 && fit.total > room - u * 8) {
    f *= 0.94
    fit = sized(f)
  }
  const { title, countSize, statSize, visitSize, titleH, countH, statH } = fit
  const gap = Math.max(u * 2, (room - titleH - countH - mapH - statH) / 4)
  let y = margin + pad + gap
  const titleY = y
  y += titleH
  const countY = y
  y += countH + gap
  const mapY = y
  y += mapH + gap
  const statY = y
  const cx = W / 2
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H}>
      <rect x="0" y="0" width={W} height={H} fill={palette.bg} />
      {showBorder && <rect x={margin} y={margin} width={W - margin * 2} height={H - margin * 2} fill="none" stroke={palette.border} strokeWidth={borderWidth} />}
      <Lines x={cx} y={titleY - title.size * 0.2} lines={title.lines} size={title.size} anchor="middle" fill={palette.text} />
      {countdown.show && (
        <text x={cx} y={countY + countSize} fontFamily="PT Sans" fontSize={countSize} fontWeight="700" textAnchor="middle" fill={palette.text}>{countText}</text>
      )}
      {worldMap(margin + pad, mapY, mapW, palette, visited, lineWeight)}
      <text x={cx} y={statY + statSize * 0.86} fontFamily="PT Sans" fontSize={statSize} fontWeight="700" textAnchor="middle" fill={palette.visited}>{percent}%</text>
      <text x={cx} y={statY + statSize + visitSize * 1.3} fontFamily="PT Sans" fontSize={visitSize} fontWeight="700" textAnchor="middle" fill={palette.text}>{count}/{TOTAL_COUNTRIES} VISITED</text>
    </svg>
  )
}

// A very wide panel (a strip): the map in the middle at the full height, the
// destination and the countdown left of it, the share visited right of it.
function stripMap(app, W, H, facts) {
  const { palette, visited, count, percent, next, countdown, lineWeight, showBorder } = facts
  const u = H / 100
  const margin = u * 4
  const borderWidth = Math.max(2, lineWeight * u * 0.35)
  const pad = u * 5
  const mapW = Math.min((H - 2 * (margin + pad)) * MAP_RATIO, W * 0.55)
  const mapH = mapW / MAP_RATIO
  const mapX = (W - mapW) / 2
  const mapY = (H - mapH) / 2
  const sideW = mapX - margin - pad * 2
  const title = fitLines(next, sideW, Math.max(13, u * 8), 11, 3)
  const small = Math.max(11, u * 5)
  const big = Math.min(u * 14, sideW / 3.2)
  const left = margin + pad
  const right = W - margin - pad
  const blockH = title.lines.length * title.size * 1.18 + (countdown.show ? small * 1.6 + big * 1.1 : 0)
  const top = (H - blockH) / 2
  const countTop = top + title.lines.length * title.size * 1.18 + small * 0.6
  const statTop = (H - (big + small * 1.6)) / 2
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H}>
      <rect x="0" y="0" width={W} height={H} fill={palette.bg} />
      {showBorder && <rect x={margin} y={margin} width={W - margin * 2} height={H - margin * 2} fill="none" stroke={palette.border} strokeWidth={borderWidth} />}
      <Lines x={left} y={top - title.size * 0.2} lines={title.lines} size={title.size} anchor="start" fill={palette.text} />
      {countdown.show && (
        <g>
          <text x={left} y={countTop + small} fontFamily="PT Sans" fontSize={small} fontWeight="700" fill={palette.text}>{countdown.label === 'SET TRIP DATE' ? '' : 'TIME TO GO'}</text>
          <text x={left} y={countTop + small * 1.4 + big * 0.86} fontFamily="PT Sans" fontSize={countdown.label === 'SET TRIP DATE' ? small : big * 0.7} fontWeight="700" fill={palette.text}>{countdown.label}</text>
        </g>
      )}
      {worldMap(mapX, mapY, mapW, palette, visited, lineWeight)}
      <text x={right} y={statTop + big * 0.86} fontFamily="PT Sans" fontSize={big} fontWeight="700" textAnchor="end" fill={palette.visited}>{percent}%</text>
      <text x={right} y={statTop + big + small * 1.3} fontFamily="PT Sans" fontSize={small} fontWeight="700" textAnchor="end" fill={palette.text}>{count}/{TOTAL_COUNTRIES} VISITED</text>
    </svg>
  )
}

export function get(app, context) {
  if (context && context.round === true) return roundMap(app, context.imageWidth, context.imageHeight)
  const W = app.frame.width
  const H = app.frame.height
  const lineWeight = Math.max(0.5, Math.min(5, Number(app.config.lineWeight || 2)))
  const facts = {
    palette: paletteFor(app.config.theme),
    visited: parseVisited(app.config.visitedCountries),
    count: 0,
    percent: 0,
    next: String(app.config.nextDestination || 'Next destination'),
    countdown: daysUntil(app.config.tripStartDate),
    lineWeight,
    showBorder: String(app.config.showBorder == null ? 'true' : app.config.showBorder) !== 'false',
  }
  facts.count = Object.keys(facts.visited).length
  facts.percent = Math.round((facts.count / TOTAL_COUNTRIES) * 100)
  if (W / H < 1.25) return tallMap(app, W, H, facts)
  if (W / H > 2.2) return stripMap(app, W, H, facts)
  const { palette, visited, count, percent, next, countdown, showBorder } = facts
  const unit = Math.min(W, H) / 100
  const margin = unit * 4
  const titleSize = fitTextSize(next, W * 0.55, Math.max(13, unit * 4.4))
  // The share visited is the scene's one number: big under the map's left
  // end, as a tall panel has it under the map, and the words around it read
  // from across a room.
  const smallSize = Math.max(12, unit * 3.6)
  const statSize = Math.max(22, unit * 9)
  const visitSize = Math.max(12, statSize * 0.4)
  const topH = Math.max(margin + Math.max(titleSize, smallSize * 2.2) + unit * 2, unit * 12)
  const bottomH = Math.max(statSize * 1.2 + margin, unit * 8)
  // The map stays off the border's line: Alaska and the Far East whole.
  const inset = margin + Math.max(2, lineWeight * unit * 0.35) + unit * 2
  const availableW = W - inset * 2
  const availableH = H - topH - bottomH
  const mapW = Math.min(availableW, availableH * MAP_RATIO)
  const mapH = mapW / MAP_RATIO
  const mapX = (W - mapW) / 2
  const mapY = topH + (availableH - mapH) / 2

  return (
    <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H}>
      <rect x="0" y="0" width={W} height={H} fill={palette.bg} />
      {showBorder && <rect x={margin} y={margin} width={W - margin * 2} height={H - margin * 2} fill="none" stroke={palette.border} strokeWidth={Math.max(2, lineWeight * unit * 0.35)} />}
      <text x={margin * 1.8} y={margin + titleSize} fontFamily="PT Sans" fontSize={titleSize} fontWeight="700" fill={palette.text}>{next}</text>
      {countdown.show && (
        <g>
          <text x={W - margin * 1.8} y={margin + smallSize} fontFamily="PT Sans" fontSize={smallSize} fontWeight="700" textAnchor="end" fill={palette.text}>TIME TO GO</text>
          <text x={W - margin * 1.8} y={margin + smallSize * 2.35} fontFamily="PT Sans" fontSize={smallSize * 1.05} fontWeight="700" textAnchor="end" fill={palette.text}>{countdown.label}</text>
        </g>
      )}
      {worldMap(mapX, mapY, mapW, palette, visited, lineWeight)}
      <text x={margin * 1.8} y={H - margin - statSize * 0.18} fontFamily="PT Sans" fontSize={statSize} fontWeight="700" fill={palette.visited}>{percent}%</text>
      <text x={margin * 1.8 + statSize * (String(percent).length * 0.56 + 0.95) + unit * 1.5} y={H - margin - statSize * 0.25} fontFamily="PT Sans" fontSize={visitSize} fontWeight="700" fill={palette.text}>{count}/{TOTAL_COUNTRIES} VISITED</text>
    </svg>
  )
}
