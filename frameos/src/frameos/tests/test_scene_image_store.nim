## An Android frame's scene snapshots live in RAM (scene_image_store.nim):
## the runner's writer puts one per scene, every reader finds it from the
## snapshot path it already has, and a scene that leaves the frame lets it go.
import std/[os, times, unittest]

import ../scene_image_store

suite "scene snapshots in memory":
  let path = getTempDir() / "frameos-scene-store" / ".frameos" / "scene_images" / "scene-a.png"
  let otherRoot = getTempDir() / "frameos-scene-store-2" / ".frameos" / "scene_images" / "scene-a.png"

  test "a snapshot is found from the path it was stored under, and only that path":
    putSceneImageMemory(path, "png-bytes")
    check sceneImageMemoryPng(path) == "png-bytes"
    # Two assets roots (a moved card, a test's own) never share a picture.
    check sceneImageMemoryPng(otherRoot).len == 0
    check sceneImageMemorySavedAt(path) > 0
    check sceneImageMemoryKey(path).len > 0

  test "a newer snapshot is a new key, and the newer bytes":
    let before = sceneImageMemoryKey(path)
    putSceneImageMemory(path, "png-bytes-2")
    check sceneImageMemoryPng(path) == "png-bytes-2"
    check sceneImageMemoryKey(path) != before

  test "a bare file name drops every assets root's copy":
    # What a scene that left the frame leaves behind (removePersistedState
    # knows the scene, not the root).
    putSceneImageMemory(path, "one")
    putSceneImageMemory(otherRoot, "two")
    dropSceneImageMemory("scene-a.png")
    check sceneImageMemoryPng(path).len == 0
    check sceneImageMemoryPng(otherRoot).len == 0

  test "a scene that leaves the frame takes its snapshot with it":
    putSceneImageMemory(path, "png-bytes")
    dropSceneImageMemory(path)
    check sceneImageMemoryPng(path).len == 0
    check sceneImageMemorySavedAt(path) < 0
    check sceneImageMemoryKey(path).len == 0

echo "scene image store: ok"
