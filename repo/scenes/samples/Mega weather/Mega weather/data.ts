// The weather of one place, from Open-Meteo (no key): now, the next 48 hours,
// ten days, the rain by the quarter hour, and the air. Times come as the
// place's own wall clock and are kept so, as milliseconds read as UTC: `now`
// is on the same clock, so the frame's time zone never matters.

export const wall = (text: string) =>
  Date.UTC(+text.slice(0, 4), +text.slice(5, 7) - 1, +text.slice(8, 10), +(text.slice(11, 13) || 0), +(text.slice(14, 16) || 0))

function findPlace(query: string) {
  const pair = query.match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/)
  if (pair) return { query, name: query, latitude: +pair[1], longitude: +pair[2] }
  const known = frameos.recall('place')
  if (known && known.query === query) return known
  const answer = frameos.fetchJson('https://geocoding-api.open-meteo.com/v1/search?count=1&format=json&name=' + encodeURIComponent(query))
  const hit = answer?.results?.[0]
  if (!hit) throw new Error('Place not found: ' + query)
  const place = { query, name: hit.name, latitude: hit.latitude, longitude: hit.longitude }
  frameos.remember('place', place)
  return place
}

// The air is an extra: without it the page is drawn all the same.
function airOf(at: string) {
  try {
    return frameos.fetchJson(
      'https://air-quality-api.open-meteo.com/v1/air-quality?' + at +
        '&current=european_aqi,pm10,pm2_5,nitrogen_dioxide,ozone,alder_pollen,birch_pollen,grass_pollen,mugwort_pollen,ragweed_pollen,olive_pollen',
    )?.current
  } catch (error) {
    frameos.log('No air quality: ' + error)
    return null
  }
}

export function load(state: any) {
  const query = String(state.location || '').trim()
  if (!query) throw new Error('Set a location')
  const place = findPlace(query)
  const at = `latitude=${place.latitude}&longitude=${place.longitude}&timezone=auto`
  const data = frameos.fetchJson(
    `https://api.open-meteo.com/v1/forecast?${at}&forecast_days=10&forecast_hours=48&forecast_minutely_15=12` +
      `&temperature_unit=${state.temperatureUnit === 'fahrenheit' ? 'fahrenheit' : 'celsius'}` +
      `&wind_speed_unit=${state.windSpeedUnit || 'kmh'}&precipitation_unit=${state.precipitationUnit || 'mm'}` +
      '&current=temperature_2m,relative_humidity_2m,apparent_temperature,is_day,precipitation,weather_code,cloud_cover,' +
      'pressure_msl,wind_speed_10m,wind_direction_10m,wind_gusts_10m,dew_point_2m,visibility' +
      '&hourly=temperature_2m,precipitation,weather_code,wind_speed_10m,wind_direction_10m,is_day,pressure_msl' +
      '&minutely_15=precipitation' +
      '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max,' +
      'sunrise,sunset,uv_index_max,wind_speed_10m_max,sunshine_duration,daylight_duration',
  )
  if (!data?.current || !data.hourly || !data.daily) throw new Error(data?.reason || 'No forecast for ' + query)
  return { place, data, air: airOf(at), now: Date.now() + (data.utc_offset_seconds || 0) * 1000 }
}

export type Kind = 'clear' | 'partly' | 'cloudy' | 'fog' | 'rain' | 'snow' | 'storm'

export function kindOf(code: number): Kind {
  if (code <= 1) return 'clear'
  if (code === 2) return 'partly'
  if (code === 3) return 'cloudy'
  if (code <= 48) return 'fog'
  if (code >= 95) return 'storm'
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return 'snow'
  return 'rain'
}

const WORDS: Record<number, string> = {
  0: 'Clear', 1: 'Mostly clear', 2: 'Partly cloudy', 3: 'Overcast', 45: 'Fog', 48: 'Freezing fog',
  51: 'Light drizzle', 53: 'Drizzle', 55: 'Heavy drizzle', 56: 'Freezing drizzle', 57: 'Freezing drizzle',
  61: 'Light rain', 63: 'Rain', 65: 'Heavy rain', 66: 'Freezing rain', 67: 'Freezing rain',
  71: 'Light snow', 73: 'Snow', 75: 'Heavy snow', 77: 'Snow grains', 80: 'Light showers', 81: 'Showers', 82: 'Heavy showers',
  85: 'Snow showers', 86: 'Heavy snow showers', 95: 'Thunderstorm', 96: 'Thunderstorm, hail', 99: 'Thunderstorm, hail',
}
export const wordsFor = (code: number) => WORDS[code] || 'Weather'
