// Graphs written as apps, for the backend (docs/graph-to-app.md "Sent to a
// frame"). The converter is one file, frontend/src/utils/sceneGraphToApp.ts,
// which imports nothing: node reads it as it is (its types stripped), so the
// backend runs the copy the cloud and the editor run and ports nothing.
//
//   node graph_to_app.mjs <path to sceneGraphToApp.ts>
//
// stdin: a JSON array of scenes. stdout: a JSON array as long, each entry the
// scene as one app, or null where the converter does not write it (a scene
// with no nodes, a node it refuses, anything it throws on): the caller sends
// that scene as it is.
import { pathToFileURL } from 'node:url'

const { graphToApp } = await import(pathToFileURL(process.argv[2]).href)

let text = ''
process.stdin.setEncoding('utf8')
for await (const chunk of process.stdin) text += chunk

const written = JSON.parse(text).map((scene) => {
  try {
    return graphToApp(scene).scene || null
  } catch {
    return null
  }
})
process.stdout.write(JSON.stringify(written))
