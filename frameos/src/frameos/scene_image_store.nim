## Scene snapshots an Android frame keeps in RAM, never on its eMMC: the runner
## re-encodes one PNG per scene at most once a minute, and there the writes
## came to ~22 MB a day for pictures that are only previews. Every other host
## writes the files.
##
## Keyed by the snapshot's path, so every reader — the scene_images routes, the
## hub's `asset_get`, the scene switcher — finds it from the path it already
## has, and two assets roots never share one picture. A runtime older than this
## one may still have snapshot files on the card: readers check memory first and
## fall back to those.

import std/[locks, os, tables, times]

type KeptSceneImage = object
  png: string
  savedAt: float
  revision: uint64

var
  sceneImagesLock: Lock
  sceneImages: Table[string, KeptSceneImage]
  sceneImageRevision: uint64

initLock(sceneImagesLock)

proc sceneImageKey(path: string): string =
  normalizedPath(path)

proc putSceneImageMemory*(path, png: string) =
  let key = sceneImageKey(path)
  withLock sceneImagesLock:
    inc sceneImageRevision
    sceneImages[key] = KeptSceneImage(
      png: png, savedAt: epochTime(), revision: sceneImageRevision)

proc sceneImageMemoryPng*(path: string): string =
  ## The snapshot held in memory, "" when there is none.
  let key = sceneImageKey(path)
  withLock sceneImagesLock:
    if sceneImages.hasKey(key):
      result = sceneImages[key].png

proc sceneImageMemorySavedAt*(path: string): float =
  ## When the memory copy was written, -1 when there is none.
  let key = sceneImageKey(path)
  withLock sceneImagesLock:
    if sceneImages.hasKey(key):
      result = sceneImages[key].savedAt
    else:
      result = -1

proc sceneImageMemoryKey*(path: string): string =
  ## Changes with every write: a cache keyed on the picture. "" when none is
  ## held.
  let key = sceneImageKey(path)
  withLock sceneImagesLock:
    if sceneImages.hasKey(key):
      result = $sceneImages[key].revision & ":" & $sceneImages[key].png.len

proc dropSceneImageMemory*(path: string) =
  ## Forget a scene's snapshot (it left the frame): at `path`, or — given a
  ## bare file name, which is all a scene that left the set leaves behind —
  ## under every assets root it was kept in.
  withLock sceneImagesLock:
    if not path.contains(DirSep):
      var stale: seq[string]
      for key in sceneImages.keys:
        if extractFilename(key) == path:
          stale.add key
      for key in stale:
        sceneImages.del(key)
    else:
      sceneImages.del(sceneImageKey(path))
