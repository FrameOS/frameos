import type { FrameType } from '../../../../types'
import { frameSettingsSectionIsAllowed, workspaceMode, type WorkspaceMode } from '../../../workspace/workspaceSurfaces'

export interface FrameSettingsNavSection {
  /** The `id` of the section's heading, what a link scrolls to. */
  id: string
  label: string
}

/**
 * Every heading the settings links (the "Jump to" row at the top of the panel
 * and the sidebar under Settings) can offer, with its short name. Which of
 * them a frame gets is workspaceSurfaces.ts's call
 * (`frameSettingsSectionIsAllowed`); the order the links show in is the
 * page's own (`frameSettingsSectionsOnPage`), since the cloud's panel draws
 * its sections in another order than a backend's.
 */
export const allFrameSettingsSections: readonly FrameSettingsNavSection[] = [
  { id: 'frame-settings-cloud', label: 'Cloud' },
  { id: 'frame-settings-store-scene-services', label: 'Service keys' },
  { id: 'frame-settings-layouts', label: 'Layouts' },
  { id: 'frame-settings-telemetry', label: 'Log shipping' },
  { id: 'frame-settings-info', label: 'Info' },
  { id: 'frame-settings-upgrade', label: 'Update' },
  { id: 'frame-settings-device', label: 'Device' },
  { id: 'frame-settings-virtual', label: 'Virtual frame' },
  { id: 'frame-settings-power', label: 'Power' },
  { id: 'frame-settings-ssh', label: 'SSH' },
  { id: 'frame-settings-agent', label: 'Remote' },
  { id: 'frame-settings-backend', label: 'Backend' },
  { id: 'frame-http-api-section', label: 'HTTP API' },
  { id: 'frame-http-proxy-section', label: 'HTTPS' },
  { id: 'frame-settings-admin', label: 'Admin' },
  { id: 'frame-settings-network', label: 'Network' },
  { id: 'frame-settings-lan-access', label: 'Local network access' },
  { id: 'frame-settings-local-api', label: 'Local API' },
  { id: 'frame-settings-mountpoints', label: 'Mountpoints' },
  { id: 'frame-settings-defaults', label: 'Defaults' },
  { id: 'frame-settings-error-behavior', label: 'Global errors' },
  { id: 'frame-settings-palette', label: 'Palette' },
  { id: 'frame-settings-dithering', label: 'Dithering' },
  { id: 'frame-settings-colors', label: 'Colors' },
  { id: 'frame-settings-sound', label: 'Sound' },
  { id: 'frame-settings-qr', label: 'QR code' },
  { id: 'frame-settings-assets', label: 'Assets' },
  { id: 'frame-settings-logs', label: 'Logs' },
  { id: 'frame-settings-reboot', label: 'Reboot' },
  { id: 'frame-settings-gpio', label: 'GPIO' },
  { id: 'frame-settings-button-actions', label: 'Button actions' },
  { id: 'frame-settings-input', label: 'Input' },
]

const frameSettingsSectionIds = new Set(allFrameSettingsSections.map((section) => section.id))

/** The sections this frame's settings links may offer, before the page is read. */
export function frameSettingsSectionsForFrame(
  frame?: FrameType | null,
  mode: WorkspaceMode = workspaceMode()
): FrameSettingsNavSection[] {
  return allFrameSettingsSections.filter((section) => frameSettingsSectionIsAllowed(mode, section.id, frame))
}

/**
 * The links to show: the frame's sections that the panel actually draws, in
 * the order it draws them. `pageSectionIds` is what frameSettingsJumpLogic
 * read off the panel, `null` until it has (then every allowed section, in
 * the list's order). A heading the frame's own hardware or firmware leaves
 * out is no link: a link that scrolls nowhere is worse than none.
 */
export function frameSettingsSectionsOnPage(
  frame: FrameType | null | undefined,
  pageSectionIds: readonly string[] | null,
  mode: WorkspaceMode = workspaceMode()
): FrameSettingsNavSection[] {
  const allowed = frameSettingsSectionsForFrame(frame, mode)
  if (!pageSectionIds) {
    return allowed
  }
  const byId = new Map(allowed.map((section) => [section.id, section]))
  return pageSectionIds.flatMap((id) => byId.get(id) ?? [])
}

/** The ids of the settings headings inside `panel`, in page order, each once. */
export function readFrameSettingsSectionIds(panel: ParentNode): string[] {
  const ids: string[] = []
  for (const element of panel.querySelectorAll('[id]')) {
    if (frameSettingsSectionIds.has(element.id) && !ids.includes(element.id)) {
      ids.push(element.id)
    }
  }
  return ids
}

/**
 * A deep link into a settings section (`…/settings#frame-settings-agent` from
 * the deploy drawer, `#frame-settings-lan-access` from the Logs panel, any
 * "Jump to" link opened in a new tab).
 */
export function frameSettingsSectionFromHash(hash: string): string | null {
  const sectionId = hash.replace(/^#/, '')
  return frameSettingsSectionIds.has(sectionId) ? sectionId : null
}
