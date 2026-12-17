## The code editor's host in the browser preview (docs/code-editor.md,
## frameos/scene_code_hooks.nim): it reads, and saves or asks nothing. A scene's
## source is what the page loaded (`frameos_wasm_load_scenes`); the facts say
## `previewOnly`, and the app says saving and asking happen on a frame.
##
## Only the browser's preview worker turns it on (wasm/wasm_main.nim, with the
## scene store's preview): a plane rendering a board or a virtual frame runs a
## fresh runtime per render, which has nobody to read code to.

import frameos/scene_code_hooks

var
  sceneText: proc (sceneId: string): string {.nimcall.}
    ## One scene as the page sent it, "" for none (frameos/preview_scenes.nim).
    ## The host keeps no copy of its own: the page's scenes are a frame's
    ## whole set, and a second copy of them was counted against a simulated
    ## board's memory.

proc previewCode(asker, op, arg: string): string {.nimcall, gcsafe, raises: [].} =
  {.cast(gcsafe).}:
    case op
    of "read":
      result = """{"busy":"","error":"","done":"","draft":null,"ask":false,"save":false,"previewOnly":true}"""
    of "source":
      try:
        if not sceneText.isNil:
          result = sceneText(arg)
      except Exception:
        discard
    of "draft": discard
    else: result = "true"

proc enableCodePreview*(reader: proc (sceneId: string): string {.nimcall.}) =
  ## `reader`: the scene of that id as the page loaded it.
  sceneText = reader
  sceneCode = previewCode
