// @name Video from URL
// One video from a web address, played on the whole screen: a file
// (https://…/clip.mp4, .webm, .mkv), a live stream (an HLS .m3u8 playlist)
// or a camera (rtsp://). Looped by default, and a stream that drops is opened
// again. A tap pauses and plays a file; a live stream or a camera has no
// pause, so a stray tap never leaves an old picture up as if it were now.
// Plays on a Raspberry Pi (docs/video.md).
let paused = false

const clock = (s) => (s >= 0 ? `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}` : '')

// Over the whole picture and in its middle, which a round screen shows too:
// a paused video is never taken for a playing one.
function Paused({ size, k, time }) {
  const icon = Math.round(size * 0.55)
  return (
    <div className="absolute left-0 top-0 w-full h-full flex items-center justify-center bg-black/30">
      <div className={`flex items-center justify-center w-[${size}px] h-[${size}px] rounded-full bg-black/60 text-white`}>
        <svg className={`w-[${icon}px] h-[${icon}px]`} viewBox="0 0 24 24">
          <path fill="currentColor" d="M6 5h4v14H6zM14 5h4v14h-4z" />
        </svg>
      </div>
      {time ? (
        <div className="absolute left-0 bottom-[12%] w-full flex justify-center">
          <span className={`px-[10px] py-[4px] rounded-[6px] bg-black/60 text-[${Math.round(14 * k)}px] text-white`}>{time}</span>
        </div>
      ) : null}
    </div>
  )
}

export function get(app, context) {
  const width = context?.imageWidth ?? app.frame.width
  const height = context?.imageHeight ?? app.frame.height
  const k = Math.max(0.6, Math.min(1.6, Math.min(width / 800, height / 480) * 1.15))
  const url = String(app.state.url ?? '').trim()
  if (!url) {
    // Read on any panel: 14 px at the least, in a column 70 % of the width
    // and centred (inside the circle on a round one), white on e-paper.
    return (
      <div className="w-full h-full flex flex-col items-center justify-center gap-[8px] bg-black text-white">
        <span className={`text-[${Math.max(18, Math.round(22 * k))}px] font-bold`}>Video from URL</span>
        <span className={`w-[${Math.round(width * 0.7)}px] text-[${Math.max(14, Math.round(15 * k))}px] ${app.frame.paper ? 'text-white' : 'text-white/70'} text-center`}>
          Give the video's address in the scene's settings: an .mp4 or .webm file, an .m3u8 stream or an rtsp:// camera.
        </span>
      </div>
    )
  }
  const fit = app.state.fit === 'cover' ? 'cover' : app.state.fit === 'fill' ? 'fill' : 'contain'
  const play = () => frameos.video('url', {
    src: url,
    loop: app.state.loop !== false,
    paused,
    fit,
    fps: Number(app.state.fps) || 30,
  })
  let video = play()
  if (paused && video.live) {
    // Paused as a file, and the address is a stream's now.
    paused = false
    video = play()
  }
  // Whether it is live is known once it is open: until then a tap does nothing.
  const canPause = paused || (!video.live && (video.state === 'playing' || video.state === 'ended'))
  return (
    <div className="relative w-full h-full bg-black" onClick={canPause ? () => { paused = !paused } : undefined}>
      <img className={`w-full h-full object-${fit}`} src={video} />
      {video.state === 'error' ? (
        <div className="absolute left-0 top-0 w-full h-full flex flex-col items-center justify-center gap-[6px] px-[24px]">
          <span className={`text-[${Math.round(18 * k)}px] font-bold text-white`}>The video does not play</span>
          <span className={`text-[${Math.round(14 * k)}px] text-red-200 text-center`}>{video.error}</span>
        </div>
      ) : paused ? (
        <Paused
          size={Math.round(Math.min(width, height) * 0.36)}
          k={k}
          time={video.duration ? `${clock(video.time)} of ${clock(video.duration)}` : ''}
        />
      ) : video.state === 'loading' ? (
        <span className={`absolute left-[16px] bottom-[12px] text-[${Math.round(13 * k)}px] text-white/60`}>Opening…</span>
      ) : null}
    </div>
  )
}
