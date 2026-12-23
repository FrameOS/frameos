// OpenAI text: one chat completion over frameos.httpRequest. An error is logged and
// given as the reply, so the frame says what is wrong where the answer goes.
const bytes = (text) => {
  let n = 0
  for (const ch of text) {
    const c = ch.codePointAt(0)
    n += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4
  }
  return n
}
const fail = (message) => (frameos.error(message), message)

export function get(app) {
  const { system, user, model } = app.config
  if (!system && !user) return fail('No system or user prompt provided in app config.')
  // getSetting: a FrameOS before 2026.12.8 leaves a settingsKey field empty.
  const apiKey = app.config.apiKey || frameos.getSetting('openAI', 'apiKey')
  if (!apiKey) return fail('Add an OpenAI API key in Settings.')

  frameos.log({ model, systemPromptChars: bytes(system), userPromptChars: bytes(user) })
  const r = frameos.httpRequest('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    }),
    timeoutMs: 60000,
  })
  if (r.status && r.status !== 200) {
    let detail = r.body
    try {
      const json = JSON.parse(r.body)
      const e = json?.error
      detail = typeof e?.message === 'string' ? e.message : typeof e === 'string' ? e : JSON.stringify(json)
    } catch {}
    return fail(`Error making request ${r.status}: ${detail}`)
  }
  try {
    if (!r.status) throw new Error(r.error)
    const reply = JSON.parse(r.body)?.choices?.[0]?.message?.content ?? ''
    frameos.log({ replyChars: bytes(reply) })
    return reply
  } catch (e) {
    return fail(`OpenAI API error: ${e.message}`)
  }
}
