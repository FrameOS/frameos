// @name Webcam
// A still from a camera (rtsp://) or any video address (a live .m3u8 stream,
// an .mp4 file): one frame, taken by FFmpeg on the frame each time the scene
// renders. Needs a Raspberry Pi (docs/video.md).
export function get(app, context) {
  const url = String(app.state.url ?? '').trim()
  if (!url) {
    // Read on any panel: 14 px at the least, in a column 70 % of the width
    // and centred (inside the circle on a round one), white on e-paper.
    const width = context?.imageWidth ?? app.frame.width
    const height = context?.imageHeight ?? app.frame.height
    const k = Math.max(0.6, Math.min(1.6, Math.min(width / 800, height / 480) * 1.15))
    return (
      <div className="w-full h-full flex flex-col items-center justify-center gap-[8px] bg-black text-white">
        <span className={`text-[${Math.max(18, Math.round(22 * k))}px] font-bold`}>Webcam</span>
        <span className={`w-[${Math.round(width * 0.7)}px] text-[${Math.max(14, Math.round(15 * k))}px] ${app.frame.paper ? 'text-white' : 'text-white/70'} text-center`}>
          Give the camera's address in the scene's settings: an rtsp:// camera, an .m3u8 stream or a video file.
        </span>
      </div>
    )
  }
  // The frame comes at the canvas's size. What went wrong is thrown, so the
  // frame's own error settings decide what shows and when it tries again.
  const still = frameos.videoFrame(url, {
    fit: app.state.fit === 'contain' ? 'contain' : 'cover',
    timeout: Number(app.state.timeoutSeconds) || 15,
  })
  if (!still.image) throw new Error(`No picture from the camera: ${still.error ?? 'no frame came'}`)
  return still.image
}
