// @name Counter
// A number the frame's keys count: Next or the Action key adds one, Prev
// takes one away. The number is the scene's `number` field, so the frame's
// controls can set it too, and it is kept across restarts.

export function get(app: FrameOSApp, context: FrameOSContext) {
  const W = context?.imageWidth ?? app.frame.width
  const H = context?.imageHeight ?? app.frame.height
  const text = String(app.state.number ?? '')
  // 200 px where there is room, and never taller or wider than the panel.
  const size = Math.max(16, Math.floor(Math.min(200, H * 0.8, (W * 0.86) / Math.max(1, text.length * 0.58))))
  return (
    <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`}>
      <rect x={0} y={0} width={W} height={H} fill="#000000" />
      <text x={W / 2} y={H / 2} fontSize={size} fill="#ffffff" stroke="#fdff2e" strokeWidth={2}
        textAnchor="middle" dominantBaseline="middle">{text}</text>
    </svg>
  )
}

export function onEvent(app: FrameOSApp, context: FrameOSContext) {
  if (context.event !== 'button' || context.payload?.action !== 'press') return false
  const role = context.payload.role
  const step = role === 'next' || role === 'primary' ? 1 : role === 'prev' ? -1 : 0
  if (!step) return false
  frameos.setState('number', (Number(app.state.number) || 0) + step)
  return true
}
