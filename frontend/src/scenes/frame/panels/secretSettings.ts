import { AppConfig, FrameOSSettings, FrameScene } from '../../../types'
import { KNOWN_SERVICES } from '../../../generated/services.gen'
import { declaredServices } from '../../../utils/sceneServices'
import { isOwnService, serviceFields } from '../../../utils/services'

interface SettingsDetails {
  title: string
  tagLabel: string
  description?: string
  freeLimitedUsage?: boolean
  fields: { label: string; secret?: boolean; path: (keyof FrameOSSettings | string)[] }[]
}

/** The services FrameOS knows (docs/services.json), as the forms that ask for their keys show them. */
export const settingsDetails: Record<string, SettingsDetails> = Object.fromEntries(
  KNOWN_SERVICES.map(({ id, title, key, about, optional, fields }) => [
    id,
    {
      title,
      tagLabel: `${key} missing`,
      description: about,
      freeLimitedUsage: !!optional,
      fields: fields.map(({ name, label, secret }) => ({ label, secret: !!secret, path: [id, name] })),
    },
  ])
)

/** The same for any service: one of the owner's own has the keys `scenes` name and those the settings hold. */
export function settingsDetailsFor(
  service: string,
  scenes: readonly unknown[] = [],
  settings: FrameOSSettings | null = null
): SettingsDetails | null {
  if (!isOwnService(service)) {
    return settingsDetails[service] ?? null
  }
  return {
    title: service,
    tagLabel: `${service} key missing`,
    description: 'Every scene you allow to use it reads it from here.',
    fields: serviceFields(service, settings, scenes).map(({ name, label, secret }) => ({
      label,
      secret,
      path: [service, name],
    })),
  }
}

export function resolveAppConfig(apps: Record<string, AppConfig>, keyword?: string): AppConfig | undefined {
  if (!keyword) {
    return undefined
  }
  if (apps[keyword]) {
    return apps[keyword]
  }
  if (!keyword.includes('/')) {
    const match = Object.keys(apps).find((key) => key.endsWith(`/${keyword}`))
    if (match) {
      return apps[match]
    }
  }
  return undefined
}

export function getSettingsValue(
  settings: FrameOSSettings | null | undefined,
  path: (keyof FrameOSSettings | string)[]
) {
  return path.reduce<any>((acc, key) => (acc ? acc[key as keyof typeof acc] : undefined), settings)
}

function hasValue(value: unknown) {
  return value !== undefined && value !== null && (typeof value === 'string' ? value.trim() !== '' : true)
}

/** The services the scenes declare, one reading for every surface (utils/sceneServices.ts). */
export function collectSecretSettingsFromScenes(
  scenes: FrameScene[] | undefined,
  apps: Record<string, AppConfig>
): string[] {
  return declaredServices(scenes ?? [], apps)
}

export function getMissingSecretSettingKeys(
  settingKeys: string[],
  settings: FrameOSSettings | null | undefined
): Set<string> {
  const missing = new Set<string>()
  for (const settingKey of settingKeys) {
    if (isOwnService(settingKey)) {
      const keys = Object.values(getSettingsValue(settings, [settingKey]) ?? {})
      if (!keys.some(hasValue)) {
        missing.add(settingKey)
      }
      continue
    }
    const details = settingsDetails[settingKey]
    if (!details) {
      continue
    }
    const secretFields = details.fields.filter((field) => field.secret)
    if (!secretFields.length) {
      continue
    }
    if (secretFields.some((field) => !hasValue(getSettingsValue(settings, field.path)))) {
      missing.add(settingKey)
    }
  }
  return missing
}
