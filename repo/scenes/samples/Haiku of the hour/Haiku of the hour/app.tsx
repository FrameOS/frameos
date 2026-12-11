// @name Haiku of the hour
// A text OpenAI writes about the current hour (a haiku, or whatever the scene
// asks for) in big letters over a picture it paints to match. Both are made
// once an hour: the text is kept in the scene's state and the picture in the
// frame's assets, so a render in between asks OpenAI nothing, and the frame
// wakes when the hour turns.
import { get as textOf } from './openaiText'
import { get as imageOf } from './openaiImage'

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const two = (n: number) => String(n).padStart(2, '0')

export function get(app: FrameOSApp, context: FrameOSContext) {
  const W = context.imageWidth ?? app.frame.width
  const H = context.imageHeight ?? app.frame.height
  const s = app.state
  const now = new Date()
  const hour = now.getHours()
  const stamp = `${WEEKDAYS[now.getDay()]}, ${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())} ${two(hour)}`
  const made = s.haiku && s.haiku.hour === stamp ? s.haiku : null
  const location = String(s.location ?? '')
  const textType = String(s.textType ?? '')

  // The text: this hour's from the scene's state, else a new one.
  let reply = made ? String(s.reply ?? '') : ''
  if (!reply) {
    const word =
      s.clockType === '12h'
        ? `Use the ${hour < 12 ? 'AM' : 'PM'} format of the hour as a word in the text: ${two(hour % 12 || 12)}`
        : `Use the 24h format of the hour as a word in the text: ${two(hour)}`
    reply = textOf({
      config: {
        system: `Generate the following plain text (no quotes) based on the current hour of the current day (given in 24h format): ${stamp}:00. Include at least the hour as a word in the reply. ${word}\n. Use calendar seasonality for: ${location}`,
        user: `Generate: ${textType}`,
        model: app.config.textModel,
      },
    })
    frameos.setState('reply', reply)
  }

  // The picture: this hour's from the assets, placed to fill the canvas, else
  // a new one, which the catalog's OpenAI image app saves there. One is kept:
  // the hour before's goes. (An ESP32 decodes the picture as it comes and has
  // no file to keep: there a render inside the hour paints again.)
  let image = made && made.picture ? frameos.loadAssetImage(made.picture, { fit: 'cover' }) : null
  if (!image) {
    image = imageOf(
      {
        config: {
          ...app.config,
          prompt: `Generate an abstract full screen background image best suited for the current hour of the current day (24h format): ${stamp}\nWe're located in: ${location}\nAlso take inspiration from this ${textType}:\n\n${reply}`,
          metadataStateKey: 'haikuPicture',
          saveAssets: 'always',
          fit: 'cover',
        },
        frame: app.frame,
      },
      { imageWidth: W, imageHeight: H }
    )
    // Where it was saved, as the asset calls name it: under the assets folder.
    const folder = `${app.frame.assetsPath || '/srv/assets'}/`
    // Read again: s is the state as it was before the image app wrote it.
    const saved = String((app.state.haikuPicture || {}).savedAs || '')
    const picture = saved.startsWith(folder) ? saved.slice(folder.length) : ''
    const before = s.haiku && s.haiku.picture
    if (before && before !== picture) frameos.deleteAsset(before)
    frameos.setState('haiku', { hour: stamp, picture })
  }
  // The next render is the next hour's.
  frameos.setNextSleep((60 - now.getMinutes()) * 60 - now.getSeconds() + 1)

  // White letters with a black line around them, in the middle, as big as
  // fits: from 90 px (on a panel 480 px high) down until every line is in.
  const pad = Math.max(6, Math.round(Math.min(W, H) / 40))
  const font = 'font-[ComicRelief.ttf]'
  const rows = reply.split('\n')
  let size = Math.round(90 * Math.min(1, Math.min(W / 640, H / 480)))
  for (let tries = 0; tries < 20 && size > 12; tries++) {
    const tall = frameos.measureText(rows, { className: `${font} text-[${size}px] leading-[1.2]`, width: W - 2 * pad })
    if (tall.reduce((sum, row) => sum + row, 0) <= H - 2 * pad) break
    size = Math.floor(size * 0.9)
  }
  frameos.draw(
    image,
    <div className={`w-full h-full flex flex-col justify-center p-[${pad}px]`}>
      <div className={`${font} text-center text-white text-[${size}px] leading-[1.2] stroke-2 stroke-black`}>
        {rows.map((row) => (
          <div>{row || '\xa0'}</div>
        ))}
      </div>
    </div>
  )
  return image
}
