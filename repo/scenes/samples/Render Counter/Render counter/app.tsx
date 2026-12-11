// @name Render counter
// A number that goes up by one at every render: how often the frame draws,
// shown. The count is the scene's `renderCount` field, kept across restarts,
// and the scene's "Sleep between renders" is how long until the next.

export function get(app: FrameOSApp, context: FrameOSContext) {
  const W = context?.imageWidth ?? app.frame.width
  const H = context?.imageHeight ?? app.frame.height
  const before = parseInt(String(app.state.renderCount ?? '0'), 10)
  const text = String((isFinite(before) ? before : 0) + 1)
  frameos.setState('renderCount', text)
  // 200 px where the panel has the room for its digits.
  const size = Math.max(16, Math.floor(Math.min(200, H * 0.8, (W * 0.86) / Math.max(1, text.length * 0.62))))
  return (
    <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`}>
      <rect x={0} y={0} width={W} height={H} fill="#000000" />
      <text x={W / 2} y={H / 2} fontSize={size} fontWeight="bold" fill="#ffffff"
        textAnchor="middle" dominantBaseline="middle">{text}</text>
    </svg>
  )
}
