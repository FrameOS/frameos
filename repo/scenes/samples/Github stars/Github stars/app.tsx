// @name Github stars
// How many stars a repository on GitHub has: its name over the count, the
// count as big as the panel allows, the date in the corner. GitHub is asked
// once in five minutes; the last count is kept in the scene's `stars` field.

const pad = (n: number) => String(n).padStart(2, '0')

// The repository's star count, or -1 when GitHub did not say.
function starsOf(repository: string): number {
  const kept = frameos.recall('stars')
  if (kept && kept.asked === repository && Date.now() - kept.at < 5 * 60 * 1000) return kept.stars
  let stars = -1
  const reply = frameos.httpRequest(`https://api.github.com/repos/${repository}`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'FrameOS' },
  })
  if (reply.status === 200) {
    try {
      const count = JSON.parse(reply.body || '').stargazers_count
      if (typeof count === 'number') stars = count
    } catch (error) {}
  }
  // A count is kept for five minutes; a failure is asked again at the next render.
  if (stars >= 0) frameos.remember('stars', { asked: repository, at: Date.now(), stars })
  return stars
}

export function get(app: FrameOSApp, context: FrameOSContext) {
  const W = context?.imageWidth ?? app.frame.width
  const H = context?.imageHeight ?? app.frame.height
  const round = context?.round === true
  const name = String(app.state.repository || '').trim()
  const stars = name ? starsOf(name) : -1
  frameos.setState('stars', stars)

  // Each line's size from the room it has (the face's letters are about 0.6
  // of the size wide). On a round panel the date goes under them.
  const head = Math.max(12, Math.round(Math.min(H * 0.075, (W * 0.8) / (0.58 * Math.max(10, name.length)))))
  const small = Math.max(14, Math.round(Math.min(W, H) / 28))
  const count = String(stars).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  const big = Math.round(Math.min(H * (round ? 0.3 : 0.4), (W * 0.8) / (0.6 * Math.max(2, count.length))))
  const now = new Date(Date.now())
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  const line = (size: number) => `text-[${size}px] leading-[${Math.round(size * 1.2)}px] text-center`
  return (
    <div className="relative w-full h-full flex flex-col items-center justify-center bg-black text-white">
      <span className={line(head)}>{name || 'No repository yet'}</span>
      {stars >= 0 ? <span className={line(big)}>{count}</span> : null}
      <span className={line(head)}>{stars >= 0 ? (stars === 1 ? 'star' : 'stars') : name ? 'Could not fetch the stars' : "Add one in this scene's settings: user/repo"}</span>
      {round
        ? <span className={line(small)}>{date}</span>
        : <span className={`absolute right-[10px] bottom-[10px] text-[${small}px]`}>{date}</span>}
    </div>
  )
}
