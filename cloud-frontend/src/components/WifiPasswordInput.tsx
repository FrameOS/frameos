import { EyeIcon, EyeSlashIcon } from '@heroicons/react/20/solid'
import clsx from 'clsx'
import type { ReactElement } from 'react'

import { NOT_A_LOGIN } from '../../../frontend/src/utils/notALogin'

/** A Wi-Fi password, masked until its eye is pressed: flash.frameos.net's
 * (flasher/FlasherApp.tsx) and the cloud's Add frame (Esp32CloudFlasher.tsx).
 * Each page gives it its own look; whoever holds the password holds `shown`. */
export function WifiPasswordInput({
  label,
  value,
  shown,
  onChange,
  onToggle,
  inputClassName,
  buttonClassName,
  disabled = false,
  placeholder,
  maxLength,
}: {
  label: string
  value: string
  shown: boolean
  onChange: (password: string) => void
  onToggle: () => void
  inputClassName: string
  /** The eye's own colors. */
  buttonClassName: string
  disabled?: boolean
  placeholder?: string
  maxLength?: number
}): ReactElement {
  const Icon = shown ? EyeSlashIcon : EyeIcon
  const action = shown ? 'Hide the password' : 'Show the password'
  return (
    <span className="relative block">
      <input
        className={clsx(inputClassName, 'pr-10')}
        aria-label={label}
        type={shown ? 'text' : 'password'}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        disabled={disabled}
        maxLength={maxLength}
        placeholder={placeholder}
        value={value}
        {...NOT_A_LOGIN}
        onChange={(event) => onChange(event.target.value)}
      />
      <button
        type="button"
        className={clsx(
          'absolute inset-y-0 right-0 flex w-10 items-center justify-center rounded-lg transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400',
          buttonClassName
        )}
        aria-label={action}
        title={action}
        onClick={onToggle}
      >
        <Icon className="h-5 w-5" aria-hidden />
      </button>
    </span>
  )
}
