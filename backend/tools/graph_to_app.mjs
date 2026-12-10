// Graphs written as apps, for the backend (docs/graph-to-app.md "Sent to a
// frame"). The converter is one file, frontend/src/utils/sceneGraphToApp.ts,
// which imports nothing: node reads it as it is (its types stripped), so the
// backend runs the copy the cloud and the editor run and ports nothing.
//
//   node graph_to_app.mjs <path to sceneGraphToApp.ts>
//
// stdin: `{"op": ..., "scenes": [...]}`. stdout: a JSON array as long.
//   op "apps":   each scene as one app, or null where the converter does not
//                write it (a scene with no nodes, a node it refuses, anything
//                it throws on): the caller sends that scene as it is.
//   op "stamps": what each scene says of the graph it was written from
//                (`writtenFrom`: `{from, untouched}`), or null for a scene
//                the converter did not write.
import { pathToFileURL } from 'node:url'

const { graphToApp, writtenFrom } = await import(pathToFileURL(process.argv[2]).href)

let text = ''
process.stdin.setEncoding('utf8')
for await (const chunk of process.stdin) text += chunk

const asked = JSON.parse(text)
const answer = asked.op === 'stamps' ? (scene) => writtenFrom(scene) : (scene) => graphToApp(scene).scene || null
process.stdout.write(
  JSON.stringify(
    asked.scenes.map((scene) => {
      try {
        return answer(scene)
      } catch {
        return null
      }
    })
  )
)
