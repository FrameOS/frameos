import { useActions, useValues } from 'kea'

import { Box } from '../../components/Box'
import { Button } from '../../components/Button'
import { Label } from '../../components/Label'
import { SecretField } from '../../components/SecretField'
import { Select } from '../../components/Select'
import { TextInput } from '../../components/TextInput'
import { KNOWN_SERVICES } from '../../generated/services.gen'
import { knownService, serviceFields, serviceTitle } from '../../utils/services'
import { settingsLogic } from './settingsLogic'

const OTHER_SERVICE = 'other'

function ServiceKeyCard({ service }: { service: string }): JSX.Element {
  const { settings, savedSettings } = useValues(settingsLogic)
  const { setSettingsValue, removeService } = useActions(settingsLogic)
  const known = knownService(service)
  const valueOf = (from: object | undefined, field: string): string =>
    String((from as Record<string, any> | undefined)?.[service]?.[field] ?? '')
  return (
    <Box id={`settings-service-${service}`} className="p-3 space-y-2">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="frameos-strong font-semibold">{serviceTitle(service)}</div>
          <p className="frameos-muted text-sm">
            {known?.about ?? 'A service of your own.'}{' '}
            {known?.link ? (
              <a className="frameos-link hover:underline" target="_blank" rel="noreferrer" href={known.link}>
                Get a key
              </a>
            ) : null}
          </p>
        </div>
        <Button size="small" color="secondary" className="shrink-0" onClick={() => removeService(service)}>
          Remove
        </Button>
      </div>
      {serviceFields(service, settings).map(({ name, label, secret, placeholder }) => {
        const id = `service-key-${service}-${name}`
        const input = (
          <TextInput
            id={id}
            value={valueOf(settings, name)}
            placeholder={placeholder ?? (secret ? 'Paste the key' : '')}
            onChange={(value) => setSettingsValue([service, name] as any, value)}
          />
        )
        return (
          <div key={name} className="space-y-1 @md:flex @md:gap-2">
            <Label className="@md:w-1/3" htmlFor={id}>
              {known ? label : <code>{`${service}.${name}`}</code>}
            </Label>
            <div className="w-full">
              {secret && valueOf(savedSettings, name) ? (
                <SecretField value={valueOf(savedSettings, name)}>{input}</SecretField>
              ) : (
                input
              )}
            </div>
          </div>
        )
      })}
    </Box>
  )
}

/** The keys scenes read, a card a service: those FrameOS knows and any other alike (docs/service-keys.md). */
export function ServiceKeyCards(): JSX.Element {
  const { serviceCards, serviceKeyDraft, serviceKeyDraftError } = useValues(settingsLogic)
  const { addService, setServiceKeyDraft, addOwnServiceKey } = useActions(settingsLogic)
  return (
    <div className="space-y-3">
      {serviceCards.map((service) => (
        <ServiceKeyCard key={service} service={service} />
      ))}
      <Select
        aria-label="Add service key"
        value={serviceKeyDraft === null ? '' : OTHER_SERVICE}
        options={[
          { value: '', label: 'Add service key...' },
          ...KNOWN_SERVICES.filter(({ id }) => !serviceCards.includes(id)).map(({ id, title }) => ({
            value: id,
            label: title,
          })),
          { value: OTHER_SERVICE, label: 'Something else' },
        ]}
        onChange={(service) =>
          !service || service === OTHER_SERVICE ? setServiceKeyDraft(service ? '' : null) : addService(service)
        }
      />
      {serviceKeyDraft !== null ? (
        <Box className="p-3 space-y-2">
          <p className="text-sm">
            Name the key as the scenes that use it do: the service, a dot and the key, like <code>todoist.token</code>.
          </p>
          <div className="flex items-center gap-2">
            <TextInput
              aria-label="Name of the key"
              placeholder="todoist.token"
              value={serviceKeyDraft}
              onChange={setServiceKeyDraft}
            />
            <Button
              size="small"
              color="secondary"
              className="shrink-0"
              onClick={addOwnServiceKey}
              disabled={!serviceKeyDraft.trim() || !!serviceKeyDraftError}
            >
              Add
            </Button>
          </div>
          {serviceKeyDraftError ? <p className="text-xs text-red-500">{serviceKeyDraftError}</p> : null}
        </Box>
      ) : null}
    </div>
  )
}
