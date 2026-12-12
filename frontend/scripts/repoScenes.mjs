// The repo's scenes (repo/scenes, repo/README.md) as everything but the repo
// holds them: there a template's scenes.json names each file of an app by its
// path beside it ("app.ts": "./iCal to Events JSON/app.ts"), and a scene
// anywhere else has the file's text in its place. Whatever reads a template's
// scenes.json in JavaScript reads it here: the bundles built from the samples
// (the layout starters, the flasher, the playground, the AI's examples), the
// cloud's tests and the tools. The Python reader, which also goes the other
// way, is frameos/tools/repo_scenes.py.
import fs from 'node:fs'
import path from 'node:path'

const isFileReference = (value) => typeof value === 'string' && value.startsWith('./') && !value.includes('\n')

/** The scenes of a template's scenes.json, each app's files read into its `sources`. */
export function readRepoScenes(scenesPath) {
  const folder = path.dirname(scenesPath)
  const scenes = JSON.parse(fs.readFileSync(scenesPath, 'utf8'))
  for (const scene of Array.isArray(scenes) ? scenes : []) {
    for (const app of Object.values(scene?.apps ?? {})) {
      for (const [name, value] of Object.entries(app?.sources ?? {})) {
        if (isFileReference(value)) {
          app.sources[name] = fs.readFileSync(path.join(folder, value), 'utf8')
        }
      }
    }
  }
  return scenes
}
