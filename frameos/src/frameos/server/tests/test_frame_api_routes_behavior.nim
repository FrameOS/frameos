import std/[json, os, strutils, unittest]
import pixie
import zippy

import ../../channels
import ../../config
import ../../layout_choice
import ../../scenes
import ../rate_limit
import ../settings_apply
import ../state
import ../routes/repository_api_routes
import ./helpers/http_harness

var server = startRouterServer(19333)

proc adminCookieFrom(response: TestResponse): string =
  let cookie = response.header("set-cookie")
  if cookie.len == 0:
    return ""
  cookie.split(";", 1)[0]

suite "frame api route behavior":
  test "core frame api endpoints return expected shape":
    var config = defaultFrameConfig()
    config.frameAdminAuth = %*{
      "enabled": true,
      "user": "admin",
      "pass": "secret",
    }
    configureServerState(config)

    let unauthorized = httpRequest(server.port, "GET", "/api/apps?k=test-key")
    check unauthorized.status == 401

    let login = httpRequest(
      server.port,
      "POST",
      "/api/admin/login",
      headers = [("Content-Type", "application/json")],
      body = $(%*{"username": "admin", "password": "secret"}),
    )
    let adminCookie = adminCookieFrom(login)

    let apps = httpRequest(server.port, "GET", "/api/apps?k=test-key", headers = [("Cookie", adminCookie)])
    check apps.status == 200
    discard parseJson(apps.body)

    let fonts = httpRequest(server.port, "GET", "/api/fonts?k=test-key", headers = [("Cookie", adminCookie)])
    check fonts.status == 200
    check parseJson(fonts.body)["fonts"].kind == JArray

    let frames = httpRequest(server.port, "GET", "/api/frames?k=test-key", headers = [("Cookie", adminCookie)])
    check frames.status == 200
    let framesPayload = parseJson(frames.body)
    check framesPayload["frames"].kind == JArray
    check framesPayload["frames"].len == 1

    let frame = httpRequest(server.port, "GET", "/api/frames/1?k=test-key", headers = [("Cookie", adminCookie)])
    check frame.status == 200
    let framePayload = parseJson(frame.body)
    check framePayload["frame"]["id"].getInt() == 1

    let ping = httpRequest(server.port, "GET", "/api/frames/1/ping?k=test-key", headers = [("Cookie", adminCookie)])
    check ping.status == 200
    check parseJson(ping.body)["ok"].getBool()

    let state = httpRequest(server.port, "GET", "/api/frames/1/state?k=test-key", headers = [("Cookie", adminCookie)])
    check state.status == 200
    let states = httpRequest(server.port, "GET", "/api/frames/1/states?k=test-key", headers = [("Cookie", adminCookie)])
    check states.status == 200

  test "repository endpoints expose bundled templates and the cloud scene store":
    var config = defaultFrameConfig()
    config.frameAdminAuth = %*{
      "enabled": true,
      "user": "admin",
      "pass": "secret",
    }
    configureServerState(config)

    let unauthorized = httpRequest(server.port, "GET", "/api/repositories/system")
    check unauthorized.status == 401

    let login = httpRequest(
      server.port,
      "POST",
      "/api/admin/login",
      headers = [("Content-Type", "application/json")],
      body = $(%*{"username": "admin", "password": "secret"}),
    )
    let adminCookie = adminCookieFrom(login)

    let repositories = httpRequest(server.port, "GET", "/api/repositories/system", headers = [("Cookie", adminCookie)])
    check repositories.status == 200
    let repositoriesPayload = parseJson(repositories.body)
    check repositoriesPayload.kind == JArray
    check repositoriesPayload.len >= 2

    var samples = newJNull()
    for repository in repositoriesPayload:
      if repository["id"].getStr() == "system-samples":
        samples = repository
    check samples.kind == JObject

    if samples.kind == JObject:
      check samples["name"].getStr() == "FrameOS Samples"
      check samples["templates"].kind == JArray

      var xkcd = newJNull()
      for templateNode in samples["templates"]:
        if templateNode["name"].getStr() == "XKCD":
          xkcd = templateNode
      check xkcd.kind == JObject

      if xkcd.kind == JObject:
        check not xkcd.hasKey("scenes")
        check xkcd["scenesUrl"].getStr() == "/api/repositories/system/samples/templates/XKCD/scenes.json"
        check xkcd["image"].getStr() == "/api/repositories/system/samples/templates/XKCD/image"

    let scenes = httpRequest(
      server.port,
      "GET",
      "/api/repositories/system/samples/templates/XKCD/scenes.json",
      headers = [("Cookie", adminCookie)],
    )
    check scenes.status == 200
    check scenes.header("content-type") == "application/json"
    let scenesPayload = parseJson(scenes.body)
    check scenesPayload.kind == JArray
    check scenesPayload.len > 0

    let scenesUnauthorized = httpRequest(
      server.port,
      "GET",
      "/api/repositories/system/samples/templates/XKCD/scenes.json",
    )
    check scenesUnauthorized.status == 401

    let image = httpRequest(
      server.port,
      "GET",
      "/api/repositories/system/samples/templates/XKCD/image",
      headers = [("Cookie", adminCookie)],
    )
    check image.status == 200
    check image.header("content-type") == "image/jpeg"
    check image.body.len > 0

    # /api/repositories is the cloud scene store, fetched from the provider
    # this frame is linked to (or the default one). Unreachable → nothing,
    # the SPA falls back to the bundled repositories above.
    resetCloudStoreCacheForTest()
    setCloudStoreFetchHookForTest(proc(url: string, maxBytes: int): tuple[body: string, status: int] {.gcsafe, nimcall.} =
      (body: "connection refused", status: 0))
    let customRepositories = httpRequest(server.port, "GET", "/api/repositories", headers = [("Cookie", adminCookie)])
    check customRepositories.status == 200
    check parseJson(customRepositories.body).len == 0

    # Reachable: one repository entry in the backend's /api/repositories
    # shape, "./" assets resolved against the index, scenes routed through
    # this frame so the browser never talks to the provider directly.
    resetCloudStoreCacheForTest()
    setCloudStoreFetchHookForTest(proc(url: string, maxBytes: int): tuple[body: string, status: int] {.gcsafe, nimcall.} =
      if url.endsWith("/repository.json"):
        return (body: $(%*{
          "name": "FrameOS Cloud store",
          "description": "Public scenes",
          "templates": [
            {"name": "Weather", "sceneId": "8a5f1f2e-1111-4222-8333-444455556666",
             "image": "./scenes/8a5f1f2e-1111-4222-8333-444455556666/image?v=3",
             "zip": "https://cloud.example/api/store/scenes/8a5f1f2e-1111-4222-8333-444455556666/download",
             "scenes": [{"id": "inline-should-not-ride-along"}]},
            {"name": "No id", "zip": "./scenes/x/download"},
          ],
        }), status: 200)
      if url.endsWith("/api/store/scenes/8a5f1f2e-1111-4222-8333-444455556666/scenes.json"):
        return (body: $(%*[{"id": "weather", "name": "Weather", "nodes": [], "edges": []}]), status: 200)
      (body: "not found", status: 404))
    let storeRepositories = httpRequest(server.port, "GET", "/api/repositories", headers = [("Cookie", adminCookie)])
    check storeRepositories.status == 200
    let storePayload = parseJson(storeRepositories.body)
    check storePayload.len == 1
    let store = storePayload[0]
    check store["id"].getStr() == "system-cloud-store"
    check store["name"].getStr() == "FrameOS Cloud store"
    check store["url"].getStr() == cloudStoreRepositoryUrl()
    check store["url"].getStr().startsWith("https://cloud.frameos.net/api/store/")
    check store["url"].getStr().endsWith("/repository.json")
    check store["templates"].len == 2
    let weather = store["templates"][0]
    check weather["image"].getStr() ==
      store["url"].getStr().replace("/repository.json", "") & "/scenes/8a5f1f2e-1111-4222-8333-444455556666/image?v=3"
    check weather["zip"].getStr().startsWith("https://cloud.example/")
    check not weather.hasKey("scenes")
    check weather["scenesUrl"].getStr() ==
      "/api/repositories/cloud-store/scenes/8a5f1f2e-1111-4222-8333-444455556666/scenes.json"
    check not store["templates"][1].hasKey("scenesUrl")

    let storeScenes = httpRequest(server.port, "GET", weather["scenesUrl"].getStr(), headers = [("Cookie", adminCookie)])
    check storeScenes.status == 200
    check parseJson(storeScenes.body)[0]["id"].getStr() == "weather"
    check httpRequest(server.port, "GET", weather["scenesUrl"].getStr()).status == 401
    check httpRequest(server.port, "GET", "/api/repositories/cloud-store/scenes/not-a-uuid/scenes.json",
      headers = [("Cookie", adminCookie)]).status == 404
    check httpRequest(server.port, "GET",
      "/api/repositories/cloud-store/scenes/00000000-0000-4000-8000-000000000000/scenes.json",
      headers = [("Cookie", adminCookie)]).status == 502
    setCloudStoreFetchHookForTest(nil)
    resetCloudStoreCacheForTest()

  test "frame update endpoint persists config and interpreted scenes":
    drainEventChannel()
    let tempRoot = getTempDir() / "frameos-frame-api-save"
    createDir(tempRoot)
    let configPath = tempRoot / "frame.json"
    let scenesPath = tempRoot / "scenes.json.gz"
    writeFile(configPath, "{}")
    writeFile(scenesPath, compress("[]", dataFormat = dfGzip))

    let hadConfigEnv = existsEnv("FRAMEOS_CONFIG")
    let oldConfigEnv = if hadConfigEnv: getEnv("FRAMEOS_CONFIG") else: ""
    let hadScenesEnv = existsEnv("FRAMEOS_SCENES_JSON")
    let oldScenesEnv = if hadScenesEnv: getEnv("FRAMEOS_SCENES_JSON") else: ""
    try:
      putEnv("FRAMEOS_CONFIG", configPath)
      putEnv("FRAMEOS_SCENES_JSON", scenesPath)

      var config = defaultFrameConfig()
      config.frameAdminAuth = %*{
        "enabled": true,
        "user": "admin",
        "pass": "secret",
      }
      configureServerState(config)

      let login = httpRequest(
        server.port,
        "POST",
        "/api/admin/login",
        headers = [("Content-Type", "application/json")],
        body = $(%*{"username": "admin", "password": "secret"}),
      )
      let adminCookie = adminCookieFrom(login)

      let updatePayload = %*{
        "name": "Standalone editor",
        # From a control plane before frames lost their interval: ignored.
        "interval": 42,
        "frame_admin_auth": {
          "enabled": true,
          "user": "admin",
          "pass": "new-secret",
        },
        "https_proxy": {
          "enable": true,
          "port": 9443,
          "expose_only_port": true,
          "certs": {"server": "cert", "server_key": "key"},
        },
        "error_behavior": {
          "mode": "silent_retry",
          "retry_seconds": 30,
          "silent_retry_seconds": 15,
          "silent_retry_forever": true,
          "silent_window_minutes": 7,
          "show_error_retry_seconds": 20,
        },
        "buildroot": {"readonly": true},
        "scenes": [
          {
            "id": "scene/local",
            "name": "Local scene",
            "nodes": [],
            "edges": [],
            "fields": [],
            "settings": {"execution": "interpreted", "backgroundColor": "#000000", "refreshInterval": 42},
          }
        ],
      }
      let update = httpRequest(
        server.port,
        "POST",
        "/api/frames/1",
        headers = [("Cookie", adminCookie), ("Content-Type", "application/json")],
        body = $updatePayload,
      )
      check update.status == 200

      let savedConfig = parseFile(configPath)
      check savedConfig["name"].getStr() == "Standalone editor"
      check not savedConfig.hasKey("interval")
      check savedConfig["frameAdminAuth"]["pass"].getStr() == "new-secret"
      check savedConfig["httpsProxy"]["port"].getInt() == 9443
      check savedConfig["httpsProxy"]["serverCert"].getStr() == "cert"
      check savedConfig["errorBehavior"]["silentRetryForever"].getBool()
      check savedConfig["frameApi"]["name"].getStr() == "Standalone editor"
      let savedRevision = savedConfig["frameApi"]["frame_sync_current_revision"].getStr()
      check savedRevision.len > 0
      check savedConfig["frameApi"]["frame_sync_deployed_revision"].getStr() == "legacy-deploy"
      check globalFrameConfig.name == "Test Frame"
      check globalFrameConfig.frameAdminAuth["pass"].getStr() == "secret"

      let savedScenes = parseJson(uncompress(readFile(scenesPath)))
      check savedScenes.kind == JArray
      check savedScenes.len == 1
      check savedScenes[0]["id"].getStr() == "scene/local"

      let (reloadReceived, reloadPayload) = eventChannel.tryRecv()
      check reloadReceived
      check reloadPayload[1] == "reload"

      let refreshedCookie = adminCookieFrom(update)
      check refreshedCookie.contains("frame_admin_session=")
      let frame = httpRequest(server.port, "GET", "/api/frames/1", headers = [("Cookie", refreshedCookie)])
      check frame.status == 200
      let framePayload = parseJson(frame.body)["frame"]
      check framePayload["name"].getStr() == "Standalone editor"
      check framePayload["frame_admin_auth"]["pass"].getStr() == "new-secret"
      check framePayload["https_proxy"]["port"].getInt() == 9443
      check framePayload["https_proxy"]["certs"]["server"].getStr() == "cert"
      check framePayload["https_proxy"]["certs"]["server_key"].getStr() == "key"
      check framePayload["error_behavior"]["mode"].getStr() == "silent_retry"
      check framePayload["error_behavior"]["silent_retry_forever"].getBool()
      check framePayload["buildroot"]["readonly"].getBool()
      check framePayload["frame_sync"]["current_revision"].getStr() == savedRevision
      check framePayload["frame_sync"]["deployed_revision"].getStr() == "legacy-deploy"

      let skipReload = httpRequest(
        server.port,
        "POST",
        "/api/frames/1?k=test-key",
        headers = [("Cookie", refreshedCookie), ("Content-Type", "application/json")],
        body = $(%*{
          "name": "Standalone editor saved quietly",
          "skip_runtime_reload": true,
        }),
      )
      check skipReload.status == 200
      let (quietReloadReceived, _) = eventChannel.tryRecv()
      check not quietReloadReceived
      let quietConfig = parseJson(readFile(configPath))
      check quietConfig["name"].getStr() == "Standalone editor saved quietly"
      check not quietConfig["frameApi"].hasKey("skip_runtime_reload")
      let quietRevision = quietConfig["frameApi"]["frame_sync_current_revision"].getStr()
      check quietRevision.len > 0
      check quietRevision != savedRevision
      check quietConfig["frameApi"]["frame_sync_deployed_revision"].getStr() == "legacy-deploy"
      check framePayload["scenes"].len == 1

      drainEventChannel()
      let reload = httpRequest(server.port, "POST", "/api/frames/1/reload", headers = [("Cookie", refreshedCookie)])
      check reload.status == 200
      check parseJson(reload.body)["action"].getStr() == "reload"
      let reloadConfig = parseJson(readFile(configPath))
      let reloadRevision = reloadConfig["frameApi"]["frame_sync_current_revision"].getStr()
      check reloadRevision.len > 0
      check reloadRevision != quietRevision
      check reloadConfig["frameApi"]["frame_sync_deployed_revision"].getStr() == "legacy-deploy"
      let (runtimeReloadReceived, runtimeReloadPayload) = eventChannel.tryRecv()
      check runtimeReloadReceived
      check runtimeReloadPayload[1] == "reload"

      drainEventChannel()
      setRestartAfterReplyMsForTest(500)
      let restart = httpRequest(server.port, "POST", "/api/frames/1/restart", headers = [("Cookie", refreshedCookie)])
      check restart.status == 200
      check parseJson(restart.body)["action"].getStr() == "restart"
      # The restart (`quit`) waits for its reply (settings_apply.restartAfterReply).
      let (restartEarly, _) = eventChannel.tryRecv()
      check not restartEarly
      var restartReceived = false
      var restartPayload: typeof(eventChannel.tryRecv()[1])
      for attempt in 0 ..< 100:
        (restartReceived, restartPayload) = eventChannel.tryRecv()
        if restartReceived:
          break
        sleep(20)
      check restartReceived
      check restartPayload[1] == "restart"
      setRestartAfterReplyMsForTest(RestartAfterReplyMs)

      # The frame's own admin page offers "Reboot device" beside Restart, and
      # it calls the same path the backend calls on a shell-less frame.
      drainEventChannel()
      let reboot = httpRequest(server.port, "POST", "/api/frames/1/reboot", headers = [("Cookie", refreshedCookie)])
      check reboot.status == 200
      check parseJson(reboot.body)["action"].getStr() == "reboot"
      let (rebootReceived, rebootPayload) = eventChannel.tryRecv()
      check rebootReceived
      check rebootPayload[1] == "reboot"
    finally:
      if hadConfigEnv:
        putEnv("FRAMEOS_CONFIG", oldConfigEnv)
      else:
        delEnv("FRAMEOS_CONFIG")
      if hadScenesEnv:
        putEnv("FRAMEOS_SCENES_JSON", oldScenesEnv)
      else:
        delEnv("FRAMEOS_SCENES_JSON")

  test "frame update refuses an assets path outside the asset roots":
    # Scenes and the asset routes write into the assets folder: pointed at the
    # runtime's own, an upload could rewrite state/local_access.json.
    drainEventChannel()
    let tempRoot = getTempDir() / "frameos-frame-api-assets-path"
    createDir(tempRoot)
    let configPath = tempRoot / "frame.json"
    writeFile(configPath, "{}")
    let hadConfigEnv = existsEnv("FRAMEOS_CONFIG")
    let oldConfigEnv = if hadConfigEnv: getEnv("FRAMEOS_CONFIG") else: ""
    try:
      putEnv("FRAMEOS_CONFIG", configPath)
      var config = defaultFrameConfig()
      config.frameAdminAuth = %*{"enabled": true, "user": "admin", "pass": "secret"}
      configureServerState(config)
      let login = httpRequest(server.port, "POST", "/api/admin/login",
        headers = [("Content-Type", "application/json")],
        body = $(%*{"username": "admin", "password": "secret"}))
      let adminCookie = adminCookieFrom(login)
      for path in ["/srv/frameos/state", "state", "/srv/assets/../frameos"]:
        let response = httpRequest(server.port, "POST", "/api/frames/1",
          headers = [("Content-Type", "application/json"), ("Cookie", adminCookie)],
          body = $(%*{"assets_path": path}))
        checkpoint(path)
        check response.status == 400
        check parseJson(response.body)["detail"].getStr() == AssetsPathRule
      # Nothing was written.
      check readFile(configPath) == "{}"
      # A folder frame.json already names is left alone: the admin page
      # re-sends it with every save.
      writeFile(configPath, $(%*{"assetsPath": "/home/pi/assets"}))
      let unchanged = httpRequest(server.port, "POST", "/api/frames/1",
        headers = [("Content-Type", "application/json"), ("Cookie", adminCookie)],
        body = $(%*{"assets_path": "/home/pi/assets/", "skip_runtime_reload": true}))
      check unchanged.status == 200
      let other = httpRequest(server.port, "POST", "/api/frames/1",
        headers = [("Content-Type", "application/json"), ("Cookie", adminCookie)],
        body = $(%*{"assets_path": "/home/pi/elsewhere"}))
      check other.status == 400
    finally:
      if hadConfigEnv: putEnv("FRAMEOS_CONFIG", oldConfigEnv) else: delEnv("FRAMEOS_CONFIG")
      removeDir(tempRoot)

  test "a save chooses the layout every scene wears, for the runner to take at its reload":
    drainEventChannel()
    let tempRoot = getTempDir() / "frameos-frame-api-layout"
    createDir(tempRoot)
    # The choice is kept in ./state, which a checkout has not.
    let hadStateDir = dirExists("state")
    createDir("state")
    let configPath = tempRoot / "frame.json"
    writeFile(configPath, "{}")
    let hadConfigEnv = existsEnv("FRAMEOS_CONFIG")
    let oldConfigEnv = if hadConfigEnv: getEnv("FRAMEOS_CONFIG") else: ""
    try:
      putEnv("FRAMEOS_CONFIG", configPath)
      var config = defaultFrameConfig()
      config.frameAdminAuth = %*{"enabled": true, "user": "admin", "pass": "secret"}
      configureServerState(config)
      let login = httpRequest(server.port, "POST", "/api/admin/login",
        headers = [("Content-Type", "application/json")],
        body = $(%*{"username": "admin", "password": "secret"}))
      let headers = [("Content-Type", "application/json"), ("Cookie", adminCookieFrom(login))]
      let save = httpRequest(server.port, "POST", "/api/frames/1", headers = headers,
        body = $(%*{"layout_choice": "layout-98"}))
      check save.status == 200
      check parseJson(save.body)["apply"]["runtime"].getStr() == "reload"
      let (received, event) = eventChannel.tryRecv()
      check received and event[1] == "reload"
      # Said back at once, and written into no setting.
      let frame = httpRequest(server.port, "GET", "/api/frames/1", headers = headers)
      check parseJson(frame.body)["frame"]["layout_choice"].getStr() == "layout-98"
      check "layout_choice" notin readFile(configPath)
      chooseLayout("")
      takeAskedLayout()
      check chosenLayout() == "layout-98"
      # Once: a later reload keeps what was chosen on the frame since.
      chooseLayout("none")
      takeAskedLayout()
      check chosenLayout() == "none"
      check layoutChoiceTold() == "none"
    finally:
      if hadConfigEnv: putEnv("FRAMEOS_CONFIG", oldConfigEnv) else: delEnv("FRAMEOS_CONFIG")
      removeDir(tempRoot)
      chooseLayout("")
      removeFile("state/scene-frame-layout.json")
      if not hadStateDir: removeDir("state")

  test "settings endpoint exposes and updates editable service settings only":
    let tempRoot = getTempDir() / "frameos-frame-api-settings"
    if dirExists(tempRoot):
      removeDir(tempRoot)
    createDir(tempRoot)
    let configPath = tempRoot / "frame.json"
    writeFile(
      configPath,
      $(%*{
        "settings": {
          "frameOS": {"apiKey": "gallery-key"},
          "openAI": {"apiKey": "old-openai", "backendApiKey": "hidden-openai"},
          "homeAssistant": {"url": "http://homeassistant.local", "accessToken": "ha-token"},
          "github": {"api_key": "github-token"},
          "unsplash": {"accessKey": "unsplash-token"},
          "posthog": {"backendApiKey": "hidden-posthog"},
          "buildHost": {"sshKey": "hidden-build-host"},
        }
      }),
    )

    let hadConfigEnv = existsEnv("FRAMEOS_CONFIG")
    let oldConfigEnv = if hadConfigEnv: getEnv("FRAMEOS_CONFIG") else: ""
    try:
      putEnv("FRAMEOS_CONFIG", configPath)

      var config = defaultFrameConfig()
      config.frameAdminAuth = %*{
        "enabled": true,
        "user": "admin",
        "pass": "secret",
      }
      configureServerState(config)

      let unauthorized = httpRequest(server.port, "GET", "/api/settings")
      check unauthorized.status == 401

      let login = httpRequest(
        server.port,
        "POST",
        "/api/admin/login",
        headers = [("Content-Type", "application/json")],
        body = $(%*{"username": "admin", "password": "secret"}),
      )
      let adminCookie = adminCookieFrom(login)

      let settings = httpRequest(server.port, "GET", "/api/settings", headers = [("Cookie", adminCookie)])
      check settings.status == 200
      let settingsPayload = parseJson(settings.body)
      check settingsPayload["frameOS"]["apiKey"].getStr() == "gallery-key"
      check settingsPayload["openAI"]["apiKey"].getStr() == "old-openai"
      check not settingsPayload["openAI"].hasKey("backendApiKey")
      check settingsPayload["homeAssistant"]["accessToken"].getStr() == "ha-token"
      check settingsPayload["github"]["api_key"].getStr() == "github-token"
      check settingsPayload["unsplash"]["accessKey"].getStr() == "unsplash-token"
      check not settingsPayload.hasKey("posthog")
      check not settingsPayload.hasKey("buildHost")

      let update = httpRequest(
        server.port,
        "POST",
        "/api/settings",
        headers = [("Cookie", adminCookie), ("Content-Type", "application/json")],
        body = $(%*{
          "frameOS": {"apiKey": "new-gallery-key"},
          "openAI": {"apiKey": "new-openai", "backendApiKey": "ignored-openai"},
          "homeAssistant": {"url": "http://ha-new.local"},
          "posthog": {"backendApiKey": "ignored-posthog"},
          "buildHost": {"sshKey": "ignored-build-host"},
        }),
      )
      check update.status == 200
      let updatePayload = parseJson(update.body)
      check updatePayload["frameOS"]["apiKey"].getStr() == "new-gallery-key"
      check updatePayload["openAI"]["apiKey"].getStr() == "new-openai"
      check not updatePayload["openAI"].hasKey("backendApiKey")
      check updatePayload["homeAssistant"]["url"].getStr() == "http://ha-new.local"
      check updatePayload["homeAssistant"]["accessToken"].getStr() == "ha-token"
      check not updatePayload.hasKey("posthog")
      check not updatePayload.hasKey("buildHost")

      let savedConfig = parseFile(configPath)
      check savedConfig["settings"]["frameOS"]["apiKey"].getStr() == "new-gallery-key"
      check savedConfig["settings"]["openAI"]["apiKey"].getStr() == "new-openai"
      check savedConfig["settings"]["openAI"]["backendApiKey"].getStr() == "hidden-openai"
      check savedConfig["settings"]["homeAssistant"]["url"].getStr() == "http://ha-new.local"
      check savedConfig["settings"]["homeAssistant"]["accessToken"].getStr() == "ha-token"
      check savedConfig["settings"]["posthog"]["backendApiKey"].getStr() == "hidden-posthog"
      check savedConfig["settings"]["buildHost"]["sshKey"].getStr() == "hidden-build-host"
      check globalFrameConfig.settings["openAI"]["apiKey"].getStr() == "new-openai"

      # docs/service-keys.md: any service, a null group deleted, serviceKeys
      # replaced by an object and taken away by null (the backend's push).
      let keys = %*{"v": 1, "keys": {}, "scenes": {"art": {"acmeWeather": "acmeWeather"}}, "services": {}}
      let pushed = httpRequest(server.port, "POST", "/api/settings",
        headers = [("Cookie", adminCookie), ("Content-Type", "application/json")],
        body = $(%*{"github": nil, "acmeWeather": {"apiKey": "acme"}, "serviceKeys": keys}))
      check pushed.status == 200
      var saved = parseFile(configPath)
      check not saved["settings"].hasKey("github")
      check saved["settings"]["acmeWeather"]["apiKey"].getStr() == "acme"
      check saved["serviceKeys"] == keys
      check globalFrameConfig.serviceKeys == keys
      let cleared = httpRequest(server.port, "POST", "/api/settings",
        headers = [("Cookie", adminCookie), ("Content-Type", "application/json")],
        body = $(%*{"serviceKeys": nil}))
      check cleared.status == 200
      saved = parseFile(configPath)
      check not saved.hasKey("serviceKeys")
      check globalFrameConfig.serviceKeys.isNil
      check saved["settings"]["acmeWeather"]["apiKey"].getStr() == "acme"
    finally:
      if hadConfigEnv:
        putEnv("FRAMEOS_CONFIG", oldConfigEnv)
      else:
        delEnv("FRAMEOS_CONFIG")

  test "legacy auth-disabled admin configs still require login":
    var config = defaultFrameConfig()
    config.frameAdminAuth = %*{
      "enabled": true,
      "authEnabled": false,
    }
    configureServerState(config)

    let apps = httpRequest(server.port, "GET", "/api/apps")
    check apps.status == 401

    let frame = httpRequest(server.port, "GET", "/api/frames/1")
    check frame.status == 401

    let state = httpRequest(server.port, "GET", "/api/frames/1/state")
    check state.status == 401

  test "scoped endpoints return 404 for mismatched frame id":
    var config = defaultFrameConfig()
    config.frameAdminAuth = %*{
      "enabled": true,
      "user": "admin",
      "pass": "secret",
    }
    configureServerState(config)

    let login = httpRequest(
      server.port,
      "POST",
      "/api/admin/login",
      headers = [("Content-Type", "application/json")],
      body = $(%*{"username": "admin", "password": "secret"}),
    )
    let adminCookie = adminCookieFrom(login)

    for path in [
      "/api/frames/2",
      "/api/frames/2/ping",
      "/api/frames/2/state",
      "/api/frames/2/states",
      "/api/frames/2/assets",
      "/api/frames/2/asset?path=x&k=test-key",
      "/api/frames/2/image",
      "/api/frames/2/scene_images/example-scene",
    ]:
      let requestPath = if '?' in path: path else: path & "?k=test-key"
      let response = httpRequest(server.port, "GET", requestPath, headers = [("Cookie", adminCookie)])
      check response.status == 404

    for path in [
      "/api/frames/2/reload",
      "/api/frames/2/restart",
      "/api/frames/2/reboot",
    ]:
      let response = httpRequest(server.port, "POST", path, headers = [("Cookie", adminCookie)])
      check response.status == 404

  test "read access omits secrets while authenticated admins keep them":
    var config = defaultFrameConfig()
    config.frameAccess = "protected"
    config.frameAdminAuth = %*{
      "enabled": true,
      "user": "admin",
      "pass": "secret",
    }
    configureServerState(config)

    let readOnly = httpRequest(server.port, "GET", "/api/frames")
    check readOnly.status == 401

    config.frameAccess = "private"
    configureServerState(config)
    let login = httpRequest(
      server.port,
      "POST",
      "/api/admin/login",
      headers = [("Content-Type", "application/json")],
      body = $(%*{"username": "admin", "password": "secret"}),
    )
    let adminCookie = adminCookieFrom(login)

    let privileged = httpRequest(
      server.port,
      "GET",
      "/api/frames/1",
      headers = [("Cookie", adminCookie)],
    )
    check privileged.status == 200
    let privilegedPayload = parseJson(privileged.body)["frame"]
    check privilegedPayload["frame_access_key"].getStr() == "test-key"
    check privilegedPayload["server_api_key"].getStr() == "api"
    check privilegedPayload["frame_admin_auth"]["user"].getStr() == "admin"

    let privilegedToken = httpRequest(
      server.port,
      "GET",
      "/api/frames/1/ping",
      headers = [("Cookie", adminCookie)],
    )
    check privilegedToken.status == 200
    check parseJson(privilegedToken.body)["message"].getStr() == "pong"

  test "asset endpoint surfaces helper status content-type and body":
    var config = defaultFrameConfig()
    config.frameAdminAuth = %*{
      "enabled": true,
      "user": "admin",
      "pass": "secret",
    }
    let assetsRoot = getTempDir() / "frameos-frame-api-assets"
    createDir(assetsRoot)
    writeFile(assetsRoot / "hello.txt", "hello asset")
    config.assetsPath = assetsRoot
    configureServerState(config)

    let login = httpRequest(
      server.port,
      "POST",
      "/api/admin/login",
      headers = [("Content-Type", "application/json")],
      body = $(%*{"username": "admin", "password": "secret"}),
    )
    let adminCookie = adminCookieFrom(login)

    let invalidPath = httpRequest(
      server.port,
      "GET",
      "/api/frames/1/asset?path=../secrets.txt&k=test-key",
      headers = [("Cookie", adminCookie)],
    )
    check invalidPath.status == 400
    check invalidPath.body.contains("Invalid path")

    let missing = httpRequest(
      server.port,
      "GET",
      "/api/frames/1/asset?path=missing.txt&k=test-key",
      headers = [("Cookie", adminCookie)],
    )
    check missing.status == 404
    check missing.body.contains("Asset not found")

    let found = httpRequest(
      server.port,
      "GET",
      "/api/frames/1/asset?path=hello.txt&k=test-key",
      headers = [("Cookie", adminCookie)],
    )
    check found.status == 200
    check found.header("content-type") == "application/octet-stream"
    check found.body == "hello asset"

  test "scene image endpoint stores local scene previews":
    var config = defaultFrameConfig()
    config.frameAdminAuth = %*{
      "enabled": true,
      "user": "admin",
      "pass": "secret",
    }
    let assetsRoot = getTempDir() / "frameos-frame-api-scene-images"
    if dirExists(assetsRoot):
      removeDir(assetsRoot)
    createDir(assetsRoot)
    config.assetsPath = assetsRoot
    configureServerState(config)

    let login = httpRequest(
      server.port,
      "POST",
      "/api/admin/login",
      headers = [("Content-Type", "application/json")],
      body = $(%*{"username": "admin", "password": "secret"}),
    )
    let adminCookie = adminCookieFrom(login)

    let missing = httpRequest(
      server.port,
      "GET",
      "/api/frames/1/scene_images/example-scene?k=test-key",
      headers = [("Cookie", adminCookie)],
    )
    check missing.status == 404
    check missing.body.contains("Scene image not found")

    let saved = httpRequest(
      server.port,
      "POST",
      "/api/frames/1/scene_images/example-scene?k=test-key",
      headers = [("Cookie", adminCookie), ("Content-Type", "image/png")],
      body = "scene-image-bytes",
    )
    check saved.status == 201
    check parseJson(saved.body)["size"].getInt() == "scene-image-bytes".len

    # `?thumb=1` on bytes that are not an image falls back to the bytes.
    let found = httpRequest(
      server.port,
      "GET",
      "/api/frames/1/scene_images/example-scene?thumb=1&k=test-key",
      headers = [("Cookie", adminCookie)],
    )
    check found.status == 200
    check found.header("content-type") == "image/png"
    check found.body == "scene-image-bytes"

    # A real snapshot answers `?thumb=1` with a thumbnail, not the panel-size file.
    let big = newImage(1200, 600)
    big.fill(rgba(20, 120, 220, 255))
    let bigPng = big.encodeImage(PngFormat)
    check httpRequest(
      server.port, "POST", "/api/frames/1/scene_images/photo-scene?k=test-key",
      headers = [("Cookie", adminCookie), ("Content-Type", "image/png")], body = bigPng,
    ).status == 201
    let thumb = httpRequest(
      server.port, "GET", "/api/frames/1/scene_images/photo-scene?thumb=1&k=test-key",
      headers = [("Cookie", adminCookie)],
    )
    check thumb.status == 200
    check thumb.header("content-type") == "image/png"
    check thumb.body.len < bigPng.len
    let thumbImage = decodeImage(thumb.body)
    check thumbImage.width <= 320 and thumbImage.height <= 320
    let full = httpRequest(
      server.port, "GET", "/api/frames/1/scene_images/photo-scene?k=test-key",
      headers = [("Cookie", adminCookie)],
    )
    check full.body == bigPng

    # Copying another scene's snapshot: the on-device "Duplicate" cover.
    let copied = httpRequest(
      server.port, "POST", "/api/frames/1/scene_images/photo-copy/copy?k=test-key",
      headers = [("Cookie", adminCookie), ("Content-Type", "application/json")],
      body = $(%*{"source_scene_id": "photo-scene"}),
    )
    check copied.status == 201
    check parseJson(copied.body)["scene_id"].getStr() == "photo-copy"
    check httpRequest(
      server.port, "GET", "/api/frames/1/scene_images/photo-copy?k=test-key",
      headers = [("Cookie", adminCookie)],
    ).body == bigPng
    let noSource = httpRequest(
      server.port, "POST", "/api/frames/1/scene_images/photo-copy/copy?k=test-key",
      headers = [("Cookie", adminCookie), ("Content-Type", "application/json")],
      body = $(%*{"source_scene_id": "never-rendered"}),
    )
    check noSource.status == 404
    check noSource.body.contains("Source scene has no image")
    # Saved templates live on the backend; the frame keeps none.
    check httpRequest(
      server.port, "POST", "/api/frames/1/scene_images/photo-copy/copy?k=test-key",
      headers = [("Cookie", adminCookie), ("Content-Type", "application/json")],
      body = $(%*{"template_id": "abc"}),
    ).status == 404
    # Only http(s) URLs and the embedded system templates' covers are fetched.
    let badUrl = httpRequest(
      server.port, "POST", "/api/frames/1/scene_images/photo-copy/copy?k=test-key",
      headers = [("Cookie", adminCookie), ("Content-Type", "application/json")],
      body = $(%*{"url": "file:///etc/passwd"}),
    )
    check badUrl.status == 400
    check httpRequest(
      server.port, "POST", "/api/frames/1/scene_images/photo-copy/copy?k=test-key",
      headers = [("Cookie", adminCookie), ("Content-Type", "application/json")],
      body = $(%*{}),
    ).status == 400
    # Anyone but an admin gets nothing.
    check httpRequest(
      server.port, "POST", "/api/frames/1/scene_images/photo-copy/copy?k=test-key",
      headers = [("Content-Type", "application/json")],
      body = $(%*{"source_scene_id": "photo-scene"}),
    ).status == 401

  test "the status screen has a picture like any other scene, drawn on request":
    # Every test here logs in once; the device allows ten logins per five
    # minutes per address, and this suite is past that now.
    resetRateLimits()
    var config = defaultFrameConfig()
    # The status screen reads the whole config (HTTPS port, agent, …): give
    # the hand-built test config the defaults a loaded one has.
    setConfigDefaults(config)
    config.frameAdminAuth = %*{"enabled": true, "user": "admin", "pass": "secret"}
    config.width = 400
    config.height = 300
    let assetsRoot = getTempDir() / "frameos-frame-api-status-screen"
    removeDir(assetsRoot)
    createDir(assetsRoot)
    config.assetsPath = assetsRoot
    configureServerState(config)
    let login = httpRequest(
      server.port, "POST", "/api/admin/login",
      headers = [("Content-Type", "application/json")],
      body = $(%*{"username": "admin", "password": "secret"}),
    )
    let adminCookie = adminCookieFrom(login)

    check httpRequest(server.port, "GET", "/api/frames/1/scene_images/system/index?k=test-key").status == 401
    let drawn = httpRequest(
      server.port, "GET", "/api/frames/1/scene_images/system/index?k=test-key",
      headers = [("Cookie", adminCookie)],
    )
    check drawn.status == 200
    check drawn.header("content-type") == "image/png"
    let image = decodeImage(drawn.body)
    check image.width == 400
    check image.height == 300
    # Saved where the runner keeps every scene's snapshot, so the next
    # request (and the tile's thumbnail) come off disk.
    check fileExists(sceneImagePath(assetsRoot, "system/index"))
    let thumb = httpRequest(
      server.port, "GET", "/api/frames/1/scene_images/system/index?thumb=1&k=test-key",
      headers = [("Cookie", adminCookie)],
    )
    check thumb.status == 200
    check decodeImage(thumb.body).width <= 320

  test "HEAD /image carries the GET's headers and no body":
    resetRateLimits()
    var config = defaultFrameConfig()
    config.frameAdminAuth = %*{"enabled": true, "user": "admin", "pass": "secret"}
    configureServerState(config)
    let login = httpRequest(
      server.port, "POST", "/api/admin/login",
      headers = [("Content-Type", "application/json")],
      body = $(%*{"username": "admin", "password": "secret"}),
    )
    let adminCookie = adminCookieFrom(login)
    check httpRequest(server.port, "HEAD", "/api/frames/1/image?k=test-key").status == 401
    let head = httpRequest(
      server.port, "HEAD", "/api/frames/1/image?k=test-key",
      headers = [("Cookie", adminCookie)],
    )
    check head.status == 200
    check head.header("content-type") == "image/png"
    check head.header("x-frameos-sync-changed") in ["0", "1"]
    check head.body.len == 0

  test "authenticated admins can still access frame asset endpoints":
    var config = defaultFrameConfig()
    config.frameAdminAuth = %*{
      "enabled": true,
      "user": "admin",
      "pass": "secret",
    }
    let assetsRoot = getTempDir() / "frameos-frame-api-assets-disabled"
    createDir(assetsRoot)
    writeFile(assetsRoot / "hello.txt", "hello asset")
    config.assetsPath = assetsRoot
    configureServerState(config)

    let login = httpRequest(
      server.port,
      "POST",
      "/api/admin/login",
      headers = [("Content-Type", "application/json")],
      body = $(%*{"username": "admin", "password": "secret"}),
    )
    let adminCookie = adminCookieFrom(login)

    let listAssets = httpRequest(
      server.port,
      "GET",
      "/api/frames/1/assets?k=test-key",
      headers = [("Cookie", adminCookie)],
    )
    check listAssets.status == 200

    let getAsset = httpRequest(
      server.port,
      "GET",
      "/api/frames/1/asset?path=hello.txt&k=test-key",
      headers = [("Cookie", adminCookie)],
    )
    check getAsset.status == 200

  test "metrics endpoint returns stored metrics logs only":
    var config = defaultFrameConfig()
    config.frameAdminAuth = %*{
      "enabled": true,
      "user": "admin",
      "pass": "secret",
    }
    configureServerState(config)

    storeUiLog(%*{
      "id": 1,
      "timestamp": "2026-03-08T10:00:00Z",
      "ip": "",
      "type": "webhook",
      "event": "metrics",
      "line": $(%*{"event": "metrics", "cpuUsage": 42.5, "openFileDescriptors": 17}),
      "frame_id": 1,
    })
    storeUiLog(%*{
      "id": 2,
      "timestamp": "2026-03-08T10:00:05Z",
      "ip": "",
      "type": "webhook",
      "event": "http",
      "line": $(%*{"event": "http", "path": "/ping"}),
      "frame_id": 1,
    })
    storeUiLog(%*{
      "id": 3,
      "timestamp": "2026-03-08T10:00:10Z",
      "ip": "",
      "type": "webhook",
      "event": "metrics",
      "line": $(%*{"event": "metrics", "cpuUsage": 50.0}),
      "frame_id": 1,
    })
    storeUiLog(%*{
      "id": 4,
      "timestamp": "2026-03-08T10:00:20Z",
      "ip": "",
      "type": "webhook",
      "event": "metrics",
      "line": $(%*{"event": "metrics", "cpuUsage": 60.0}),
      "frame_id": 1,
    })

    let login = httpRequest(
      server.port,
      "POST",
      "/api/admin/login",
      headers = [("Content-Type", "application/json")],
      body = $(%*{"username": "admin", "password": "secret"}),
    )
    let adminCookie = adminCookieFrom(login)

    let response = httpRequest(
      server.port,
      "GET",
      "/api/frames/1/metrics?k=test-key",
      headers = [("Cookie", adminCookie)],
    )
    check response.status == 200

    let payload = parseJson(response.body)["metrics"]
    check payload.kind == JArray
    check payload.len == 3
    check payload[0]["id"].getStr() == "1"
    check payload[0]["timestamp"].getStr() == "2026-03-08T10:00:00Z"
    check payload[0]["frame_id"].getInt() == 1
    check payload[0]["metrics"]["cpuUsage"].getFloat() == 42.5
    check payload[0]["metrics"]["openFileDescriptors"].getInt() == 17
    check not payload[0]["metrics"].hasKey("event")

    let recentResponse = httpRequest(
      server.port,
      "GET",
      "/api/frames/1/metrics/recent?since=2026-03-08T10%3A00%3A05Z&limit=1&k=test-key",
      headers = [("Cookie", adminCookie)],
    )
    check recentResponse.status == 200
    let recentPayload = parseJson(recentResponse.body)["metrics"]
    check recentPayload.kind == JArray
    check recentPayload.len == 1
    check recentPayload[0]["id"].getStr() == "4"
    check recentPayload[0]["timestamp"].getStr() == "2026-03-08T10:00:20Z"
