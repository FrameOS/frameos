// Where the agenda's text goes in its half of the split. On a round panel
// the glass makes the halves two half-discs: the agenda is set against the
// split, each line as long as the circle is wide where it sits (the agenda
// app breaks the lines so), the block in the middle. Elsewhere the agenda
// reads from the top left, and the setup hint sits in the middle. (Not a code
// node: in a split's half `context.round` is false, the half being a room of
// its own; `app.frame.round` is the panel's.)
export function get(app: FrameOSApp) {
  const round = app.frame.round === true
  const url = typeof app.state.iCalURL === 'string' && app.state.iCalURL.trim() !== ''
  if (app.config.what === 'vAlign') return round || !url ? 'middle' : 'top'
  return round ? 'right' : url ? 'left' : 'center'
}
