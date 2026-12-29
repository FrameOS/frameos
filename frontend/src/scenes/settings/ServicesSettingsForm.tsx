import { useActions, useValues } from 'kea'
import { Form, Group } from 'kea-forms'

import { Box } from '../../components/Box'
import { Button } from '../../components/Button'
import { Field } from '../../components/Field'
import { H6 } from '../../components/H6'
import { NumberTextInput } from '../../components/NumberTextInput'
import { Select } from '../../components/Select'
import { Switch } from '../../components/Switch'
import { TextInput } from '../../components/TextInput'
import { sceneLogic } from '../sceneLogic'
import { globalSettingsSectionIsAllowed, workspaceMode } from '../workspace/workspaceSurfaces'
import { settingsLogic } from './settingsLogic'
import { ServiceKeyCards } from './ServiceKeyCards'
import { AI_CHAT_MODELS, AI_PROVIDER_NAMES } from '../../utils/aiChatModels'

export function SettingsGroupDivider({ label }: { label: string }): JSX.Element {
  return (
    <div className="settings-group-divider" aria-hidden="true">
      <span>{label}</span>
    </div>
  )
}

/** The chat models on offer, and the one in use where it is another (typed
 * before there was a list, or set over the API). */
function chatModelOptions(current: string): { value: string; label: string }[] {
  const known = AI_CHAT_MODELS.some((model) => model.id === current)
  return [
    { value: '', label: 'Default' },
    ...AI_CHAT_MODELS.map(({ id, label, provider, shared }) => ({
      value: id,
      label: shared ? label : `${label} (your own ${AI_PROVIDER_NAMES[provider]} key)`,
    })),
    ...(current && !known ? [{ value: current, label: current }] : []),
  ]
}

// The "Services" part of the global settings: the keys scenes read, a card a
// service (ServiceKeyCards), and what the control plane itself uses and no
// frame is ever sent (the AI chat's key and models, PostHog, the Home
// Assistant sync). One form over settingsLogic's `settings`, saved by the
// page's Save button. Self-hosted it is one group of the long settings page
// (with the divider); on the cloud it is the whole "Service keys" page.
//
// The mode's allow-list (workspaceSurfaces.ts allowedGlobalSettingsSections)
// decides which sections exist.
export function ServicesSettingsForm({ divider = true }: { divider?: boolean }): JSX.Element {
  const {
    settings,
    savedSettings,
    openAiModelOverridesExpanded,
    isSyncingHomeAssistant,
    homeAssistantMqttHostDefault,
  } = useValues(settingsLogic)
  const { submitSettings, syncHomeAssistant, toggleOpenAiModelOverrides } = useActions(settingsLogic)
  const { isHassioIngress } = useValues(sceneLogic)
  const mode = workspaceMode()
  const showSection = (sectionId: string): boolean => globalSettingsSectionIsAllowed(mode, sectionId)
  const showBackendOnlyFields = mode !== 'cloud'

  return (
    <>
      {divider ? <SettingsGroupDivider label="Services" /> : null}
      <Form logic={settingsLogic} formKey="settings" props={{}} onSubmit={submitSettings} className="space-y-4">
        {showSection('settings-services') ? (
          <div>
            <H6 id="settings-services" className="pt-4">
              Service keys
            </H6>
            <p className="frameos-muted py-2 text-sm">
              Saved once, for every scene that uses them. A frame gets only the keys its scenes ask for.
            </p>
            <ServiceKeyCards />
          </div>
        ) : null}
        {showSection('settings-ai-chat') ? (
          <Group name="openAI">
            <H6 id="settings-ai-chat" className="pt-4">
              AI chat
            </H6>
            <Box className="p-2 space-y-2">
              <p className="text-sm leading-loose">
                {showBackendOnlyFields
                  ? 'The key the AI in this workspace uses to write and change scenes. It is never sent to a frame.'
                  : 'The model that writes and changes your scenes, and your own keys for it. A key of your own is used first and is never sent to a frame. Voice chat always needs OpenAI to hear speech.'}
              </p>
              <Field name="backendApiKey" label="OpenAI API key" secret={!!savedSettings?.openAI?.backendApiKey}>
                <TextInput name="backendApiKey" />
              </Field>
              {showBackendOnlyFields ? null : (
                <>
                  <Field
                    name="anthropicBackendApiKey"
                    label="Anthropic API key"
                    secret={!!savedSettings?.openAI?.anthropicBackendApiKey}
                  >
                    <TextInput name="anthropicBackendApiKey" />
                  </Field>
                  <Field
                    name="chatModel"
                    label="Chat model"
                    tooltip="A model you have no key for, and that is not in the free allowance, runs as the default instead."
                  >
                    {({ value, onChange }) => (
                      <Select
                        value={typeof value === 'string' ? value : ''}
                        onChange={onChange}
                        options={chatModelOptions(typeof value === 'string' ? value : '')}
                      />
                    )}
                  </Field>
                </>
              )}
              <div className="pt-1">
                <Button size="small" color="secondary" onClick={toggleOpenAiModelOverrides}>
                  {openAiModelOverridesExpanded ? 'Hide model settings' : 'Show model settings'}
                </Button>
              </div>
              {openAiModelOverridesExpanded ? (
                <div className="space-y-2 border-t border-slate-500/20 pt-3">
                  {showBackendOnlyFields ? (
                    <Field name="model" label="Model">
                      <TextInput name="model" placeholder="gpt-6.3-astra" />
                    </Field>
                  ) : null}
                  {showBackendOnlyFields ? (
                    <Field
                      name="chatModel"
                      label="Chat model"
                      tooltip="OpenAI model the workspace chat runs on. Leave empty for the default."
                    >
                      <TextInput name="chatModel" placeholder="Use shared model" />
                    </Field>
                  ) : null}
                  <Field
                    name="chatReasoningEffort"
                    label="Reasoning effort"
                    tooltip="How much the model thinks before answering. Higher is slower and costs more; it mostly pays off on complex scene builds. Ignored by models without reasoning."
                  >
                    {({ value, onChange }) => (
                      <Select
                        value={typeof value === 'string' ? value : ''}
                        onChange={onChange}
                        options={[
                          { value: '', label: 'Default (low)' },
                          { value: 'low', label: 'Low' },
                          { value: 'medium', label: 'Medium' },
                          { value: 'high', label: 'High' },
                          { value: 'xhigh', label: 'Extra high' },
                          { value: 'max', label: 'Max' },
                        ]}
                      />
                    )}
                  </Field>
                  {showBackendOnlyFields ? (
                    <>
                      <Field name="sceneModel" label="Scene generation model">
                        <TextInput name="sceneModel" placeholder="Use shared model" />
                      </Field>
                      <Field name="reviewModel" label="Scene review model">
                        <TextInput name="reviewModel" placeholder="Use shared model" />
                      </Field>
                      <Field name="appChatModel" label="App chat model">
                        <TextInput name="appChatModel" placeholder="Use shared model" />
                      </Field>
                      <Field name="appEditModel" label="App edit chat model">
                        <TextInput name="appEditModel" placeholder="Use shared model" />
                      </Field>
                    </>
                  ) : null}
                </div>
              ) : null}
            </Box>
          </Group>
        ) : null}
        {showSection('settings-posthog') ? (
          <Group name="posthog">
            <H6 id="settings-posthog" className="pt-4">
              PostHog
            </H6>
            <Box className="p-2 space-y-2">
              <Field name="backendApiKey" label="Backend API key" secret={!!savedSettings?.posthog?.backendApiKey}>
                <TextInput />
              </Field>
              <Field name="backendHost" label="Backend host">
                <TextInput placeholder="https://us.i.posthog.com" />
              </Field>
              <Field name="backendEnableErrorTracking" label="Backend - enable error tracking">
                <Switch fullWidth />
              </Field>
              <Field name="backendEnableLlmAnalytics" label="Backend - enable llm analytics">
                <Switch fullWidth />
              </Field>
            </Box>
          </Group>
        ) : null}
        {showSection('settings-home-assistant') ? (
          <Group name="homeAssistant">
            <H6 id="settings-home-assistant" className="pt-4">
              Home Assistant sync
            </H6>
            <Box className="p-2 space-y-2">
              <Field
                name="syncEnabled"
                label="Share frames with Home Assistant"
                tooltip={
                  <>
                    Each frame becomes a device (via MQTT discovery) with a live image, status and scene sensors (the
                    scene sensor carries the showing scene's settings as attributes), a scene selector, a display switch
                    and refresh / next / previous / restart / reboot buttons, and frame events are forwarded to the Home
                    Assistant event bus as <code>frameos_event</code> for use in automations. Archived frames are not
                    shared.
                  </>
                }
              >
                <Switch fullWidth />
              </Field>
              {isHassioIngress ? (
                <p className="frameos-muted text-sm leading-loose">
                  Running as a Home Assistant add-on: the Home Assistant connection and the MQTT broker (Mosquitto
                  add-on) are discovered automatically. The Home Assistant service key above is only needed by Home
                  Assistant apps running on your frames.
                </p>
              ) : null}
              {!isHassioIngress && settings?.homeAssistant?.syncEnabled ? (
                <>
                  <p className="text-sm leading-loose">
                    To get an MQTT login, in Home Assistant go to Settings → Apps → Mosquitto broker → Configuration →
                    Logins → Add. Then press the Save button.
                  </p>
                  <Field name="mqttUsername" label="MQTT username">
                    <TextInput />
                  </Field>
                  <Field
                    name="mqttPassword"
                    label="MQTT password"
                    secret={!!savedSettings?.homeAssistant?.mqttPassword}
                  >
                    <TextInput />
                  </Field>
                  <Field name="mqttHost" label="MQTT host (optional)">
                    <TextInput placeholder={homeAssistantMqttHostDefault} />
                  </Field>
                  <Field name="mqttPort" label="MQTT port (optional)">
                    <NumberTextInput placeholder="1883" />
                  </Field>
                </>
              ) : null}
              {settings?.homeAssistant?.syncEnabled ? (
                <div className="pt-1">
                  <Button size="small" color="secondary" onClick={syncHomeAssistant} disabled={isSyncingHomeAssistant}>
                    {isSyncingHomeAssistant ? 'Syncing...' : 'Save & sync now'}
                  </Button>
                </div>
              ) : null}
            </Box>
          </Group>
        ) : null}
      </Form>
    </>
  )
}
