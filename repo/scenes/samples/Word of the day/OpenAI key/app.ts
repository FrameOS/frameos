// Whether the frame has an OpenAI API key. Until it has, the scene shows
// where the key goes on the whole panel, in place of its picture and page.
export function get(app: FrameOSApp, context: FrameOSContext) {
  return !!(app.state.apiKey || frameos.getSetting('openAI', 'apiKey'))
}
