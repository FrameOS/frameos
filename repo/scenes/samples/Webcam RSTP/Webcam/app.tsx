// @name Webcam
// A still from a camera: one frame of its stream (rtsp://, or a camera's
// http:// one), taken by FFmpeg on the frame at the scene's interval and
// drawn over the whole canvas. Needs a Raspberry Pi (docs/video.md).

export function get(app: FrameOSApp) {
  const url = String(app.state.url ?? '').trim()
  if (!url) throw new Error("Please provide the camera's address as the Webcam URL in the scene's settings (rtsp://camera/stream)")
  // The frame comes at the canvas's size, filling it; FFmpeg is waited for as
  // long as the settings say, 15 seconds unless they say otherwise.
  const still = frameos.videoFrame(url, { fit: 'cover', timeout: Number(app.state.timeoutSeconds) || 15 })
  if (!still.image) throw new Error(`No picture from the camera: ${still.error ?? 'no frame came'}`)
  return still.image
}
