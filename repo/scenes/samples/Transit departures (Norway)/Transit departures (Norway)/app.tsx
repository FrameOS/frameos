// @name Transit departures (Norway)
// @background #0f172a
// @refresh 60
// The next departures from one or two stops anywhere in Norway, as a station
// board: bus, tram, metro, train and boat, each line in its color, where it
// goes and the minutes until it leaves. From Entur's journey planner (no key
// needed), live where the operator predicts it, with delays and
// cancellations. A stop is found by its name once; the last good departures
// are kept on disk (the private `board` field), and an error says what went
// wrong.
import { due, loadBoard, stopOf } from './board'
import { entur, enturStopId } from './entur'
import { refreshStops } from './json'
import { drawBoard, setupCard } from './ui'

const TITLE = 'Transit departures'

export function get(app: FrameOSApp, context: FrameOSContext) {
  const stops = [stopOf(app.state.stop), stopOf(app.state.stop2)].filter((stop) => stop.query)
  if (!stops.length) {
    return setupCard(app, context, TITLE, 'Add a stop in the scene settings: its name as Entur knows it ("Jernbanetorget") or its NSR:StopPlace id.')
  }
  const queries = stops.map((stop) => stop.query)
  const key = queries.join('/')
  const now = Date.now()
  let board = loadBoard(app, key)
  if (due(board, now)) {
    board = refreshStops(key, board, now, queries, (query, names) => {
      // A name is looked up once and kept with the board.
      const found = names[query] || (names[query] = enturStopId(query))
      const stop = entur(found.id, now)
      return { name: found.name || stop.name, list: stop.list }
    })
  }
  return drawBoard(app, context, { provider: 'Entur', title: TITLE, labels: stops.map((stop) => stop.label), queries, board })
}
