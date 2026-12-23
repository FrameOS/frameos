import { useState } from 'react'
import copy from 'copy-to-clipboard'
import { Button } from '../../../../../components/Button'
import { Code } from '../../../../../components/Code'
import { Tooltip } from '../../../../../components/Tooltip'
import { cloudFrameSupportsLocalApiOnScreen, localApiOnScreenMinVersion } from '../../../../../utils/cloudFrameSettings'
import { useFrameSettings } from '../frameSettingsContext'
import {
  LOCAL_API_EVENTS,
  LOCAL_API_KEY_CAN,
  LOCAL_API_KEY_CANNOT,
  LOCAL_API_SETTINGS_ANCHOR,
  localApiExample,
} from '../localApi'
import { SectionBody, SectionHeading } from './FrameSettingsSection'

/** A request to copy, and the events worth sending: the same on both planes (docs/local-api.md). */
export function LocalApiExample({ address }: { address?: string | undefined }): JSX.Element {
  const [copied, setCopied] = useState(false)
  const example = localApiExample(address)
  return (
    <div className="space-y-2 text-sm">
      <div className="flex items-start gap-2">
        <Code className="block min-w-0 flex-1" data-testid="local-api-example">
          {example}
        </Code>
        <Button
          type="button"
          color="secondary"
          size="small"
          onClick={() => {
            copy(example)
            setCopied(true)
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
      <p>Useful events, in place of turnOn:</p>
      <ul className="list-disc space-y-1 pl-5">
        {LOCAL_API_EVENTS.map(({ name, does, body }) => (
          <li key={name}>
            <Code>{name}</Code> {does}
            {body ? (
              <>
                , with the body <Code>{body}</Code>
              </>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  )
}

/**
 * How to call a cloud frame from the owner's own network. It binds no field
 * and asks the frame for nothing: the access key lives on the frame, which
 * shows it on its own screen, and the cloud never has it (docs/cloud-frames.md
 * "The frame's HTTP access key").
 */
export function LocalApiSection(): JSX.Element {
  const { frame } = useFrameSettings()
  const onScreen = cloudFrameSupportsLocalApiOnScreen(frame.frameos_version)
  return (
    <>
      <SectionHeading id={LOCAL_API_SETTINGS_ANCHOR}>
        <span className="inline-flex items-center gap-1.5">
          Local API
          <Tooltip
            label="Local API help"
            titleClassName="w-72"
            title="Lets devices on your network, like Homey or Home Assistant, control this frame directly. Local network access is the other way around: it lets scenes reach your devices."
          />
        </span>
      </SectionHeading>
      <SectionBody className="space-y-3 text-sm">
        <p>
          Home automation on your network can control this frame directly, with the frame&apos;s access key. The key
          lives on the frame. FrameOS Cloud does not have it.
        </p>
        {onScreen ? (
          <p data-testid="local-api-where">
            To see it, open the settings on the frame&apos;s own screen (swipe down from the top), then Local API, then
            Show access key. You can make a new key there too: everything that uses the old one stops working.
          </p>
        ) : (
          <p data-testid="local-api-where">
            Update the frame to FrameOS {localApiOnScreenMinVersion} or newer to see the key in the settings on its own
            screen, under Local API.
          </p>
        )}
        {onScreen && frame.frame_settings_on_screen === false ? (
          <p data-testid="local-api-off">
            Frame settings on the screen is off for this frame. Turn it on to see the key there.
          </p>
        ) : null}
        <p>
          On a frame you cannot tap, turn on QR Control Code, scan the code and copy what follows <Code>k=</Code> in the
          link.
        </p>
        <LocalApiExample />
        <p className="frameos-muted text-xs">
          {LOCAL_API_KEY_CAN} {LOCAL_API_KEY_CANNOT}
        </p>
      </SectionBody>
    </>
  )
}
