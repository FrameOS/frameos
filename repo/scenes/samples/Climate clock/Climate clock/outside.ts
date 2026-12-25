// The weather outside, from the network (Open-Meteo, no key): the temperature
// and humidity of one place now. It is asked for every half hour, ten minutes
// after an answer that did not come, and one older than three hours is not
// shown any more. What the frame itself measures is frameos.climate()'s.

const MINUTE = 60000

export type Outside = { name: string; temperature: number | null; humidity: number | null; problem: string }

function findPlace(query: string, known: any) {
  const pair = query.match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/)
  if (pair) return { name: query, latitude: +pair[1], longitude: +pair[2] }
  if (known) return known
  const hit = frameos.fetchJson('https://geocoding-api.open-meteo.com/v1/search?count=1&format=json&name=' + encodeURIComponent(query))?.results?.[0]
  return hit ? { name: hit.name, latitude: hit.latitude, longitude: hit.longitude } : null
}

/** The air at `query` (a place's name, or "latitude, longitude"), Celsius and percent. */
export function outside(query: string, now: number): Outside {
  const last: any = frameos.recall('outside')
  const kept: any = last && last.query === query ? last : { query, tried: 0, at: 0 }
  const age = now - kept.tried
  if (age < 0 || age >= (kept.problem ? 10 : 30) * MINUTE) {
    kept.tried = now
    try {
      kept.place = findPlace(query, kept.place)
      kept.problem = kept.place ? '' : 'not found'
      if (kept.place) {
        const { latitude, longitude } = kept.place
        const air = frameos.fetchJson(`https://api.open-meteo.com/v1/forecast?latitude=${latitude}&longitude=${longitude}&current=temperature_2m,relative_humidity_2m`)?.current
        if (typeof air?.temperature_2m !== 'number') throw new Error('No weather for ' + query)
        kept.at = now
        kept.temperature = air.temperature_2m
        kept.humidity = air.relative_humidity_2m
      }
    } catch (error) {
      frameos.log('No weather outside: ' + error)
      kept.problem = 'no answer'
    }
    frameos.remember('outside', kept)
  }
  const good = kept.at > 0 && now - kept.at < 180 * MINUTE
  return {
    name: kept.place?.name || query,
    temperature: good ? kept.temperature : null,
    humidity: good ? kept.humidity ?? null : null,
    problem: good ? '' : kept.problem,
  }
}
