import { RepositoryType, TemplateType, FrameId } from '../../../../types'
import { H6 } from '../../../../components/H6'
import {
  ArrowDownTrayIcon,
  PencilSquareIcon,
  TrashIcon,
  ExclamationTriangleIcon,
  StarIcon as StarSolidIcon,
} from '@heroicons/react/24/solid'
import { DropdownMenu } from '../../../../components/DropdownMenu'
import {
  FolderPlusIcon,
  ArrowTopRightOnSquareIcon,
  CloudArrowDownIcon,
  CloudArrowUpIcon,
  DocumentPlusIcon,
  CheckIcon,
  EyeIcon,
  PhotoIcon,
  PlayIcon,
  StarIcon as StarOutlineIcon,
} from '@heroicons/react/24/outline'
import { Button } from '../../../../components/Button'
import { Spinner } from '../../../../components/Spinner'
import { Tag } from '../../../../components/Tag'
import { useEntityImage } from '../../../../models/entityImagesModel'
import { useEffect, useMemo, useState } from 'react'
import clsx from 'clsx'
import { appsModel } from '../../../../models/appsModel'
import { useActions, useValues } from 'kea'
import { settingsLogic } from '../../../settings/settingsLogic'
import { cloudLogic } from '../../../settings/cloudLogic'
import { apiFetch } from '../../../../utils/apiFetch'
import { imageElementIsBlank } from '../../../../utils/blankImage'
import { collectSecretSettingsFromScenes, getMissingSecretSettingKeys, settingsDetailsFor } from '../secretSettings'
import { SecretSettingsModal } from '../SecretSettingsModal'
import { templateRowLogic } from './templateRowLogic'
import { cloudDriveLogic } from './cloudDriveLogic'
import { type FrameosTemplateDragData, setFrameosTemplateDragData } from '../../../workspace/sceneDrag'
import type { CompatibilityResult } from '../../../../utils/embeddedCompatibility'
import { livePreviewLogic } from '../Scenes/livePreviewLogic'
import { SceneAccessTags } from '../Scenes/SceneAccessTags'
import { templateAccessFlags } from '../../../../utils/sceneAccess'
import { LivePreviewModal } from '../Scenes/LivePreviewModal'
import { CURRENT_FRAMEOS_VERSION } from '../../frameDeployUtils'
import { templateSceneIcon } from '../../../../utils/sceneIcon'
import { SceneIcon } from '../../../../components/SceneIcon'
import { PublisherName } from '../../../../components/PublisherName'

/** A description past about three lines of the drawer's card: it is clamped
 * and gets "Read more". The publisher writes it, and some read like prompts. */
export function templateDescriptionIsLong(description?: string | null): boolean {
  if (!description) {
    return false
  }
  return description.length > 160 || description.split('\n').length > 3
}

// True when a cloud scene was exported with a newer FrameOS than this install
// runs — a nudge that upgrading may be needed for it to work as published.
// CalVer (2026.7.3) compares numerically segment by segment.
export function builtOnNewerFrameos(templateVersion?: string): boolean {
  if (!templateVersion || !CURRENT_FRAMEOS_VERSION || CURRENT_FRAMEOS_VERSION === 'dev') {
    return false
  }
  const ours = CURRENT_FRAMEOS_VERSION.split('.').map(Number)
  const theirs = templateVersion.split('.').map(Number)
  if (theirs.some(isNaN) || ours.some(isNaN)) {
    return false
  }
  for (let i = 0; i < Math.max(ours.length, theirs.length); i++) {
    const a = theirs[i] ?? 0
    const b = ours[i] ?? 0
    if (a !== b) {
      return a > b
    }
  }
  return false
}

interface TemplateProps {
  template: TemplateType
  frameId?: FrameId
  repository?: RepositoryType
  applyTemplate?: (template: TemplateType) => void
  /** "Install & activate": installed, pushed (that scene alone) and shown now. */
  installAndActivate?: (template: TemplateType) => void
  saveRemoteAsLocal?: (template: TemplateType) => void
  exportTemplate?: (id: string, format?: string) => void
  removeTemplate?: (id: string) => void
  editTemplate?: (template: TemplateType) => void
  installedTemplatesByName: Record<string, boolean>
  /** The install is running (the scene is being downloaded): the button spins. */
  installing?: boolean
  templateDragData?: FrameosTemplateDragData
  compatibility?: CompatibilityResult
  favourite?: boolean
  favouriteId?: string
  onToggleFavourite?: (favouriteId: string) => void
}

/**
 * The row's 90px picture. Always there: a scene saved without a cover, one
 * whose cover no longer loads, and one whose cover is a blank rectangle (old
 * saves uploaded it before anything was drawn) all show the same quiet
 * "picture" glyph the frames index uses for a scene with no snapshot yet.
 */
function TemplateThumbnail({
  imageUrl,
  icon,
  className,
}: {
  imageUrl: string | null
  /** The scene's own icon, in the glyph's place (docs/scene-icons.md). */
  icon?: string | null
  className?: string
}): JSX.Element {
  const [unusable, setUnusable] = useState(false)
  useEffect(() => setUnusable(false), [imageUrl])

  return (
    <div
      className={clsx(
        'relative flex h-[90px] w-[90px] flex-shrink-0 items-center justify-center overflow-hidden rounded-xl border border-slate-500/20 bg-[#1f2937]',
        className
      )}
    >
      {icon ? (
        <SceneIcon path={icon} className="h-10 w-10 text-[#5b6b80]" />
      ) : (
        <PhotoIcon className="h-8 w-8 text-[#3b4757]" aria-hidden="true" />
      )}
      {imageUrl && !unusable ? (
        <img
          src={imageUrl}
          alt=""
          loading="lazy"
          draggable={false}
          className="absolute inset-0 h-full w-full object-cover"
          onError={() => setUnusable(true)}
          onLoad={(event) => {
            if (imageElementIsBlank(event.currentTarget)) {
              setUnusable(true)
            }
          }}
        />
      ) : null}
    </div>
  )
}

export function TemplateRow({
  template,
  frameId,
  repository,
  exportTemplate,
  removeTemplate,
  applyTemplate,
  installAndActivate,
  editTemplate,
  saveRemoteAsLocal,
  installedTemplatesByName,
  installing,
  templateDragData,
  compatibility,
  favourite,
  favouriteId,
  onToggleFavourite,
}: TemplateProps): JSX.Element {
  const { apps } = useValues(appsModel)
  const { grantedScopes } = useValues(cloudLogic)
  const { settings, savedSettings, settingsChanged } = useValues(settingsLogic)
  const { setSettingsValue, submitSettings } = useActions(settingsLogic)
  const [activeSettingsKey, setActiveSettingsKey] = useState<string | null>(null)
  const {
    trySceneConfig,
    scenes: templateScenes,
    canLoadRemoteScenes,
    nimSceneCount,
    descriptionExpanded,
  } = useValues(templateRowLogic({ frameId, template, repository }))
  const { startTryScene, toggleDescription } = useActions(templateRowLogic({ frameId, template, repository }))
  const longDescription = templateDescriptionIsLong(template.description)
  const imageEntity = useMemo(() => {
    if (typeof template.image === 'string') {
      const match = template.image.match(/^\/api\/(repositories\/system\/[^/]+\/templates\/[^/]+)\/image$/)
      if (match) {
        return match[1]
      }
    }

    // Repository templates carry an `id` too (their directory name), but only
    // locally saved templates have an image at /templates/{id}/image.
    if (template.id && !repository) {
      return `templates/${template.id}`
    }

    return null
  }, [template.id, template.image, repository])

  // I know the order of hooks is weird here, but the "if" should never change for this component
  const { imageUrl: managedImageUrl } = useEntityImage(imageEntity, 'image')
  const fallbackImageUrl = managedImageUrl ?? (typeof template.image === 'string' ? template.image : null)
  const imageUrl = fallbackImageUrl
  const secretSettings = useMemo(() => collectSecretSettingsFromScenes(templateScenes, apps), [apps, templateScenes])
  const missingSecretSettings = useMemo(
    () => getMissingSecretSettingKeys(secretSettings, savedSettings),
    [savedSettings, secretSettings]
  )
  const unsupported = compatibility?.supported === false
  const unsupportedReason = compatibility?.reason ?? 'This scene is not supported on ESP32 frames.'
  const canInstall = !unsupported
  const showFavourite = Boolean(favouriteId && onToggleFavourite)
  // Only locally saved templates can be published, and only when the cloud
  // link has the store:publish feature enabled (Settings → FrameOS Cloud).
  const canPublishToCloud = !repository && Boolean(template.id) && grantedScopes.includes('store:publish')

  async function publishToCloud(): Promise<void> {
    if (!template.id) {
      return
    }
    let response: Response
    try {
      response = await apiFetch('/api/cloud/store/publish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ template_id: template.id }),
      })
    } catch (error) {
      window.alert(`Could not save to your private cloud: ${error}`)
      return
    }
    if (!response.ok) {
      let detail = `unexpected status ${response.status}`
      try {
        detail = (await response.json())?.detail ?? detail
      } catch {
        // keep fallback detail
      }
      window.alert(`Could not save to your private cloud: ${detail}`)
      return
    }
    const payload = await response.json()
    const scene = payload?.scene
    cloudDriveLogic.findMounted()?.actions.loadDrive()
    const suffix =
      scene?.visibility === 'public'
        ? `It is public on the store, now at version ${scene?.version ?? '?'}.`
        : 'It stays private until you make it public on FrameOS Cloud.'
    if (
      scene?.url &&
      window.confirm(`Saved "${template.name}" to your private cloud scenes. ${suffix}\n\nOpen it now?`)
    ) {
      window.open(scene.url, '_blank', 'noopener')
    }
  }

  // What the scene reaches for on the frame (utils/sceneAccess.ts): from its
  // scenes when the template carries them, else the catalog's flags. The
  // shell confirmation lives in the applyRemoteToFrame listener so
  // drag-and-drop installs go through it too.
  const accessFlags = templateAccessFlags(template)
  const newerThanThisInstall = builtOnNewerFrameos(template.frameosVersion)

  return (
    <div
      draggable={Boolean(templateDragData) && canInstall}
      onDragStart={(event) => {
        if (!canInstall) {
          event.preventDefault()
          return
        }
        if (templateDragData) {
          setFrameosTemplateDragData(event.dataTransfer, templateDragData)
        }
      }}
      title={unsupported ? unsupportedReason : undefined}
      className={clsx(
        'frame-tool-card @container relative break-inside-avoid space-y-2 rounded-[18px] p-3 transition',
        templateDragData && canInstall && 'cursor-grab active:cursor-grabbing',
        unsupported && 'opacity-60 grayscale'
      )}
    >
      {showFavourite ? (
        <button
          type="button"
          className="absolute right-1.5 top-1.5 z-10 rounded-full p-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
          aria-label={favourite ? 'Remove from personal favourites' : 'Add to personal favourites'}
          aria-pressed={favourite}
          title={favourite ? 'Remove from personal favourites' : 'Add to personal favourites'}
          onClick={() => favouriteId && onToggleFavourite?.(favouriteId)}
        >
          {favourite ? (
            <StarSolidIcon className="h-5 w-5 text-amber-400" />
          ) : (
            <StarOutlineIcon className="h-5 w-5 opacity-50 transition hover:opacity-100" />
          )}
        </button>
      ) : null}
      <div className="flex items-start justify-between gap-2">
        <TemplateThumbnail
          imageUrl={imageUrl}
          icon={templateSceneIcon(template)}
          className={clsx(templateDragData && canInstall && 'cursor-grab active:cursor-grabbing')}
        />
        <div className="break-inside-avoid space-y-1 w-full">
          <div className="flex flex-col items-start justify-between gap-1 @md:flex-row">
            <div className="flex-1">
              <H6>
                {template.name}
                {nimSceneCount > 0 ? (
                  <Tag
                    color="orange"
                    className="ml-2 normal-case"
                    title={`${
                      nimSceneCount === 1 ? 'One scene here carries' : `${nimSceneCount} scenes here carry`
                    } Nim, which FrameOS no longer runs (compiled scenes were removed in FrameOS 2026.12.0). Installed, it runs without those parts until converted: install it, then use Convert all in the frame's scenes.`}
                  >
                    needs conversion
                  </Tag>
                ) : null}
                <SceneAccessTags flags={accessFlags} className="ml-2" />
                {template.visibility === 'private' || template.visibility === 'public' ? (
                  <Tag
                    color={template.visibility === 'public' ? 'teal' : 'gray'}
                    className="ml-2 normal-case"
                    title={
                      template.visibility === 'public'
                        ? 'Listed publicly on the FrameOS store'
                        : 'Only visible to your cloud account'
                    }
                  >
                    {template.visibility}
                  </Tag>
                ) : null}
              </H6>
              {template.author || newerThanThisInstall ? (
                <div className="frame-tool-muted text-xs">
                  {template.author ? <PublisherName template={template} /> : null}
                  {template.author && newerThanThisInstall ? ' · ' : null}
                  {/* The store index is already filtered to scenes this
                      FrameOS can run, so the version a scene was published
                      from is noise there. It only matters when it is newer
                      than this install — private cloud scenes are not
                      version-filtered — and then it is a warning. */}
                  {newerThanThisInstall ? (
                    <span
                      className="text-amber-500"
                      title={`Published from FrameOS ${template.frameosVersion}; this install runs ${CURRENT_FRAMEOS_VERSION}. Upgrade FrameOS for best results.`}
                    >
                      FrameOS {template.frameosVersion} — newer than this install
                    </span>
                  ) : null}
                </div>
              ) : null}
            </div>
            <div className={clsx('flex gap-1', showFavourite && 'pr-6')}>
              {applyTemplate ? (
                <Button
                  className="!px-2 flex gap-1"
                  size="small"
                  color={installedTemplatesByName[template.name] ? 'secondary' : 'primary'}
                  onClick={() => applyTemplate?.(template)}
                  disabled={!canInstall || installing}
                  aria-busy={installing}
                  title={unsupported ? unsupportedReason : installing ? 'Installing…' : 'Install scene'}
                >
                  {installing ? (
                    <span className="flex h-5 w-5 items-center justify-center">
                      <Spinner {...(installedTemplatesByName[template.name] ? {} : { color: 'white' as const })} />
                    </span>
                  ) : !installedTemplatesByName[template.name] ? (
                    <FolderPlusIcon className="w-5 h-5" />
                  ) : (
                    <CheckIcon className="w-5 h-5" />
                  )}
                  <span className="hidden @xs:inline">
                    {installing ? (
                      'Installing…'
                    ) : installedTemplatesByName[template.name] ? (
                      'Installed'
                    ) : (
                      <>Install{templateScenes.length > 1 ? ` (${templateScenes.length})` : ''}</>
                    )}
                  </span>
                </Button>
              ) : null}
              {trySceneConfig || canLoadRemoteScenes ? (
                <Button
                  className="!px-2 flex gap-1"
                  size="small"
                  color="secondary"
                  onClick={() => {
                    if (!canInstall) {
                      return
                    }
                    startTryScene()
                  }}
                  disabled={!frameId || !canInstall}
                  title={unsupported ? unsupportedReason : 'Preview this scene on the frame or in your browser'}
                >
                  <EyeIcon className="w-5 h-5" />
                </Button>
              ) : null}
              <DropdownMenu
                buttonColor="secondary"
                items={[
                  ...(installAndActivate
                    ? [
                        {
                          label: 'Install & activate',
                          onClick: () => installAndActivate(template),
                          disabled: !canInstall || installing,
                          title: unsupported ? unsupportedReason : 'Install it, push it and show it on the frame now',
                          icon: <PlayIcon className="w-5 h-5" />,
                        },
                      ]
                    : []),
                  ...(applyTemplate
                    ? [
                        {
                          label: templateScenes.length
                            ? `Install ${templateScenes.length} scene${templateScenes.length === 1 ? '' : 's'} on frame`
                            : 'Install on frame',
                          onClick: () => applyTemplate?.(template),
                          disabled: !canInstall,
                          title: unsupported ? unsupportedReason : undefined,
                          icon: <DocumentPlusIcon className="w-5 h-5" />,
                        },
                      ]
                    : []),
                  ...(saveRemoteAsLocal
                    ? [
                        {
                          label: 'Save to "My scenes"',
                          onClick: () => saveRemoteAsLocal(template),
                          icon: <ArrowDownTrayIcon className="w-5 h-5" />,
                        },
                      ]
                    : []),
                  // Store scenes (and private cloud scenes) carry their page's
                  // URL in the repository index.
                  ...(template.url
                    ? [
                        {
                          label: 'View store page',
                          onClick: () => window.open(template.url, '_blank', 'noopener'),
                          icon: <ArrowTopRightOnSquareIcon className="w-5 h-5" />,
                        },
                      ]
                    : []),
                  ...(exportTemplate
                    ? [
                        {
                          label: 'Download .zip',
                          onClick: () => (template.id ? exportTemplate(template.id, 'zip') : null),
                          icon: <CloudArrowDownIcon className="w-5 h-5" />,
                        },
                      ]
                    : []),
                  ...(canPublishToCloud
                    ? [
                        {
                          label: 'Save to cloud (private)',
                          onClick: () => void publishToCloud(),
                          icon: <CloudArrowUpIcon className="w-5 h-5" />,
                        },
                      ]
                    : []),
                  ...(editTemplate
                    ? [
                        {
                          label: 'Edit',
                          onClick: () => editTemplate(template),
                          icon: <PencilSquareIcon className="w-5 h-5" />,
                        },
                      ]
                    : []),
                  ...(removeTemplate
                    ? [
                        {
                          label: 'Delete',
                          confirm: `Are you sure you want to delete the template "${template.name}"?`,
                          onClick: () => template.id && removeTemplate(template.id),
                          icon: <TrashIcon className="w-5 h-5" />,
                        },
                      ]
                    : []),
                ]}
              />
            </div>
          </div>

          {template.description ? (
            <div className="frame-tool-muted text-sm">
              <div
                className={clsx(
                  'whitespace-pre-line break-words',
                  longDescription && !descriptionExpanded && 'line-clamp-3'
                )}
              >
                {template.description}
              </div>
              {longDescription ? (
                <button
                  type="button"
                  className="mt-0.5 text-xs font-semibold underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
                  aria-expanded={descriptionExpanded}
                  onClick={toggleDescription}
                >
                  {descriptionExpanded ? 'Show less' : 'Read more'}
                </button>
              ) : null}
            </div>
          ) : null}
          {unsupported ? (
            <div className="rounded-lg bg-slate-100 px-2 py-1 text-xs font-medium text-slate-600">
              Not supported on this frame: {unsupportedReason}
            </div>
          ) : null}
          {missingSecretSettings.size ? (
            <div className="flex flex-wrap gap-2 pt-1">
              {secretSettings
                .filter((settingKey) => missingSecretSettings.has(settingKey))
                .map((settingKey) => (
                  <button
                    key={settingKey}
                    type="button"
                    className="inline-flex items-center rounded-full border border-amber-400/40 bg-amber-500/10 px-2 py-0.5 text-xs font-semibold uppercase text-amber-500 hover:bg-amber-500/15"
                    onClick={() => setActiveSettingsKey(settingKey)}
                  >
                    <ExclamationTriangleIcon className="mr-1 h-3 w-3 text-yellow-300" />
                    {settingsDetailsFor(settingKey)?.tagLabel}
                  </button>
                ))}
            </div>
          ) : null}
        </div>
      </div>
      <SecretSettingsModal
        activeSettingsKey={activeSettingsKey}
        scenes={templateScenes}
        onClose={() => setActiveSettingsKey(null)}
        settings={settings}
        savedSettings={savedSettings}
        settingsChanged={settingsChanged}
        setSettingsValue={setSettingsValue}
        submitSettings={submitSettings}
      />
      {frameId && trySceneConfig ? (
        <TemplateBrowserPreviewModal frameId={frameId} sceneId={trySceneConfig.mainScene.id} />
      ) : null}
    </div>
  )
}

/** Renders the in-browser WASM preview modal for a template's entry scene. */
function TemplateBrowserPreviewModal({ frameId, sceneId }: { frameId: FrameId; sceneId: string }): JSX.Element | null {
  const { livePreviewSceneId } = useValues(livePreviewLogic({ frameId }))
  return livePreviewSceneId === sceneId ? <LivePreviewModal frameId={frameId} /> : null
}
