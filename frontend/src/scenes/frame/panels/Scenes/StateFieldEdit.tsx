import { ColorInput } from '../../../../components/ColorInput'
import { FontSelect } from '../../../../components/FontSelect'
import { NumberTextInput } from '../../../../components/NumberTextInput'
import { RefreshIntervalInput } from '../../../../components/RefreshIntervalInput'
import { Select } from '../../../../components/Select'
import { selectFieldOptions } from '../../../../utils/selectOptions'
import { fieldPlaceholder } from '../../../../utils/settingsKey'
import { TextArea } from '../../../../components/TextArea'
import { TextInput } from '../../../../components/TextInput'
import { PathInput } from '../Assets/PathInput'
import { FrameId, StateField } from '../../../../types'
import { booleanFieldValue } from '../../../../utils/booleanField'
import { REFRESH_INTERVAL_ROLE } from '../../../../utils/refreshInterval'
import type { GeoLocation } from '../../../../utils/geolocation'
import { WithLocateButton } from '../../../../components/LocateButton'

/** The "true"/"false" option for a boolean value in either shape (a real
 * `true` from the frame's state or a scene default matched no option). */
function booleanSelectValue(value: unknown): string | undefined {
  return value === undefined || value === null || value === '' ? undefined : String(booleanFieldValue(value))
}

interface StateFieldEditProps {
  field: StateField
  value: string
  onChange: (value: any) => void
  currentState: Record<string, any>
  stateChanges: Record<string, any>
  /** Enables the file/folder picker for 'path' fields; without it they render as plain text. */
  frameId?: FrameId
  /** On the first of a scene's latitude and longitude fields
   * (`locationFieldPair`): a locate button at the input's end, which sets
   * both to the browser's location. */
  onLocate?: (location: GeoLocation) => void
}

export function StateFieldEdit({ onLocate, ...props }: StateFieldEditProps): JSX.Element {
  return onLocate ? (
    <WithLocateButton onLocate={onLocate}>
      <StateFieldInput {...props} />
    </WithLocateButton>
  ) : (
    <StateFieldInput {...props} />
  )
}

function StateFieldInput({
  field,
  stateChanges,
  currentState,
  value,
  onChange,
  frameId,
}: Omit<StateFieldEditProps, 'onLocate'>): JSX.Element {
  return field.type === 'path' && frameId !== undefined ? (
    <PathInput
      frameId={frameId}
      placeholder={fieldPlaceholder(field)}
      value={stateChanges[field.name] ?? currentState[field.name] ?? value ?? field.value}
      onChange={onChange}
      pick={field.pick}
      extensions={field.extensions}
    />
  ) : field.type === 'select' ? (
    <Select
      value={stateChanges[field.name] ?? currentState[field.name] ?? value ?? field.value}
      onChange={onChange}
      options={selectFieldOptions(field.options)}
    />
  ) : field.type === 'boolean' ? (
    <Select
      value={booleanSelectValue(stateChanges[field.name] ?? currentState[field.name] ?? value ?? field.value)}
      onChange={onChange}
      options={['true', 'false'].map((option) => ({ label: option, value: option }))}
    />
  ) : field.type === 'text' ? (
    <TextArea
      placeholder={fieldPlaceholder(field)}
      value={stateChanges[field.name] ?? currentState[field.name] ?? value ?? field.value}
      onChange={onChange}
      rows={3}
    />
  ) : field.type === 'font' ? (
    <FontSelect
      value={stateChanges[field.name] ?? currentState[field.name] ?? value ?? field.value}
      onChange={onChange}
    />
  ) : field.role === REFRESH_INTERVAL_ROLE ? (
    <RefreshIntervalInput
      placeholder={fieldPlaceholder(field)}
      value={stateChanges[field.name] ?? currentState[field.name] ?? value ?? field.value}
      onChange={onChange}
    />
  ) : field.type === 'integer' || field.type === 'float' ? (
    <NumberTextInput
      placeholder={fieldPlaceholder(field)}
      value={stateChanges[field.name] ?? currentState[field.name] ?? value ?? field.value}
      onChange={onChange}
    />
  ) : field.type === 'color' ? (
    <ColorInput
      placeholder={fieldPlaceholder(field)}
      value={stateChanges[field.name] ?? currentState[field.name] ?? value ?? field.value}
      onChange={onChange}
      className="!p-0"
    />
  ) : field.type === 'date' ? (
    <TextInput
      type="date"
      placeholder={fieldPlaceholder(field)}
      value={stateChanges[field.name] ?? currentState[field.name] ?? value ?? field.value}
      onChange={onChange}
    />
  ) : (
    <TextInput
      placeholder={fieldPlaceholder(field)}
      value={stateChanges[field.name] ?? currentState[field.name] ?? value ?? field.value}
      onChange={onChange}
    />
  )
}
