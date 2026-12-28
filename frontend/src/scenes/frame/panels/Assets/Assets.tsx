import { useActions, useMountedLogic, useValues } from 'kea'
import clsx from 'clsx'
import { frameLogic } from '../../frameLogic'
import { isEsp32Frame } from '../../../workspace/workspaceSurfaces'
import {
  assetFolderExpansionPath,
  assetsLogic,
  isInThumbsFolder,
  nodeHasPlayableImages,
  type AssetNode,
  type AssetStats,
  type DiskStats,
  isThumbnailAssetName,
} from './assetsLogic'
import { deviceThumbnailMaxBytes, thumbnailSizeAllowed } from '../../../../utils/deviceThumbnails'
import {
  DocumentIcon,
  ExclamationTriangleIcon,
  EyeIcon,
  EyeSlashIcon,
  FolderIcon,
  FolderOpenIcon,
  PhotoIcon,
} from '@heroicons/react/24/outline'
import {
  AdjustmentsHorizontalIcon,
  CloudArrowDownIcon,
  DocumentArrowUpIcon,
  ArrowPathIcon,
  ArrowsPointingInIcon,
  PlayIcon,
  PencilSquareIcon,
  SwatchIcon,
  TrashIcon,
  FolderPlusIcon,
  SquaresPlusIcon,
} from '@heroicons/react/24/solid'
import { useState, type DragEvent } from 'react'
import { Spinner } from '../../../../components/Spinner'
import { reportTaskOutcome } from '../../../../models/longRunningTasksModel'
import { DropdownMenu, DropdownMenuItem } from '../../../../components/DropdownMenu'
import { DeferredImage } from '../../../../components/DeferredImage'
import { buildLocalImageFolderScene, buildLocalImageScene } from '../Scenes/sceneShortcuts'
import { v4 as uuidv4 } from 'uuid'
import { isEmbeddedHardwareFrame, isVirtualFrame, workspaceMode } from '../../../workspace/workspaceSurfaces'
import {
  DEFAULT_ASSET_STORAGE,
  frameAssetUrl,
  type AssetStorage,
  type AssetStorageId,
} from '../../../../utils/frameAssetsApi'
import { frameAssetFolderExpansionKey, workspaceLogic } from '../../../workspace/workspaceLogic'
import type { FrameId } from '../../../../types'
import { AssetColorsModal } from './AssetColorsModal'
import { assetColorsLogic } from './assetColorsLogic'
import { SlideshowSettingsModal } from './SlideshowSettingsModal'
import { ResizeUploadDialog } from '../../../../components/ResizeUploadDialog'
import { slideshowSettingsLogic } from './slideshowSettingsLogic'

function humaniseSize(size: number) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let unitIndex = 0
  while (size > 1024 && unitIndex < units.length) {
    size /= 1024
    unitIndex++
  }
  return `${size.toFixed(2)} ${units[unitIndex]}`
}

const playSceneButtonClassName =
  'asset-play-button frameos-primary-outline-action shrink-0 rounded-lg border p-1.5 transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400'
const assetRowActionsClassName = 'asset-row-actions ml-auto flex w-[5.25rem] shrink-0 items-center justify-end gap-2'
const browserImagePattern = /\.(png|jpe?g|gif|bmp|webp|svg)$/i

function formatDateFromSeconds(timestamp: number | null): string {
  if (!timestamp) {
    return 'Never'
  }
  return new Date(timestamp * 1000).toLocaleString()
}

const hasAssetThumbnail = isThumbnailAssetName

function opensAsBrowserImage(name: string): boolean {
  return browserImagePattern.test(name)
}

function openFrameAsset(frameId: FrameId, storage: AssetStorageId, path: string, name: string): void {
  const openInline = opensAsBrowserImage(name)
  const url = frameAssetUrl(frameId, path, {
    filename: name,
    mode: openInline ? 'image' : 'download',
    storage,
  })

  const anchor = document.createElement('a')
  anchor.href = url
  anchor.target = '_blank'
  anchor.rel = 'noopener noreferrer'
  if (!openInline) {
    anchor.download = name
  }
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
}

/** A recursive component that renders a folder or a file */
function TreeNode({
  node,
  frameId,
  storage,
  uploadAssets,
  resizeAndUploadAssets,
  deleteAsset,
  renameAsset,
  createFolder,
  createImageScene,
  createImageFolderScene,
  installImageScene,
  installImageFolderScene,
  uploadDroppedFiles,
  frameAssetFolderExpansion,
  setFrameAssetFolderExpanded,
  showSystemFolders,
  toggleShowSystemFolders,
  showHiddenFiles,
  toggleShowHiddenFiles,
  readOnly,
  colorProfileKeys,
  foldersLoading,
  openColorEditor,
}: {
  node: AssetNode
  frameId: FrameId
  /** The storage the tree is (thumbnails, downloads, which folders are open). */
  storage: AssetStorageId
  uploadAssets: (path: string) => void
  resizeAndUploadAssets: (path: string) => void
  deleteAsset: (path: string) => void
  renameAsset: (oldPath: string, newPath: string) => void
  createFolder: (path: string) => void
  createImageScene: (path: string) => void
  createImageFolderScene: (path: string) => void
  /** The same scenes, installed on the frame instead of shown once. */
  installImageScene: (path: string) => void
  installImageFolderScene: (path: string) => void
  uploadDroppedFiles: (path: string, files: File[]) => void
  frameAssetFolderExpansion: Record<string, boolean>
  setFrameAssetFolderExpanded: (frameId: FrameId, path: string, expanded: boolean) => void
  showSystemFolders: boolean
  toggleShowSystemFolders: () => void
  showHiddenFiles: boolean
  toggleShowHiddenFiles: () => void
  /** Cloud mode: the wire contract is read-only (assets_list/asset_get), so
   * every mutation affordance disappears — browse, thumbs, download and the
   * run-image-scene buttons stay. */
  readOnly: boolean
  /** Images with a color-profile sidecar next to them ('photos/cat.jpg'). */
  colorProfileKeys: Set<string>
  foldersLoading: Record<string, boolean>
  openColorEditor: (path: string) => void
}): JSX.Element {
  // An esp32 serves these thumbnails from the device itself — one small HTTP
  // server on a microcontroller that also has a render loop to run. Asking for
  // five at once makes the whole panel slower than asking for one.
  const { frame } = useValues(frameLogic)
  const thumbnailConcurrency = isEsp32Frame(frame) ? 1 : undefined
  const thumbnailMaxBytes = deviceThumbnailMaxBytes(isEsp32Frame(frame))
  const expansionPath = assetFolderExpansionPath(storage, node.path)
  const expansionKey = frameAssetFolderExpansionKey(frameId, expansionPath)
  // The root is always open: closed, it hid every file and the page read as empty.
  const isRoot = node.path === ''
  const expanded = isRoot || Boolean(frameAssetFolderExpansion[expansionKey])
  const [isDragOver, setIsDragOver] = useState(false)

  const uploadPath = node.isFolder ? node.path : node.path.split('/').slice(0, -1).join('/')

  const onDropFiles = (event: DragEvent): void => {
    event.preventDefault()
    event.stopPropagation()
    setIsDragOver(false)
    if (readOnly) {
      return
    }
    const files = Array.from(event.dataTransfer.files || [])
    if (!files.length) {
      return
    }
    uploadDroppedFiles(uploadPath, files)
  }

  const onDragOver = (event: DragEvent): void => {
    if (readOnly || !event.dataTransfer.types.includes('Files')) {
      return
    }
    event.preventDefault()
    event.stopPropagation()
    setIsDragOver(true)
  }

  const onDragLeave = (event: DragEvent): void => {
    event.stopPropagation()
    setIsDragOver(false)
  }

  // If this node is a folder, display a collapsible section
  if (node.isFolder) {
    const hasPlayableImages = nodeHasPlayableImages(node)
    const folderLabel = (
      <>
        {expanded ? (
          <FolderOpenIcon className="asset-row-icon frameos-folder-icon h-5 w-5 shrink-0" />
        ) : (
          <FolderIcon className="asset-row-icon frameos-folder-icon h-5 w-5 shrink-0" />
        )}
        <span className="truncate font-medium">{node.name || '/'}</span>
        {foldersLoading[node.path] ? (
          <Spinner className="h-3 w-3 shrink-0" />
        ) : node.loaded === false ? null : (
          <span className="asset-folder-count frame-tool-muted shrink-0 text-xs">
            {Object.keys(node.children).length} items
          </span>
        )}
      </>
    )

    return (
      <div className="ml-1">
        <div
          className={clsx(
            'asset-tree-row frame-tool-row mb-1 flex items-center gap-2 rounded-xl px-3 py-2 transition',
            isDragOver && 'frameos-primary-drop-target'
          )}
          onDragOver={onDragOver}
          onDragLeave={onDragLeave}
          onDrop={onDropFiles}
        >
          {isRoot ? (
            <div className="flex min-w-0 flex-1 items-center gap-2">{folderLabel}</div>
          ) : (
            <button
              type="button"
              className="flex min-w-0 flex-1 items-center gap-2 text-left"
              onClick={() => setFrameAssetFolderExpanded(frameId, expansionPath, !expanded)}
            >
              {folderLabel}
            </button>
          )}
          <div className={clsx(assetRowActionsClassName, !node.path && !readOnly && 'w-auto')}>
            {!node.path && !readOnly ? (
              <>
                <button
                  type="button"
                  className={playSceneButtonClassName}
                  title="Upload files"
                  onClick={() => uploadAssets(node.path)}
                >
                  <DocumentArrowUpIcon className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  className={playSceneButtonClassName}
                  title="Resize and upload: make photos smaller in this browser, to this frame’s size or another, then upload them"
                  onClick={() => resizeAndUploadAssets(node.path)}
                >
                  <ArrowsPointingInIcon className="h-4 w-4" />
                </button>
              </>
            ) : null}
            {hasPlayableImages ? (
              <button
                type="button"
                className={playSceneButtonClassName}
                title="Start slideshow"
                onClick={() => createImageFolderScene(node.path)}
              >
                <PlayIcon className="h-4 w-4" />
              </button>
            ) : null}
            {(() => {
              const items = [
                readOnly
                  ? null
                  : {
                      label: 'Upload files',
                      icon: <DocumentArrowUpIcon className="w-5 h-5" />,
                      onClick: () => uploadAssets(node.path),
                    },
                readOnly
                  ? null
                  : {
                      label: 'Resize and upload',
                      icon: <ArrowsPointingInIcon className="w-5 h-5" />,
                      title: 'Make photos smaller in this browser, to this frame’s size or another, then upload them',
                      onClick: () => resizeAndUploadAssets(node.path),
                    },
                readOnly
                  ? null
                  : {
                      label: 'New folder',
                      icon: <FolderPlusIcon className="w-5 h-5" />,
                      onClick: () => {
                        const name = window.prompt('Folder name')
                        if (name) {
                          const newPath = (node.path ? node.path + '/' : '') + name
                          createFolder(newPath)
                        }
                      },
                    },
                hasPlayableImages
                  ? {
                      label: 'Start slideshow',
                      icon: <PlayIcon className="w-5 h-5" />,
                      onClick: () => createImageFolderScene(node.path),
                    }
                  : null,
                hasPlayableImages && !readOnly
                  ? {
                      label: 'Install slideshow as scene',
                      icon: <SquaresPlusIcon className="w-5 h-5" />,
                      title: 'Add a scene that plays this folder to the frame’s scenes',
                      onClick: () => installImageFolderScene(node.path),
                    }
                  : null,
                !node.path
                  ? {
                      label: showSystemFolders
                        ? 'Hide system folders (.frameos, .thumbs)'
                        : 'Show system folders (.frameos, .thumbs)',
                      icon: showSystemFolders ? <EyeSlashIcon className="w-5 h-5" /> : <EyeIcon className="w-5 h-5" />,
                      onClick: toggleShowSystemFolders,
                    }
                  : null,
                !node.path
                  ? {
                      label: showHiddenFiles
                        ? 'Hide hidden files (.DS_Store, Thumbs.db, …)'
                        : 'Show hidden files (.DS_Store, Thumbs.db, …)',
                      icon: showHiddenFiles ? <EyeSlashIcon className="w-5 h-5" /> : <EyeIcon className="w-5 h-5" />,
                      onClick: toggleShowHiddenFiles,
                    }
                  : null,
                node.path && !readOnly
                  ? {
                      label: 'Rename',
                      icon: <PencilSquareIcon className="w-5 h-5" />,
                      onClick: () => {
                        const base = node.path.split('/').slice(0, -1).join('/')
                        const newName = window.prompt('New name', node.name)
                        if (newName) {
                          const newPath = (base ? base + '/' : '') + newName
                          renameAsset(node.path, newPath)
                        }
                      },
                    }
                  : null,
                node.path && !readOnly
                  ? {
                      label: 'Delete',
                      confirm: 'Are you sure?',
                      icon: <TrashIcon className="w-5 h-5" />,
                      onClick: () => deleteAsset(node.path),
                    }
                  : null,
              ].filter(Boolean) as DropdownMenuItem[]
              return items.length > 0 ? (
                <DropdownMenu horizontal className="w-fit" buttonColor="tertiary" items={items} />
              ) : null
            })()}
          </div>
        </div>
        {expanded && (
          <div
            className={clsx(
              'asset-tree-children ml-4 border-l pl-3',
              isDragOver ? 'frameos-primary-border' : 'border-slate-300/70'
            )}
            onDragOver={onDragOver}
            onDragLeave={onDragLeave}
            onDrop={onDropFiles}
          >
            {Object.values(node.children).map((child) => (
              <TreeNode
                key={child.path}
                node={child}
                frameId={frameId}
                storage={storage}
                uploadAssets={uploadAssets}
                resizeAndUploadAssets={resizeAndUploadAssets}
                deleteAsset={deleteAsset}
                renameAsset={renameAsset}
                createFolder={createFolder}
                createImageScene={createImageScene}
                createImageFolderScene={createImageFolderScene}
                installImageScene={installImageScene}
                installImageFolderScene={installImageFolderScene}
                uploadDroppedFiles={uploadDroppedFiles}
                frameAssetFolderExpansion={frameAssetFolderExpansion}
                setFrameAssetFolderExpanded={setFrameAssetFolderExpanded}
                showSystemFolders={showSystemFolders}
                toggleShowSystemFolders={toggleShowSystemFolders}
                showHiddenFiles={showHiddenFiles}
                toggleShowHiddenFiles={toggleShowHiddenFiles}
                readOnly={readOnly}
                colorProfileKeys={colorProfileKeys}
                foldersLoading={foldersLoading}
                openColorEditor={openColorEditor}
              />
            ))}
          </div>
        )}
      </div>
    )
  } else {
    // This is a file
    const hasThumbnail = hasAssetThumbnail(node.name)
    const showsThumbnail = hasThumbnail && thumbnailSizeAllowed(node.size, thumbnailMaxBytes)
    const opensInline = opensAsBrowserImage(node.name)
    const isPlayableImage = nodeHasPlayableImages(node)
    const isUploading = node.mtime === -1
    const hasColorProfile = colorProfileKeys.has(node.path)
    return (
      <div
        className={clsx(
          'asset-tree-row frame-tool-row mb-1 ml-1 flex items-center gap-3 rounded-xl px-3 py-2 transition',
          isDragOver && 'frameos-primary-drop-target'
        )}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDropFiles}
      >
        {hasThumbnail && !showsThumbnail && node.mtime !== undefined && node.mtime >= 0 ? (
          <span
            className="asset-file-thumb w-8 h-8 flex items-center justify-center"
            title="No thumbnail: the frame would have to send the whole file. Open it to see it."
          >
            <PhotoIcon className="asset-row-icon h-5 w-5 shrink-0 frame-tool-muted" />
          </span>
        ) : null}
        {showsThumbnail &&
          node.size !== undefined &&
          node.mtime !== undefined &&
          node.size >= 0 &&
          node.mtime >= 0 &&
          !isInThumbsFolder(node.path) && (
            <div className="asset-file-thumb w-8 h-8">
              <DeferredImage
                url={frameAssetUrl(frameId, node.path, { thumb: true, storage })}
                maxConcurrent={thumbnailConcurrency}
                className="frameos-card-media w-8 h-8 object-cover border rounded"
                spinnerClassName="w-4 h-4"
              />
            </div>
          )}
        {!hasThumbnail ? <DocumentIcon className="asset-row-icon h-5 w-5 shrink-0 frame-tool-muted" /> : null}
        <div className="min-w-0 flex-1">
          <button
            type="button"
            className="block max-w-full truncate text-left font-medium hover:underline"
            onClick={() => openFrameAsset(frameId, storage, node.path, node.name)}
          >
            {node.name}
          </button>
        </div>
        {typeof node.size === 'number' && node.size >= 0 && (node.size > 0 || isUploading) ? (
          <span className="asset-file-size frame-tool-muted shrink-0 text-xs">{humaniseSize(node.size)}</span>
        ) : null}
        {node.mtime && node.mtime > 0 && (
          <span
            className="frame-tool-muted hidden shrink-0 text-xs @md:inline"
            title={new Date(node.mtime * 1000).toLocaleString()}
          >
            {new Date(node.mtime * 1000).toLocaleString()}
          </span>
        )}
        {isUploading ? (
          <Spinner className="w-4 h-4" color="white" />
        ) : node.size === -2 && node.mtime === -2 ? (
          <span className="text-red-500">Upload error</span>
        ) : null}
        <div className={clsx(assetRowActionsClassName, hasThumbnail && !readOnly && 'w-[7.5rem]')}>
          {hasThumbnail && !readOnly ? (
            <button
              type="button"
              className={clsx(playSceneButtonClassName, 'asset-colors-button', hasColorProfile && 'text-amber-500')}
              title={hasColorProfile ? 'This photo has its own colors. Edit them' : 'Set colors'}
              onClick={() => openColorEditor(node.path)}
            >
              {hasColorProfile ? <SwatchIcon className="h-4 w-4" /> : <AdjustmentsHorizontalIcon className="h-4 w-4" />}
            </button>
          ) : null}
          {isPlayableImage ? (
            <button
              type="button"
              className={playSceneButtonClassName}
              title="Render image"
              onClick={() => createImageScene(node.path)}
            >
              <PlayIcon className="w-4 h-4" />
            </button>
          ) : null}
          <DropdownMenu
            horizontal
            className="w-fit"
            buttonColor="tertiary"
            items={
              [
                isPlayableImage
                  ? {
                      label: 'Render image',
                      icon: <PlayIcon className="w-4 h-4" />,
                      onClick: () => createImageScene(node.path),
                    }
                  : null,
                isPlayableImage && !readOnly
                  ? {
                      label: 'Install as scene',
                      icon: <SquaresPlusIcon className="w-4 h-4" />,
                      title: 'Add a scene that shows this image to the frame’s scenes',
                      onClick: () => installImageScene(node.path),
                    }
                  : null,
                hasThumbnail && !readOnly
                  ? {
                      label: hasColorProfile ? 'Edit colors' : 'Set colors',
                      icon: hasColorProfile ? (
                        <SwatchIcon className="w-4 h-4" />
                      ) : (
                        <AdjustmentsHorizontalIcon className="w-4 h-4" />
                      ),
                      onClick: () => openColorEditor(node.path),
                    }
                  : null,
                {
                  label: opensInline ? 'Open image' : 'Download',
                  icon: <CloudArrowDownIcon className="w-4 h-4 inline-block" />,
                  onClick: () => openFrameAsset(frameId, storage, node.path, node.name),
                },
                readOnly
                  ? null
                  : {
                      label: 'Rename',
                      icon: <PencilSquareIcon className="w-4 h-4" />,
                      onClick: () => {
                        const base = node.path.split('/').slice(0, -1).join('/')
                        const newName = window.prompt('New name', node.name)
                        if (newName) {
                          const newPath = (base ? base + '/' : '') + newName
                          renameAsset(node.path, newPath)
                        }
                      },
                    },
                readOnly
                  ? null
                  : {
                      label: 'Delete',
                      confirm: 'Are you sure?',
                      icon: <TrashIcon className="w-4 h-4" />,
                      onClick: () => deleteAsset(node.path),
                    },
              ].filter(Boolean) as DropdownMenuItem[]
            }
          />
        </div>
      </div>
    )
  }
}

function AssetsLoadingSkeleton(): JSX.Element {
  const rows = [
    { indent: 'pl-0', icon: 'rounded-md', name: 'w-36', detail: 'w-14' },
    { indent: 'pl-6', icon: 'rounded', name: 'w-48', detail: 'w-20' },
    { indent: 'pl-6', icon: 'rounded', name: 'w-40', detail: 'w-16' },
    { indent: 'pl-0', icon: 'rounded-md', name: 'w-32', detail: 'w-12' },
    { indent: 'pl-6', icon: 'rounded', name: 'w-52', detail: 'w-20' },
    { indent: 'pl-12', icon: 'rounded', name: 'w-44', detail: 'w-16' },
    { indent: 'pl-12', icon: 'rounded', name: 'w-28', detail: 'w-14' },
  ]

  return (
    <div className="space-y-4">
      <div className="frameos-skeleton-surface frameos-divider rounded-[22px] border border-slate-200/70 p-4 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <div className="frameos-skeleton-media h-10 w-10 animate-pulse rounded-2xl" />
            <div className="min-w-0 space-y-2">
              <div className="frameos-skeleton-line h-4 w-36 max-w-full animate-pulse rounded-full" />
              <div className="frameos-skeleton-line h-3 w-56 max-w-full animate-pulse rounded-full opacity-70" />
            </div>
          </div>
          <div className="flex items-center gap-2">
            <div className="frameos-skeleton-line h-9 w-24 animate-pulse rounded-full opacity-80" />
            <div className="frameos-skeleton-media h-9 w-9 animate-pulse rounded-full" />
          </div>
        </div>
      </div>

      <div className="grid gap-4 @5xl:grid-cols-[minmax(0,1fr)_18rem]">
        <div className="frameos-skeleton-surface frameos-divider rounded-[22px] border border-slate-200/70 p-3 shadow-sm">
          <div className="mb-3 flex items-center gap-2 px-2">
            <div className="frameos-skeleton-line h-3 w-24 animate-pulse rounded-full" />
            <div className="frameos-skeleton-line h-3 w-14 animate-pulse rounded-full opacity-60" />
          </div>
          <div className="space-y-1">
            {rows.map((row, index) => (
              <div key={index} className={clsx('flex items-center gap-3 rounded-xl px-3 py-2', row.indent)}>
                <div className={clsx('frameos-skeleton-media h-5 w-5 shrink-0 animate-pulse', row.icon)} />
                <div className="min-w-0 flex-1 space-y-2">
                  <div className={clsx('frameos-skeleton-line h-3 max-w-full animate-pulse rounded-full', row.name)} />
                  {index % 3 === 1 ? (
                    <div className="frameos-skeleton-line h-2 w-24 max-w-full animate-pulse rounded-full opacity-60" />
                  ) : null}
                </div>
                <div className={clsx('frameos-skeleton-line h-3 shrink-0 animate-pulse rounded-full', row.detail)} />
                <div className="frameos-skeleton-media h-8 w-8 shrink-0 animate-pulse rounded-full" />
              </div>
            ))}
          </div>
        </div>

        <div className="frameos-skeleton-surface frameos-divider hidden rounded-[22px] border border-slate-200/70 p-4 shadow-sm @5xl:block">
          <div className="frameos-skeleton-line mb-4 h-3 w-28 animate-pulse rounded-full" />
          <div className="grid grid-cols-2 gap-3">
            {Array.from({ length: 6 }).map((_, index) => (
              <div key={index} className="space-y-2">
                <div className="frameos-skeleton-media aspect-square animate-pulse rounded-2xl" />
                <div className="frameos-skeleton-line h-2.5 animate-pulse rounded-full" />
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}

function AssetsSummaryHeader({
  rootName,
  stats,
  diskStats,
  showSyncAction,
  syncDisabledReason,
  isReloading,
  onRefresh,
  onSync,
  onSlideshowSettings,
}: {
  rootName: string
  stats: AssetStats
  diskStats: DiskStats | null
  showSyncAction: boolean
  syncDisabledReason: string | null
  isReloading: boolean
  onRefresh: () => void
  onSync: () => void
  onSlideshowSettings: () => void
}): JSX.Element {
  const diskUsedPercent = diskStats ? Math.min(Math.max(diskStats.usedPercent, 0), 100) : null
  const statItems = [
    {
      label: 'Files',
      value: String(stats.files),
      detail: `${stats.folders} folder${stats.folders === 1 ? '' : 's'}`,
    },
    { label: 'Images', value: String(stats.images), detail: `${humaniseSize(stats.totalBytes)} assets` },
    { label: 'Updated', value: formatDateFromSeconds(stats.latestMtime), detail: rootName || '/srv/assets' },
  ]

  return (
    <div className="frame-tool-card mb-4 overflow-hidden rounded-[22px]">
      <div className="flex flex-wrap items-start justify-between gap-2 px-3 py-3 @3xl:gap-3 @3xl:px-4 @3xl:py-4">
        <div className="min-w-0">
          <div className="frame-tool-muted text-xs font-semibold uppercase tracking-wide">Files</div>
          <div className="mt-1 flex min-w-0 items-center gap-2">
            <div className="truncate text-lg font-bold tracking-normal text-[color:var(--tool-strong)] @3xl:text-xl">
              {rootName || '/srv/assets'}
            </div>
            {isReloading ? <Spinner className="h-4 w-4 shrink-0" /> : null}
          </div>
        </div>
        <DropdownMenu
          className="w-fit"
          buttonColor="tertiary"
          items={
            [
              {
                label: isReloading ? 'Refreshing' : 'Refresh',
                onClick: onRefresh,
                icon: <ArrowPathIcon className="w-5 h-5" />,
                loading: isReloading,
              },
              showSyncAction
                ? {
                    label: 'Sync fonts',
                    ...(syncDisabledReason
                      ? { disabled: true, title: syncDisabledReason }
                      : { onClick: onSync, title: 'Copy the backend’s fonts onto this frame' }),
                    icon: <DocumentArrowUpIcon className="w-5 h-5" />,
                  }
                : null,
              {
                label: 'Default slideshow settings',
                onClick: onSlideshowSettings,
                icon: <PlayIcon className="w-5 h-5" />,
                title: 'The seconds between images a new slideshow starts with',
              },
            ].filter(Boolean) as DropdownMenuItem[]
          }
        />
      </div>
      <div className="grid grid-cols-2 gap-px border-t border-[color:var(--tool-border)] bg-[var(--tool-border)] @3xl:grid-cols-4">
        {statItems.map((item) => (
          <div key={item.label} className="bg-[var(--tool-bg)] px-3 py-2 @3xl:px-4 @3xl:py-3">
            <div className="frame-tool-muted text-xs font-semibold uppercase tracking-wide">{item.label}</div>
            <div className="mt-0.5 truncate text-base font-semibold text-[color:var(--tool-strong)] @3xl:mt-1 @3xl:text-lg">
              {item.value}
            </div>
            <div className="frame-tool-muted mt-0.5 truncate text-xs">{item.detail}</div>
          </div>
        ))}
        <div className="bg-[var(--tool-bg)] px-3 py-2 @3xl:px-4 @3xl:py-3">
          <div className="frame-tool-muted text-xs font-semibold uppercase tracking-wide">
            {diskStats?.isQuota ? 'Quota' : 'Disk'}
          </div>
          {diskStats ? (
            <>
              <div className="mt-0.5 text-base font-semibold text-[color:var(--tool-strong)] @3xl:mt-1 @3xl:text-lg">
                {Math.round(diskUsedPercent ?? 0)}% used
              </div>
              <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-slate-400/20 @3xl:mt-2">
                <div
                  className="frameos-primary-fill h-full rounded-full"
                  style={{ width: `${diskUsedPercent ?? 0}%` }}
                />
              </div>
              <div className="frame-tool-muted mt-1 truncate text-xs">
                {diskStats.isQuota
                  ? `${humaniseSize(diskStats.usedBytes)} of ${humaniseSize(diskStats.totalBytes)} quota`
                  : `${humaniseSize(diskStats.availableBytes)} free / ${humaniseSize(diskStats.totalBytes)}`}
              </div>
            </>
          ) : (
            <>
              <div className="mt-0.5 text-base font-semibold text-[color:var(--tool-strong)] @3xl:mt-1 @3xl:text-lg">
                No sample
              </div>
              <div className="frame-tool-muted mt-0.5 text-xs">Waiting for metrics</div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

/** The places the frame keeps assets in ("TF card", "Internal storage"), by
 * the frame's own names: shown only when it has more than one. */
export function AssetStorageSwitch({
  storages,
  storage,
  onSelect,
}: {
  storages: AssetStorage[]
  storage: AssetStorageId
  onSelect: (storage: AssetStorageId) => void
}): JSX.Element {
  return (
    <div
      className="asset-storage-switch frameos-inset mb-3 flex w-fit max-w-full rounded-lg border p-0.5 text-sm"
      role="tablist"
      aria-label="Storage"
    >
      {storages.map((option) => (
        <button
          key={option.id}
          type="button"
          role="tab"
          aria-selected={storage === option.id}
          onClick={() => onSelect(option.id)}
          className={clsx(
            'truncate rounded-md px-3 py-1 font-semibold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400',
            storage === option.id ? 'frameos-primary-action text-white' : 'frameos-muted'
          )}
        >
          {option.name}
        </button>
      ))}
    </div>
  )
}

/** Shown only when the frame explicitly reports an unmounted card. Without it
 * an empty listing reads as "the card is empty", which it is not — the files
 * are all still on the card the frame cannot see. */
function StorageUnmountedNotice(): JSX.Element {
  return (
    <div className="mb-3 flex items-start gap-2 rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
      <ExclamationTriangleIcon className="mt-0.5 h-5 w-5 flex-none" />
      <div>
        SD card not mounted — files on the card are not visible to the frame. Nothing has been deleted: reseat the card
        (or power cycle the frame), then hit Refresh.
      </div>
    </div>
  )
}

interface AssetsProps {
  scrollContainer?: boolean
}

export function Assets({ scrollContainer = true }: AssetsProps = {}): JSX.Element {
  const { frame, frameForm } = useValues(frameLogic)
  const assetsLogicProps = { frameId: frame.id }
  useMountedLogic(assetsLogic(assetsLogicProps))
  const { sendEvent } = useActions(frameLogic)
  const {
    assetsLoading,
    assetsRefreshing,
    assetStats,
    assetTree,
    diskStats,
    showSystemFolders,
    showHiddenFiles,
    storageUnmounted,
    colorProfileKeys,
    foldersLoading,
    storage,
    storages,
    showStorageSwitch,
    storageRootPath,
    fontSyncElsewhere,
  } = useValues(assetsLogic(assetsLogicProps))
  useMountedLogic(assetColorsLogic(assetsLogicProps))
  const { openEditor: openColorEditor } = useActions(assetColorsLogic(assetsLogicProps))
  const { secondsBetweenImages } = useValues(slideshowSettingsLogic)
  const { openSettings: openSlideshowSettings } = useActions(slideshowSettingsLogic)
  const { frameAssetFolderExpansion } = useValues(workspaceLogic)
  const {
    refreshAssets,
    syncAssets,
    uploadAssets,
    resizeAndUploadAssets,
    uploadDroppedFiles,
    deleteAsset,
    renameAsset,
    createFolder,
    installImageScene: installImageSceneOnFrame,
  } = useActions(assetsLogic(assetsLogicProps))
  const { toggleShowSystemFolders, toggleShowHiddenFiles, setStorage } = useActions(assetsLogic(assetsLogicProps))
  const { setFrameAssetFolderExpanded } = useActions(workspaceLogic)
  // Font sync copies a control plane's font store onto the frame, into the
  // fonts/ directory the renderer reads (utils/font.nim: {assets}/fonts/<name>,
  // each read in place on embedded, docs/esp32-fonts.md).
  //
  // A backend syncs the faces bundled with the repo plus the project's own
  // uploads, over SSH. The cloud has no project asset store, so it syncs the
  // bundled set only, one asset_put per font — minutes of work it streams
  // progress for. The on-device panel is the only place with nothing to sync
  // FROM: it is the device.
  //
  // The action is always offered and says why when it cannot run, because
  // hiding it answered no one's "where is Sync fonts".
  const readOnly = false
  const syncDisabledReason = isVirtualFrame(frame)
    ? 'Virtual frames render in your browser, with the fonts bundled into the renderer.'
    : workspaceMode() === 'frameAdmin'
      ? 'This panel runs on the frame itself, so there is no font store to copy from. Upload a .ttf into the fonts/ folder here instead — the renderer reads the same place.'
      : fontSyncElsewhere
        ? `Fonts go in the assets folder, where the renderer reads them. Switch to ${
            storages.find((option) => option.id === DEFAULT_ASSET_STORAGE)?.name ?? 'it'
          } to sync them.`
        : isEmbeddedHardwareFrame(frame) && storageUnmounted
          ? 'No SD card in this frame, so fonts have nowhere to go. Insert one and refresh.'
          : null
  const showSyncAction = true

  // syncAssets registers a long-running task toast, so no need to open logs
  const handleSyncAssets = () => {
    syncAssets()
  }

  const reportImageSceneFailure = (subject: string, error: unknown): void => {
    reportTaskOutcome('error', {
      frameId: frame.id,
      kind: 'save',
      title: `Create image scene for ${subject}`,
      detail: error instanceof Error && error.message ? error.message : 'Failed to create the image scene',
    })
  }

  // Where a scene on the frame finds the storage shown: the assets folder as
  // the form has it, or the internal storage's mount.
  const sceneRootPath =
    storage === DEFAULT_ASSET_STORAGE ? frameForm.assets_path || frame.assets_path || '/srv/assets' : storageRootPath

  // Where an asset is for a scene on the frame: its folder as the frame sees
  // it, and the file's name within it (none for a folder).
  const imageSceneTarget = (path: string, isFile: boolean): { imageFolder: string; filename: string } => {
    const parts = path.replace(/^\.\//, '').split('/').filter(Boolean)
    const filename = isFile ? parts.pop() || path : ''
    const folderPath = parts.join('/')
    return { imageFolder: folderPath ? `${sceneRootPath}/${folderPath}` : sceneRootPath, filename }
  }

  const createImageScene = async (path: string): Promise<void> => {
    const { imageFolder, filename } = imageSceneTarget(path, true)
    const sceneId = uuidv4()
    const scene = buildLocalImageScene(filename, imageFolder, sceneId)
    try {
      await sendEvent('uploadScenes', { scenes: [scene], sceneId })
    } catch (error) {
      console.error(error)
      reportImageSceneFailure(filename, error)
    }
  }

  const createImageFolderScene = async (path: string): Promise<void> => {
    const { imageFolder } = imageSceneTarget(path, false)
    const sceneId = uuidv4()
    const scene = buildLocalImageFolderScene(imageFolder, sceneId, secondsBetweenImages)
    try {
      await sendEvent('uploadScenes', { scenes: [scene], sceneId })
    } catch (error) {
      console.error(error)
      reportImageSceneFailure(imageFolder, error)
    }
  }

  const installImageScene = (path: string): void => installImageSceneOnFrame(imageSceneTarget(path, true))
  const installImageFolderScene = (path: string): void =>
    installImageSceneOnFrame({
      imageFolder: imageSceneTarget(path, false).imageFolder,
      seconds: secondsBetweenImages,
      // The whole storage: its folder's name (`assets`) says nothing.
      ...(path.replace(/^\.\//, '') ? {} : { name: 'Slideshow' }),
    })

  return (
    <div
      className={clsx(
        'assets-panel frame-tool-panel @container',
        scrollContainer ? 'h-full overflow-y-auto pr-2' : 'overflow-visible'
      )}
    >
      {showStorageSwitch ? <AssetStorageSwitch storages={storages} storage={storage} onSelect={setStorage} /> : null}
      {assetsLoading && (!assetTree.children || Object.keys(assetTree.children).length === 0) ? (
        <AssetsLoadingSkeleton />
      ) : (
        <div className="space-y-1">
          <AssetsSummaryHeader
            rootName={assetTree.name}
            stats={assetStats}
            diskStats={diskStats}
            showSyncAction={showSyncAction}
            syncDisabledReason={syncDisabledReason}
            isReloading={assetsLoading || assetsRefreshing}
            onRefresh={refreshAssets}
            onSync={handleSyncAssets}
            onSlideshowSettings={openSlideshowSettings}
          />
          {storageUnmounted ? <StorageUnmountedNotice /> : null}
          <TreeNode
            node={assetTree}
            frameId={frame.id}
            storage={storage}
            uploadAssets={uploadAssets}
            resizeAndUploadAssets={resizeAndUploadAssets}
            deleteAsset={deleteAsset}
            renameAsset={renameAsset}
            createFolder={createFolder}
            createImageScene={createImageScene}
            createImageFolderScene={createImageFolderScene}
            installImageScene={installImageScene}
            installImageFolderScene={installImageFolderScene}
            uploadDroppedFiles={uploadDroppedFiles}
            frameAssetFolderExpansion={frameAssetFolderExpansion}
            setFrameAssetFolderExpanded={setFrameAssetFolderExpanded}
            showSystemFolders={showSystemFolders}
            toggleShowSystemFolders={toggleShowSystemFolders}
            showHiddenFiles={showHiddenFiles}
            toggleShowHiddenFiles={toggleShowHiddenFiles}
            readOnly={readOnly}
            colorProfileKeys={colorProfileKeys}
            foldersLoading={foldersLoading}
            openColorEditor={openColorEditor}
          />
        </div>
      )}
      <AssetColorsModal frameId={frame.id} />
      <SlideshowSettingsModal />
      <ResizeUploadDialog />
    </div>
  )
}
