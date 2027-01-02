import { useActions, useValues } from 'kea'
import { A } from 'kea-router'
import clsx from 'clsx'
import { Cog6ToothIcon } from '@heroicons/react/24/outline'

import { projectsModel } from '../../../models/projectsModel'
import { urls } from '../../../urls'

// Which frames the frames home shows (cloud only): all of them, one
// project's, or the ones other people shared with this account. Drawn only
// when there is something to pick between.
export function ProjectSwitcher(): JSX.Element | null {
  const { projectSwitcherVisible, filterOptions, activeProjectFilter } = useValues(projectsModel)
  const { setProjectFilter } = useActions(projectsModel)

  if (!projectSwitcherVisible) {
    return null
  }

  return (
    <nav aria-label="Projects" className="mb-4">
      <div className="mb-1 flex items-center justify-between px-2">
        <span className="text-xs font-semibold uppercase tracking-wide text-slate-400">Projects</span>
        <A
          href={urls.settings('projects')}
          title="Projects & sharing"
          aria-label="Projects & sharing"
          className="frameos-icon-button rounded-lg p-1 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
        >
          <Cog6ToothIcon className="h-4 w-4" />
        </A>
      </div>
      <ul className="space-y-0.5">
        {filterOptions.map((option) => {
          const active = option.key === activeProjectFilter
          return (
            <li key={option.key}>
              <button
                type="button"
                aria-current={active ? 'true' : undefined}
                onClick={() => setProjectFilter(option.key)}
                className={clsx(
                  'flex w-full items-center justify-between gap-2 rounded-xl px-3 py-1.5 text-left text-sm font-medium transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400',
                  active ? 'frameos-settings-nav-link-active' : 'text-slate-700 hover:bg-slate-100'
                )}
              >
                <span className="min-w-0 truncate">{option.label}</span>
                <span className="shrink-0 text-xs font-semibold opacity-60">{option.count}</span>
              </button>
            </li>
          )
        })}
      </ul>
    </nav>
  )
}
