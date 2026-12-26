## The firmware's readers of JSON text with the embedded build's std/json in
## place of Nim's (patched/json.nim, wired here by the .nims beside this
## file): their own tests, run again over the patched `parseJson`.
## test_patched_json.nim holds that proc to the stock one text by text; this
## is the modules that call it, compiled as the firmware compiles them: the
## depth bound, the scene reader and its pieces, an app's config.json
## (docs/app-config-fixtures.json), the event fixtures, the tz slices.

import std/json

when not declared(fosJsonPatched):
  {.error: "test_patched_json_readers.nims did not patch std/json".}

import ../../frameos/utils/tests/test_json_depth
import ../../frameos/utils/tests/test_json_text
import ../../frameos/tests/test_scene_reader
import ../../frameos/tests/test_event_fixtures
import ../../frameos/js_runtime/tests/test_app_config_fixtures
import ../../lib/tests/test_tz_slice
