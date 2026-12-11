// A place name to where it is, from Open-Meteo's geocoder (no key needed);
// "latitude, longitude" is taken as it is.

function lookUp(query: string) {
  const pair = query.match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/)
  if (pair) {
    return { name: '', latitude: Number(pair[1]), longitude: Number(pair[2]) }
  }
  const answer = frameos.fetchJson(
    'https://geocoding-api.open-meteo.com/v1/search?count=1&format=json&name=' + encodeURIComponent(query),
  )
  const hit = answer && answer.results && answer.results[0]
  if (!hit) {
    throw new Error('Place not found: ' + query)
  }
  return { name: hit.name || query, latitude: hit.latitude, longitude: hit.longitude }
}

// Where the scene's `location` is, asked once a day.
export function placeOf(app: FrameOSApp) {
  const query = String(app.state.location || '').trim()
  if (!query) {
    throw new Error('Set a location')
  }
  const kept = frameos.recall('place')
  if (kept && kept.query === query && Date.now() - kept.at < 24 * 3600 * 1000) {
    return kept.place
  }
  const place = lookUp(query)
  frameos.remember('place', { query, at: Date.now(), place })
  return place
}
