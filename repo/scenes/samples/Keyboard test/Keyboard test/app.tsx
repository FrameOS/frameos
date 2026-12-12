// @name Keyboard test
// What a keyboard plugged into the frame types: the text so far, the last
// key and how many came. The three are the scene's fields `text`, `lastKey`
// and `count`, kept in memory while the scene runs.

export function get(app: FrameOSApp, context: FrameOSContext) {
  const W = context?.imageWidth ?? app.frame.width
  const typed = String(app.state.text || '')
  const count = Number(app.state.count || 0)
  // 32 px on a panel 512 px wide or more, the same share of a narrower one.
  const size = Math.max(14, Math.min(32, Math.round(W / 16)))
  const line = Math.round(size * 1.2)
  // Until a key comes, what to do.
  const lines = !count && !typed
    ? ['Type on a keyboard plugged into the frame.', '',
      'What you type shows here, and under it the last key and how many came.']
    : [...`${typed}_`.split('\n'), '', `last key: ${app.state.lastKey || ''}`, `${count} keys`]
  return (
    <div className={`w-full h-full flex flex-col bg-white text-black p-[${Math.round(size / 2)}px] text-[${size}px] leading-[${line}px] overflow-hidden`}>
      {lines.map((text) => (text ? <span className="break-words">{text}</span> : <div className={`h-[${line}px] shrink-0`} />))}
    </div>
  )
}

export function onEvent(app: FrameOSApp, context: FrameOSContext) {
  const key = context.payload || {}
  const text = String(app.state.text || '')
  if (context.event === 'textInput') {
    frameos.setState('text', text + key.text)
    return true
  }
  if (context.event !== 'keyDown') return false
  frameos.setState('lastKey', `${key.ctrl ? 'Ctrl+' : ''}${key.alt ? 'Alt+' : ''}${key.meta ? 'Meta+' : ''}${key.key} (${key.code}${key.repeat ? ', repeat' : ''})`)
  frameos.setState('text', key.key === 'Backspace' ? text.slice(0, -1) : key.key === 'Enter' ? text + '\n' : key.key === 'Escape' ? '' : text)
  frameos.setState('count', (Number(app.state.count) || 0) + 1)
  return true
}
