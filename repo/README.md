# FrameOS samples repository

This used to be http://repo.frameos.net/, but is now bundled within the app itself.

- `apps/<image|text|json|logic>/<app>`: the JavaScript app templates a scene copies an app from.
- `scenes/samples` and `scenes/gallery`: the scenes to install, a folder each.
- `fonts`: the catalog of fonts a frame gets by itself (`docs/esp32-fonts.md`).

## A scene's folder

```
scenes/samples/Calendar/
  template.json            the listing: name, description, picture, "scenes": "./scenes.json"
  image.jpg
  scenes.json              the scene: the app it is, its fields, its settings, and which files its apps are
  Calendar/                one folder an app, by the name the editor's file tree shows
    config.json
    app.ts
    icalJson.ts
    app.test.ts
```

`scenes.json` names each file of an app by its path, where the file's text would be in any other scene:

```json
"calendar": {
  "name": "Calendar",
  "sources": {
    "config.json": "./Calendar/config.json",
    "app.ts": "./Calendar/app.ts",
    "icalJson.ts": "./Calendar/icalJson.ts",
    "app.test.ts": "./Calendar/app.test.ts"
  }
}
```

Most samples are one app (`docs/scene-apps.md`), and such a template says `"frameosVersion": "2026.12.3"` or newer: the
first FrameOS that reads one. A scene of several has a folder for each, and the short code of a code
node stays in its node. A new file of an app is a file and a line there. Nothing else is
written differently from the scene a frame runs, and the app's name, fields and version are still both in its entry here
and in its `config.json`: change them together.

## Both ways

```
python3 frameos/tools/repo_scenes.py unpack "repo/scenes/samples/Calendar"     # files out of a scenes.json that holds them
python3 frameos/tools/repo_scenes.py pack "repo/scenes/samples/Calendar" /tmp/Calendar    # a template to zip and upload
python3 frameos/tools/repo_scenes.py check                                     # CI runs this one
```

- **A scene made in an editor, or downloaded from the store**: unzip it into a folder here and `unpack` it.
- **A scene to upload by hand** to a backend or the store: `pack` it and zip that. A folder zipped as it is here is
  refused ("config.json is not valid JSON": it is a path).
- **A branch from before the files** that conflicts in a `scenes.json`: take the branch's file, then `unpack --prune` the folder
  (`--prune` removes the files of apps the scene no longer has).

The same scene unpacked and packed is the same bytes. That is on purpose: the version of a bundled scene is a hash of its
packed `scenes.json`, and a new hash is an update offered to everybody who installed it.

## Who reads it

Nothing outside the repo has ever seen this form: a frame, a backend's and the cloud's API, the store's zips and the
editors take a scene whole. The files go in where the repo is read, and every reader goes through one of these, never
its own `JSON.parse` of a `scenes.json`:

| Reader | For |
| --- | --- |
| `frameos/tools/repo_scenes.py` | a backend's bundled repositories and AI catalog (`app/utils/repo_scenes.py`), the scenes in the Linux runtime's binary (`prepare_assets.py`), the benches, the firmware's host test |
| `frontend/scripts/repoScenes.mjs` | the layout starters, the flasher's samples, the playground, the cloud AI's examples, the cloud's tests, `tools/ux-bench`, the wasm tools |
| `frameos/src/frameos/tests/repo_scenes.nim` | the runtime's tests |
| `RepoFixtures.scenes` | the iOS app's tests |
