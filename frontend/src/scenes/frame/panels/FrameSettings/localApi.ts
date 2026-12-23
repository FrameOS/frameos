// The frame's own HTTP API as the settings show it (docs/local-api.md): the
// example and the words, on both planes. No imports. What the access key may
// send is the `http:write` column of docs/events-contract.json.

export const LOCAL_API_SETTINGS_ANCHOR = 'frame-settings-local-api'

export const LOCAL_API_EVENTS: readonly { name: string; does: string; body?: string }[] = [
  { name: 'turnOn', does: 'turns the screen on' },
  { name: 'turnOff', does: 'turns the screen off' },
  { name: 'render', does: 'renders the scene again' },
  { name: 'setCurrentScene', does: 'shows another scene', body: '{"sceneId": "<scene id>"}' },
]

export const LOCAL_API_KEY_CAN =
  'The key can switch scenes, set their fields, turn the screen on and off and read the image.'
export const LOCAL_API_KEY_CANNOT = 'It cannot restart the frame, push scenes or open the admin panel.'

/** A shell line that turns the screen on. `address` is host:port; the key is always the reader's to fill in. */
export function localApiExample(address = '<ip>:8787'): string {
  return `curl -X POST http://${address}/event/turnOn \\\n  -H "Authorization: Bearer <access key>"`
}
