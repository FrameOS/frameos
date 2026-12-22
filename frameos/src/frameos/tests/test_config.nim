import std/[json, os, times]
import ../config
import ../utils/image

proc withConfig(content: string, body: proc()) =
    let tempPath = getTempDir() / ("frameos-test-config-" & $(epochTime().int64) & ".json")
    let hadEnv = existsEnv("FRAMEOS_CONFIG")
    let previous = if hadEnv: getEnv("FRAMEOS_CONFIG") else: ""

    writeFile(tempPath, content)
    putEnv("FRAMEOS_CONFIG", tempPath)

    try:
        body()
    finally:
        if fileExists(tempPath):
            removeFile(tempPath)
        if hadEnv:
            putEnv("FRAMEOS_CONFIG", previous)
        else:
            delEnv("FRAMEOS_CONFIG")

block test_load_config:
    withConfig($(%*{
        "framePort": 8787,
        "frameHost": "localhost",
        "bindHost": "127.0.0.1",
        "httpsProxy": {
            "enable": false,
            "port": 8443,
            "exposeOnlyPort": false
        },
        "serverHost": "localhost",
        "serverPort": 8989,
        "serverApiKey": "test-api-key",
        "width": 800,
        "height": 480,
        "metricsInterval": 60.0,
        "maxHttpResponseBytes": 33554432,
        "rotate": 0,
        "debug": true,
        "scalingMode": "cover",
        "imageEngine": "imagemagick",  # legacy key from before ImageMagick was removed; must still parse
        "timeZone": "UTC",
        "settings": {},
        "schedule": {},
        "agent": {
            "agentEnabled": true,
            "agentRunCommands": true,
            "agentSharedSecret": "agent-secret"
        },
        "errorBehavior": {
            "mode": "silent_retry",
            "retrySeconds": 45,
            "silentRetrySeconds": 15,
            "silentRetryForever": false,
            "silentWindowMinutes": 4,
            "showErrorRetrySeconds": 90
        },
        "mountpoints": {
            "enabled": true,
            "items": [
                {
                    "enabled": true,
                    "source": "//nas/photos",
                    "target": "/mnt/photos",
                    "username": "frame",
                    "password": "secret",
                    "domain": "workgroup",
                    "options": "vers=3.0"
                }
            ]
        }
    })) do ():
        let config = loadConfig()
        doAssert config.frameHost == "localhost"
        doAssert config.framePort == 8787
        doAssert config.bindHost == "127.0.0.1"
        doAssert config.serverHost == "localhost"
        doAssert config.serverPort == 8989
        doAssert config.serverApiKey == "test-api-key"
        doAssert config.serverSendLogs == true
        doAssert config.width == 800
        doAssert config.height == 480
        doAssert config.httpsProxy.enable == false
        doAssert config.httpsProxy.port == 8443
        doAssert config.httpsProxy.exposeOnlyPort == false
        doAssert config.metrics_interval == 60 # 60.0 in frame.json
        doAssert config.maxHttpResponseBytes == 33554432
        doAssert config.rotate == 0
        doAssert config.flip == ""
        doAssert config.debug == true
        doAssert config.scalingMode == "cover"
        doAssert config.settings == %*{}
        doAssert config.settings{"nothere"}{"neitherme"}{"orme"} == nil
        doAssert config.settings{"nothere"}{"neitherme"}{"orme"}.getStr() == ""
        doAssert config.settings{"nothere"}{"neitherme"}{"orme"}.isNil() == true
        doAssert config.agent.agentEnabled == true
        doAssert config.agent.agentRunCommands == true
        doAssert config.agent.agentSharedSecret == "agent-secret"
        doAssert config.errorBehavior.mode == "silent_retry"
        doAssert config.errorBehavior.retrySeconds == 45
        doAssert config.errorBehavior.silentRetrySeconds == 15
        doAssert config.errorBehavior.silentRetryForever == false
        doAssert config.errorBehavior.silentWindowMinutes == 4
        doAssert config.errorBehavior.showErrorRetrySeconds == 90
        doAssert config.mountpoints.enabled == true
        doAssert config.mountpoints.items.len == 1
        doAssert config.mountpoints.items[0].source == "//nas/photos"
        doAssert config.mountpoints.items[0].target == "/mnt/photos"
        doAssert config.mountpoints.items[0].username == "frame"

block test_server_scheme_defaults:
    # A frame.json from before `serverScheme` existed: the old port guess.
    doAssert parseFrameConfig($(%*{"serverHost": "b", "serverPort": 8443})).serverScheme == "https"
    doAssert parseFrameConfig($(%*{"serverHost": "b", "serverPort": 443})).serverScheme == "https"
    doAssert parseFrameConfig($(%*{"serverHost": "b", "serverPort": 8989})).serverScheme == "http"
    doAssert parseFrameConfig($(%*{"serverHost": "b"})).serverScheme == "http"
    # Stated beats guessed, in either direction.
    doAssert parseFrameConfig($(%*{"serverPort": 8443, "serverScheme": "http"})).serverScheme == "http"
    doAssert parseFrameConfig($(%*{"serverPort": 9000, "serverScheme": "https"})).serverScheme == "https"
    doAssert parseFrameConfig($(%*{"serverPort": 9000, "serverScheme": "HTTPS://"})).serverScheme == "https"
    # Junk falls back to the port, never to a third value.
    doAssert parseFrameConfig($(%*{"serverPort": 8443, "serverScheme": "ftp"})).serverScheme == "https"
    doAssert parseFrameConfig($(%*{"serverPort": 8080, "serverScheme": 12})).serverScheme == "http"

block test_cpu_mode_defaults_to_auto:
    # The processor speed (cpu_governor.nim): a frame.json from before it, or a
    # word the contract does not name, runs `auto` (ondemand on a Pi).
    # It lives in deviceConfig, where a backend keeps it for every frame.
    doAssert parseFrameConfig("{}").deviceConfig.cpuMode == "auto"
    doAssert parseFrameConfig($(%*{"deviceConfig": {"cpuMode": "performance"}})).deviceConfig.cpuMode == "performance"
    doAssert parseFrameConfig($(%*{"deviceConfig": {"cpuMode": "battery", "partial": true}})).deviceConfig.cpuMode == "battery"
    doAssert parseFrameConfig($(%*{"deviceConfig": {"cpuMode": "ondemand"}})).deviceConfig.cpuMode == "auto"
    doAssert parseFrameConfig($(%*{"deviceConfig": {"cpuMode": ""}})).deviceConfig.cpuMode == "auto"
    doAssert parseFrameConfig($(%*{"deviceConfig": nil})).deviceConfig.cpuMode == "auto"

block test_server_host_typed_as_an_address:
    # A frame.json whose serverHost carries a scheme or port (an older portal,
    # a hand edit, another writer): what it says moves to the scheme and port
    # fields and the host the log shipper dials stays bare.
    let typed = parseFrameConfig($(%*{"serverHost": "https://backend.local:8443/", "serverPort": 8989, "serverScheme": "http"}))
    doAssert typed.serverHost == "backend.local"
    doAssert typed.serverPort == 8443
    doAssert typed.serverScheme == "https"
    let portOnly = parseFrameConfig($(%*{"serverHost": "backend.local:9000"}))
    doAssert portOnly.serverHost == "backend.local"
    doAssert portOnly.serverPort == 9000
    doAssert portOnly.serverScheme == "http"
    let schemeOnly = parseFrameConfig($(%*{"serverHost": "https://backend.local"}))
    doAssert schemeOnly.serverHost == "backend.local"
    doAssert schemeOnly.serverPort == 8989
    doAssert schemeOnly.serverScheme == "https"
    doAssert parseFrameConfig($(%*{"serverHost": "fd00::10", "serverPort": 8989})).serverHost == "fd00::10"

block test_error_behavior_defaults:
    let config = parseFrameConfig($(%*{"errorBehavior": {
        "mode": "not-a-mode",
        "retrySeconds": 0,
        "silentRetrySeconds": -1,
        "silentWindowMinutes": 0,
        "showErrorRetrySeconds": -5
    }})).errorBehavior

    doAssert config.mode == "show_error_retry"
    doAssert config.retrySeconds == 60
    doAssert config.silentRetrySeconds == 60
    doAssert config.silentRetryForever == false
    doAssert config.silentWindowMinutes == 10
    doAssert config.showErrorRetrySeconds == 60

block test_error_behavior_legacy_silent_retry_minutes:
    let config = parseFrameConfig($(%*{"errorBehavior": {
        "mode": "silent_retry",
        "silentRetryMinutes": 7
    }})).errorBehavior

    doAssert config.mode == "silent_retry"
    doAssert config.silentWindowMinutes == 7

block test_replace_settings_never_frees_the_outgoing_node:
    # The service-key saves run on an HTTP worker and on the hub client's
    # thread while an app on the render thread reads `frameConfig.settings`.
    # The swap must leave the node a reader already holds alive and intact.
    let config = parseFrameConfig($(%*{"settings": {"openAI": {"apiKey": "old"}}}))
    let before {.cursor.} = config.settings
    for round in 0 ..< 50:
        replaceFrameConfigSettings(config, %*{"openAI": {"apiKey": "new-" & $round}})
        # Allocation churn: a freed node's memory would be reused by now.
        for i in 0 ..< 200:
            discard parseJson("""{"a":[1,2,3],"b":{"c":"dddddddddddddddd"}}""")
    doAssert before{"openAI"}{"apiKey"}.getStr() == "old"
    doAssert config.settings{"openAI"}{"apiKey"}.getStr() == "new-49"
    replaceFrameConfigSettings(config, nil)
    doAssert config.settings.isNil
    replaceFrameConfigSettings(nil, %*{})

block test_read_config_has_no_side_effects_on_the_loaded_object:
    withConfig($(%*{"name": "Read Me", "width": 640, "height": 400}), proc() =
        let first = readConfig()
        let second = readConfig()
        doAssert first.name == "Read Me"
        doAssert first.width == 640
        # Each call is the caller's own object, nested sections included.
        doAssert cast[pointer](first) != cast[pointer](second)
        doAssert cast[pointer](first.network) != cast[pointer](second.network)
        doAssert loadConfig().name == "Read Me"
    )

block test_a_hyperpixel_never_given_an_event_map_swipes_back_forward_and_to_the_built_in_scenes:
    # docs/events.md "Event map": the device's own map (device_event_map.nim)
    # for a frame that has none; the owner's, an empty one included, wins.
    # An Android frame is a touch screen with no keys too.
    for device in ["pimoroni.hyperpixel4sq_touch", "pimoroni.hyperpixel4_touch", "pimoroni.hyperpixel2r",
                   "framebuffer", "android.frame"]:
        let config = parseFrameConfig($(%*{"device": device}))
        doAssert config.eventMap.kind == JArray
        doAssert config.eventMap.len == 4
        doAssert config.eventMap[0]["event"].getStr == "edgeSwipe"
        doAssert config.eventMap[0]["match"]["edge"].getStr == "right"
        # In from the sides: the scene's own back and forward, never a switch.
        doAssert config.eventMap[0]["emit"].getStr == "forward"
        doAssert config.eventMap[1]["match"]["edge"].getStr == "left"
        doAssert config.eventMap[1]["emit"].getStr == "back"
        # Up from the bottom: the scene switcher (docs/scene-switcher.md).
        doAssert config.eventMap[2]["match"]["edge"].getStr == "bottom"
        doAssert config.eventMap[2]["emit"].getStr == "sceneSwitcher"
        # Down from the top: the scene's settings (docs/scene-settings.md).
        doAssert config.eventMap[3]["match"]["edge"].getStr == "top"
        doAssert config.eventMap[3]["emit"].getStr == "sceneSettings"
    let explicitNull = parseFrameConfig($(%*{"device": "pimoroni.hyperpixel4sq_touch", "eventMap": nil}))
    doAssert explicitNull.eventMap.len == 4
    let cleared = parseFrameConfig($(%*{"device": "pimoroni.hyperpixel4sq_touch", "eventMap": []}))
    doAssert cleared.eventMap.kind == JArray and cleared.eventMap.len == 0
    let own = parseFrameConfig($(%*{"device": "pimoroni.hyperpixel4sq_touch", "eventMap": [
        {"event": "tap", "emit": "render", "as": {}}]}))
    doAssert own.eventMap.len == 1 and own.eventMap[0]["event"].getStr == "tap"
    doAssert parseFrameConfig($(%*{"device": "web_only"})).eventMap.isNil

block test_an_inky_impression_never_given_an_event_map_has_the_standard_keys:
    # docs/buttons.md: A held is the scene list, D pressed back and held the
    # scene list, B and C held (they point up and down, and turn with the
    # frame) the previous and the next scene.
    let config = parseFrameConfig($(%*{"device": "pimoroni.inky_impression_7"}))
    doAssert config.eventMap.kind == JArray
    var seen: seq[string]
    for rule in config.eventMap:
        let match = rule["match"]
        seen.add(match{"label"}.getStr(match{"role"}.getStr()) & " " & match["action"].getStr() & " " & rule["emit"].getStr())
    doAssert "A longPress sceneSwitcher" in seen, $seen
    doAssert "D press back" in seen and "D longPress sceneSwitcher" in seen, $seen
    doAssert "next longPress setCurrentScene" in seen and "prev longPress setCurrentScene" in seen, $seen
    doAssert parseFrameConfig($(%*{"device": "pimoroni.inky_impression_13_2025"})).eventMap.len == config.eventMap.len
