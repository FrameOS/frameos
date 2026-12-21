import type { MetricsType } from '../types'

/** A metric's time in epoch ms. A backend's timestamps carry no zone: they are UTC. */
export function parseMetricTimestamp(timestamp: string): number {
  const hasTimeZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(timestamp)
  return Date.parse(hasTimeZone ? timestamp : `${timestamp}Z`)
}

export function metricTimestamp(metric: MetricsType): number {
  return parseMetricTimestamp(metric.timestamp)
}
