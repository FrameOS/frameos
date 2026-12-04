import { useActions, useValues } from 'kea'
import clsx from 'clsx'
import type { FrameId } from '../../../../types'
import { nimConverterUrl, nimScenesBannerMessage } from '../../../../utils/sceneExecution'
import { nimScenesLogic, type NimSceneConversionOutcome } from './nimScenesLogic'

const outcomeLabel: Record<NimSceneConversionOutcome['status'], string> = {
  converted: 'converted',
  partial: 'converted in part: the Nim left needs porting by hand',
  failed: 'not converted',
}

/**
 * One banner over a frame's scenes while any of them carries Nim (compiled
 * scenes were removed in FrameOS 2026.12.0), with "Convert all"
 * (nimScenesLogic) and, after a run, what became of each scene. Nothing is
 * saved: the converted scenes wait in the frame's unsaved changes.
 */
export function NimScenesBanner({ frameId, className }: { frameId: FrameId; className?: string }): JSX.Element | null {
  const { nimScenes, convertingAll, convertingSceneId, conversionOutcomes } = useValues(nimScenesLogic({ frameId }))
  const { convertAllNimScenes, dismissConversionOutcomes } = useActions(nimScenesLogic({ frameId }))
  if (nimScenes.length === 0 && conversionOutcomes.length === 0) {
    return null
  }
  const convertingName = convertingSceneId
    ? (nimScenes.find((scene) => scene.id === convertingSceneId)?.name ?? convertingSceneId)
    : null
  return (
    <div className={clsx('app-compiled-warning mb-3 space-y-2 rounded-xl p-3 text-sm', className)}>
      {nimScenes.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2">
          <div className="min-w-0 flex-1">
            {nimScenesBannerMessage(nimScenes.length)}{' '}
            <a href={nimConverterUrl} target="_blank" rel="noreferrer" className="underline">
              About the converter
            </a>
          </div>
          <button
            type="button"
            disabled={convertingAll}
            onClick={() => convertAllNimScenes()}
            className="shrink-0 rounded-lg bg-amber-950 px-3 py-1.5 text-xs font-semibold text-amber-50 hover:bg-amber-800 disabled:opacity-60"
          >
            {convertingAll ? `Converting ${convertingName ?? '…'}` : 'Convert all'}
          </button>
        </div>
      ) : null}
      {conversionOutcomes.length > 0 ? (
        <div className="space-y-1">
          <ul className="space-y-1">
            {conversionOutcomes.map((outcome) => (
              <li key={outcome.sceneId}>
                <span className="font-semibold">{outcome.name}</span>: {outcomeLabel[outcome.status]}
                {outcome.error ? ` (${outcome.error})` : null}
                {outcome.lines.length > 0 ? <span className="opacity-80"> · {outcome.lines.join('; ')}</span> : null}
              </li>
            ))}
          </ul>
          {!convertingAll ? (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span>Nothing is saved yet: check the scenes, then save.</span>
              <button type="button" className="underline" onClick={() => dismissConversionOutcomes()}>
                Dismiss
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
