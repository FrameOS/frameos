// Entur's journey planner (api.entur.io): every operator in Norway, by bus,
// tram, metro, train and boat. A stop place or a quay by its id
// (NSR:StopPlace:58366) or by its name, looked up once. No key; Entur asks
// every client to say who it is in ET-Client-Name.
import { hex, type Departure, type Stop } from './board'
import { getJson, when } from './json'

const CLIENT = 'frameos-transitdepartures'

export function enturStopId(stop: string): { id: string; name: string } {
  const text = stop.trim()
  if (/^NSR:(StopPlace|Quay):\d+$/.test(text)) return { id: text, name: '' }
  const found = getJson(`https://api.entur.io/geocoder/v1/autocomplete?text=${encodeURIComponent(text)}&layers=venue&size=1&lang=en`, {
    headers: { 'ET-Client-Name': CLIENT },
  })
  const place = found?.features?.[0]?.properties
  if (!place?.id) throw new Error(`no stop called "${text}"`)
  return { id: place.id, name: place.name || place.label || text }
}

// A line with no color of its own takes its kind's.
const MODES: Record<string, string> = { metro: 'EC700C', tram: '0B91EF', rail: '2C3E50', bus: 'E60000', water: '0073A8', coach: '6E3F8C' }

export function entur(id: string, now: number): Stop {
  const quay = id.indexOf(':Quay:') > 0
  const calls =
    'estimatedCalls(numberOfDepartures: 24, timeRange: 72000, includeCancelledTrips: true) { realtime cancellation aimedDepartureTime expectedDepartureTime ' +
    'destinationDisplay { frontText } quay { publicCode } serviceJourney { line { publicCode name transportMode presentation { colour textColour } } } }'
  const query = `{ place: ${quay ? 'quay' : 'stopPlace'}(id: ${JSON.stringify(id)}) { name ${calls} } }`
  const doc = getJson('https://api.entur.io/journey-planner/v3/graphql', {
    method: 'POST',
    headers: { 'ET-Client-Name': CLIENT, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query }),
  })
  if (doc?.errors?.length) throw new Error(String(doc.errors[0]?.message || 'Entur refused the query'))
  const place = doc?.data?.place
  if (!place) throw new Error(`no stop with the id ${id}`)
  const list: Departure[] = []
  for (const call of place.estimatedCalls || []) {
    const line = call.serviceJourney?.line || {}
    const mode = String(line.transportMode || '')
    const aimed = when(call.aimedDepartureTime)
    const expected = when(call.expectedDepartureTime)
    const at = expected > 0 ? expected : aimed
    if (!(at > 0)) continue
    const live = call.realtime === true
    const code = call.quay?.publicCode ? String(call.quay.publicCode) : ''
    list.push({
      line: String(line.publicCode || line.name || '').slice(0, 12),
      color: hex(line.presentation?.colour) || MODES[mode] || '',
      text: hex(line.presentation?.textColour),
      to: call.destinationDisplay?.frontText || '',
      at,
      live,
      delay: live && aimed > 0 ? Math.round((expected - aimed) / 1000) : null,
      gone: call.cancellation === true,
      where: code && !quay ? `${mode === 'rail' || mode === 'metro' ? 'Platform' : 'Stop'} ${code}` : '',
    })
  }
  list.sort((x, y) => x.at - y.at)
  return { name: place.name || id, list }
}
