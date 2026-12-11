// The weather from Open-Meteo in the scene's layout (its Mode): one panel that
// fills the frame, the current conditions over a forecast ("stacked"), or the
// current conditions over the hours over the days ("full"). The forecast
// (openMeteo.ts), the icon set (icons.ts) and the panel that draws one of the
// three (panel.ts) are modules, each called through its own get() with the
// config it reads; this file says which panels, where, and with what.
import { get as openMeteo } from './openMeteo'
import { get as iconSet } from './icons'
import { get as panel, column } from './panel'

const QUARTER = 15 * 60 * 1000

// The forecast for the scene's place, units and language, asked once in a
// quarter of an hour. An answer that is an error is not kept: the next render
// asks again.
function forecast(app: FrameOSApp) {
  const state = app.state
  const config = {
    location: state.location,
    forecastDays: 7,
    language: state.language,
    temperatureUnit: state.temperatureUnit,
    windSpeedUnit: state.windSpeedUnit,
    precipitationUnit: state.precipitationUnit,
  }
  const asked = JSON.stringify(config)
  const kept = frameos.recall('weather')
  if (kept && kept.asked === asked && Date.now() - kept.at < QUARTER) {
    return kept.weather
  }
  const weather = openMeteo({ ...app, config })
  if (weather && !weather.error) {
    frameos.remember('weather', { asked, at: Date.now(), weather })
  }
  return weather
}

// The rows of a layout, top to bottom: each its share of the height and the
// panel's config for it. roundTop is where the row starts, as a share of the
// frame's height: on a round panel the row follows the circle from there.
function rowsFor(state: any, round: boolean): [number, any][] {
  const hourly = { hours: state.hours, showValues: state.showHourlyValues, showGraph: state.showHourlyGraph }
  if (state.mode === 'full') {
    return [
      [5, { mode: 'current', showLocation: true, showDetails: true, roundTop: 0 }],
      [4, { ...hourly, mode: 'hourly', showLocation: false, roundTop: 0.3846 }],
      [4, { days: state.days, mode: 'daily', showLocation: false, roundTop: 0.6923 }],
    ]
  }
  // A round panel's stacked mode is one panel: the forecast around the circle.
  if (state.mode === 'stacked' && !round) {
    return [
      [2, { mode: 'current', roundTop: 0 }],
      [3, { ...hourly, days: state.days, mode: state.stackedMode, showLocation: false, roundTop: 0.4 }],
    ]
  }
  return [[1, { ...hourly, days: state.days, mode: state.mode, stackedMode: state.stackedMode }]]
}

export function get(app: FrameOSApp, context: FrameOSContext) {
  const W = context.imageWidth || app.frame.width
  const H = context.imageHeight || app.frame.height
  const state = app.state
  const lowContrast = state.lowContrast === true
  const shared = {
    weather: forecast(app),
    icons: iconSet({ ...app, config: { lowContrast } }),
    lowContrast,
    language: state.language,
  }
  const rows = rowsFor(state, context.round === true)
  const total = rows.reduce((sum, row) => sum + row[0], 0)
  // One panel draws the round frame's whole picture; a row of several never does.
  const room = { ...context, round: rows.length === 1 && context.round === true }
  const heights: number[] = []
  let top = 0
  const panels = rows.map(([share, config], i) => {
    // Whole pixels a row, the last one what is left.
    const height = i === rows.length - 1 ? H - top : Math.round((H * share) / total)
    heights.push(height)
    top += height
    return panel({ ...app, config: { ...shared, ...config, width: W, height } }, room)
  })
  return column(panels, heights, W)
}
