import { AppConfig, FrameOSSettings, FrameScene } from '../../../types'
import { sceneAppToAppConfig } from '../../../utils/sceneApps'
// Titles shared with the scene tags ("uses OpenAI key"), so the two cannot drift.
import { settingsKeyTitle } from '../../../utils/sceneAccess'
import { sceneNodes } from '../../../utils/sceneApp'

export const settingsDetails: Record<
  string,
  {
    title: string
    tagLabel: string
    description?: string
    freeLimitedUsage?: boolean
    fields: { label: string; secret?: boolean; path: (keyof FrameOSSettings | string)[] }[]
  }
> = {
  openAI: {
    title: settingsKeyTitle('openAI'),
    tagLabel: 'OpenAI API key missing',
    description: 'The OpenAI API key is used within OpenAI apps on frames.',
    fields: [{ label: 'API key for frames', secret: true, path: ['openAI', 'apiKey'] }],
  },
  unsplash: {
    title: settingsKeyTitle('unsplash'),
    tagLabel: 'Unsplash access key missing',
    fields: [{ label: 'Access key', secret: true, path: ['unsplash', 'accessKey'] }],
  },
  homeAssistant: {
    title: settingsKeyTitle('homeAssistant'),
    tagLabel: 'Home Assistant access token missing',
    fields: [
      { label: 'Home assistant URL', path: ['homeAssistant', 'url'] },
      {
        label: 'Access token (Profile → Long-Lived Access Tokens)',
        secret: true,
        path: ['homeAssistant', 'accessToken'],
      },
    ],
  },
  immich: {
    title: settingsKeyTitle('immich'),
    tagLabel: 'Immich API key missing',
    fields: [
      { label: 'Server URL', path: ['immich', 'url'] },
      { label: 'API key (Account Settings → API Keys)', secret: true, path: ['immich', 'apiKey'] },
    ],
  },
  github: {
    title: settingsKeyTitle('github'),
    tagLabel: 'GitHub personal access token missing',
    freeLimitedUsage: true,
    fields: [{ label: 'API key', secret: true, path: ['github', 'api_key'] }],
  },
  frameOS: {
    title: settingsKeyTitle('frameOS'),
    tagLabel: 'FrameOS Gallery API key missing',
    fields: [{ label: 'API key', secret: true, path: ['frameOS', 'apiKey'] }],
  },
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

export function collectSecretSettingsFromScenes(
  scenes: FrameScene[] | undefined,
  apps: Record<string, AppConfig>
): string[] {
  const settingsKeys = new Set<string>()
  for (const scene of scenes ?? []) {
    for (const node of sceneNodes(scene)) {
      if (node.type === 'app') {
        const keyword = (node.data as { keyword?: string } | undefined)?.keyword
        const sceneApp = keyword ? scene.apps?.[keyword] : undefined
        const appConfig = sceneApp ? sceneAppToAppConfig(sceneApp) : resolveAppConfig(apps, keyword)
        for (const setting of appConfig?.settings ?? []) {
          if (settingsDetails[setting]) {
            settingsKeys.add(setting)
          }
        }
      }
    }
  }
  return Array.from(settingsKeys)
}

export function getMissingSecretSettingKeys(
  settingKeys: string[],
  settings: FrameOSSettings | null | undefined
): Set<string> {
  const missing = new Set<string>()
  for (const settingKey of settingKeys) {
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
