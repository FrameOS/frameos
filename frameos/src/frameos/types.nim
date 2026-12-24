when defined(frameosEmbedded) or defined(frameosWasm):
  # No mummy (epoll/threads) or asyncdispatch on FreeRTOS or WebAssembly;
  # the embedded firmware serves HTTP through esp_http_server on the C side,
  # and the wasm preview bundle has no server at all.
  import json, pixie, locks, tables, options
else:
  import json, pixie, locks, tables, options, asyncdispatch, mummy
import std/strutils
import frameos/ids
export ids
import frameos/spool
export spool
import frameos/js_runtime/burrito
import frameos/events_gen

const DefaultMaxHttpResponseBytes* = 64 * 1024 * 1024

# The address a frame reaches its backend on: three fields (serverHost, a bare
# host; serverPort; serverScheme), one reading on every plane —
# docs/server-address-fixtures.json is the contract, replayed by
# tests/test_server_address.nim, the backend and the SPA.

proc serverSchemeFromPort*(port: int): string =
  ## The seed for a frame.json written before `serverScheme` existed
  ## (2026.9.13): a port ending in 443 meant TLS. Every current writer (the
  ## backend, frameos-setup.sh, the portal, the local admin page) states it.
  if port mod 1000 == 443: "https" else: "http"

proc normalizeServerScheme*(scheme: string, port: int): string =
  ## "http" | "https", from the configured value when it is one of those and
  ## from the port otherwise (absent key, legacy config, a typo).
  let cleaned = scheme.strip().toLowerAscii().strip(leading = false, chars = {':', '/'})
  if cleaned in ["http", "https"]: cleaned else: serverSchemeFromPort(port)

type
  ServerAddress* = object
    ## A typed address ("host", "host:8989", "https://host:8443/"), split.
    ## `scheme` is "" and `port` 0 when the text did not say; the consumer
    ## fills them. A non-numeric port and a scheme other than http(s) stay
    ## in `host`, so a host check refuses the whole thing instead of half.
    scheme*: string
    host*: string
    port*: int

proc splitServerAddress*(value: string): ServerAddress =
  var text = value.strip()
  let schemeEnd = text.find("://")
  if schemeEnd > 0:
    let scheme = text[0 ..< schemeEnd].toLowerAscii()
    var isScheme = scheme[0] in {'a'..'z'}
    for ch in scheme:
      if ch notin {'a'..'z', '0'..'9', '+', '.', '-'}: isScheme = false
    if isScheme:
      if scheme notin ["http", "https"]:
        return ServerAddress(scheme: "", host: text, port: 0)
      result.scheme = scheme
      text = text[schemeEnd + 3 .. ^1]
  let slash = text.find('/')
  if slash >= 0: text = text[0 ..< slash]
  text = text.strip()
  if text.startsWith("["):
    let closing = text.find(']')
    if closing > 0:
      let rest = text[closing + 1 .. ^1]
      if rest.len == 0:
        result.host = text
        return
      if rest.len > 1 and rest[0] == ':' and rest[1 .. ^1].allCharsInSet({'0'..'9'}):
        result.host = text[0 .. closing]
        result.port = parseInt(rest[1 .. ^1])
        return
    result.host = text
    return
  if text.count(':') == 1:
    let colon = text.find(':')
    let portText = text[colon + 1 .. ^1]
    if portText.len == 0:
      result.host = text[0 ..< colon]
      return
    if portText.allCharsInSet({'0'..'9'}):
      result.host = text[0 ..< colon]
      result.port = parseInt(portText)
      return
  result.host = text

proc normalizeServerAddressFields*(host: var string, port: var int, scheme: var string) =
  ## A typed address stored where the bare host belongs ("https://host:8443"
  ## in serverHost — an older portal, a hand-edited frame.json, another
  ## writer): what it says moves to the scheme and port fields and wins.
  let typed = splitServerAddress(host)
  if typed.host == host.strip() and typed.port == 0 and typed.scheme.len == 0:
    return
  host = typed.host
  if typed.port > 0: port = typed.port
  if typed.scheme.len > 0: scheme = typed.scheme

type
  # Parsed from config.json
  FrameConfig* = ref object
    name*: string
    mode*: string
    serverHost*: string
    serverPort*: int
    serverScheme*: string ## "http" | "https"; setConfigDefaults fills a missing one
    serverApiKey*: string
    serverSendLogs*: bool
    frameHost*: string
    framePort*: int
    bindHost*: string
    httpsProxy*: HttpsProxyConfig
    frameAccessKey*: string
    frameAccess*: string
    frameAdminAuth*: JsonNode
    width*: int
    height*: int
    device*: string
    deviceConfig*: DeviceConfig
    metricsInterval*: float
    maxHttpResponseBytes*: int
    rotate*: int
    flip*: string
    scalingMode*: string
    ## What JSX from a .tsx or .jsx app is laid out for: a panel this many
    ## times smaller, drawn sharp at full size (render_scale.nim). 0 =
    ## automatic from the panel's size; a scene's own setting wins.
    renderScale*: float
    ## The panel's diagonal in inches where the device's name does not say it
    ## (render_scale.panelInches): an ESP32's display, a plane's render for a
    ## board. 0 = from the device's name.
    panelInches*: float
    ## The settings on the frame's own screen offer the frame page behind
    ## their gear (docs/scene-settings.md "The frame page"). On unless the
    ## control plane turned it off; frame_settings_lock.nim adds the device's
    ## own unlock.
    frameSettingsOnScreen*: bool
    settings*: JsonNode
    assetsPath*: string
    saveAssets*: JsonNode
    logToFile*: string
    debug*: bool
    timeZone*: string
    timeZoneUpdates*: TimeZoneUpdatesConfig
    schedule*: FrameSchedule
    gpioButtons*: seq[GPIOButton]
    ## The frame's event map (frame.json `eventMap`, docs/events.md "Event
    ## map"): what a button does on this frame whatever scene is showing (a
    ## long press of LEFT is the previous scene). The dispatcher applies it
    ## before any scene is asked.
    eventMap*: JsonNode
    inputSettings*: InputSettingsConfig
    controlCode*: ControlCode
    network*: NetworkConfig
    agent*: AgentConfig
    mountpoints*: MountpointsConfig
    errorBehavior*: ErrorBehaviorConfig
    palette*: PaletteConfig
    ## `{"autoFit": "default"|"on"|"off", "global": {...}}`: the automatic
    ## fit of drawn images into the panel's range and the frame-wide colour
    ## correction (utils/asset_colors, docs/asset-color-profiles.md).
    colors*: JsonNode
    js*: JsRuntimeConfig

  # Part of FrameConfig
  JsRuntimeConfig* = ref object
    ## Ceilings and scoping for untrusted scene JS (cloud/docs/cloud-frames.md,
    ## "sandbox posture"). Scene JS is user-authored at best and provider-pushed
    ## at worst, and it runs on the render thread.
    executionTimeoutMs*: int ## interpreter time per entry; 0 disables
    memoryLimitMb*: int      ## JS heap ceiling PER SCENE, shared by every runtime the scene creates; 0 leaves it unlimited
    maxStackKb*: int         ## JS stack ceiling; 0 keeps QuickJS's default
    assetSandbox*: string    ## "frame" (shared, default) or "scene" (per-scene subtree)
    renderDeadlineMs*: int   ## wall-clock ceiling per render/event, native calls included; 0 disables
    dispatchBudget*: int     ## dispatch nodes one render/event may fire; 0 leaves it unbounded

  # Part of FrameConfig
  TimeZoneUpdatesConfig* = ref object
    enabled*: bool
    hour*: int
    url*: string

  # Part of FrameConfig
  HttpsProxyConfig* = ref object
    enable*: bool
    port*: int
    exposeOnlyPort*: bool
    serverCert*: string
    serverKey*: string

  # Part of FrameConfig
  GPIOButton* = ref object
    pin*: int
    label*: string
    role*: string ## one of the contract's `buttons.roles`; empty = the default for the label

  # Part of FrameConfig
  InputSettingsConfig* = ref object
    ## How a person's input reaches a scene (docs/events.md, "Input").
    keyboardLayout*: string ## one of the contract's `keyboard.layouts`; empty = `us`
    grabKeyboard*: bool     ## take keyboards away from the console while the runtime runs

  # Part of FrameConfig
  ControlCode* = ref object
    enabled*: bool
    position*: string
    size*: float
    padding*: int
    offsetX*: int
    offsetY*: int
    qrCodeColor*: Color
    backgroundColor*: Color

  # Part of FrameConfig
  NetworkConfig* = ref object
    networkCheck*: bool
    networkCheckTimeoutSeconds*: float
    networkCheckUrl*: string
    # A touch screen's first picture waits for the check too, and a check that
    # fails raises the boot hotspot, as on every other frame (boot_network.nim).
    networkCheckOnTouch*: bool
    wifiHotspot*: string
    wifiHotspotSsid*: string
    wifiHotspotPassword*: string
    wifiHotspotTimeoutSeconds*: float
    # ISO 3166-1 alpha-2 regulatory domain for the Wi-Fi radio ("FR"). ""
    # leaves the kernel's world domain, where 2.4 GHz channels 12/13 cannot
    # be joined. Written into wpa_supplicant's `country=` and applied with
    # `iw reg set` at boot on every backend.
    wifiCountry*: string
    # "auto" (default), "networkManager" or "supplicant". Frames without
    # NetworkManager (armv6 buildroot) auto-detect the wpa_supplicant backend;
    # this pins it for debugging. FRAMEOS_NETWORK_BACKEND overrides it.
    networkBackend*: string
    # Local-presence override for the cloud-managed default-deny on private
    # network HTTP (docs/cloud-frames.md). Settable only through the local
    # admin settings path — deliberately absent from the cloud set_settings
    # allowlist.
    allowLocalNetworkAccess*: bool

  # Part of FrameConfig
  AgentConfig* = ref object
    agentEnabled*: bool
    agentRunCommands*: bool
    agentSharedSecret*: string

  # Part of FrameConfig
  MountpointConfig* = ref object
    enabled*: bool
    source*: string
    target*: string
    username*: string
    password*: string
    domain*: string
    options*: string

  # Part of FrameConfig
  MountpointsConfig* = ref object
    enabled*: bool
    items*: seq[MountpointConfig]

  # Part of FrameConfig
  ErrorBehaviorConfig* = ref object
    mode*: string
    retrySeconds*: float
    silentRetrySeconds*: float
    silentRetryForever*: bool
    silentWindowMinutes*: float
    showErrorRetrySeconds*: float

  # Part of FrameConfig
  PaletteConfig* = ref object
    colors*: seq[(int, int, int)]

  # Part of FrameConfig
  FrameSchedule* = ref object
    events*: seq[ScheduledEvent]
    disabled*: bool   ## the panel's "Enable schedule": off means no entry fires

  # Part of FrameConfig/FrameSchedule
  ScheduledEvent* = ref object
    id*: string
    minute*: int  # must be set 0-59
    hour*: int    # must be set 0-23
    weekday*: int # 0 for every day, 1-7 mon-sun, 8 for every weekday, 9 for every weekend
    event*: string
    payload*: JsonNode
    disabled*: bool ## the panel's switch on one entry: kept, never fired
    every*: int     ## a turn of a loop: minutes between its turns (docs/schedule.md)
    at*: int        ## and minutes from the loop's start to its first

  # Part of FrameConfig
  HttpHeaderPair* = object
    name*: string
    value*: string

  SoundRoute* = object
    ## Where each kind of sound goes, an output's id (`alsa:vc4hdmi0`), ""
    ## for automatic (docs/audio.md "Where sounds go").
    media*, feedback*: string
    ## And where sound comes from, an input's id (`alsa:Device`), "" for
    ## automatic (docs/audio.md "Inputs"): a scene's recording, the voice chat.
    record*, voice*: string

  PinOverrides* = ref object
    ## GPIO remap for SPI panel drivers; -1 = keep the driver's default pin.
    rst*, dc*, cs*, busy*, sclk*, mosi*, pwr*: int

  DeviceConfig* = ref object
    vcom*: float # used for the 10.3" display
    partial*: bool
    partialMaxAreaPercent*: float
    partialMaxRefreshesBeforeFull*: int
    httpUploadUrl*: string
    httpUploadHeaders*: seq[HttpHeaderPair]
    ## A Samsung EMDX color e-paper on the network (drivers/samsungEmdx): its
    ## address, its six-digit MDC PIN, its MAC for Wake-on-LAN ("" = none) and
    ## the port the frame serves the picture on for the download (0 = any).
    emdxHost*: string
    emdxPin*: string
    emdxMac*: string
    emdxServePort*: int
    pins*: PinOverrides
    when not defined(frameosEmbedded) and not defined(frameosWasm):
      ## The processor speed (the contract's `cpu_mode`: auto, battery,
      ## performance) as the kernel's CPU frequency governor
      ## (cpu_governor.nim). In deviceConfig because that is where a backend
      ## keeps it for every frame (an ESP32 reads its copy off the settings
      ## pull into NVS); a cloud push's `cpu_mode` lands here too (api.nim).
      cpuMode*: string
      ## The experimental e-paper waveform (the contract's `epaper_waveform`,
      ## docs/epaper-waveforms.md: "stock", "fastwave", "spectra6-fast"),
      ## handed to the panel driver at init (driver_context.nim). "" = stock.
      epaperWaveform*: string
      ## Its options as text (the contract's `epaper_waveform_options`,
      ## docs "Options": `stock_every=100 stock_quiet_ms=1000`), read by the
      ## driver's C with the waveform. "" = the waveform's own values.
      epaperWaveformOptions*: string
    when not defined(frameosEmbedded):
      ## The frame's sound (docs/audio.md; the contract's `volume`, `muted`
      ## and `sound_route`): 0..100 (100 unless said), the mute, and the
      ## output each kind of sound goes to ("" automatic). Applied on a
      ## reload (sound.nim), never a restart. The browser preview's is the
      ## page's level: 100, not muted (wasm_main.nim).
      volume*: int
      muted*: bool
      soundRoute*: SoundRoute
      ## Every microphone off (the contract's `microphone_off`) and the gain
      ## added to what one hears, -12..24 dB (`input_gain`): docs/audio.md
      ## "Inputs". Applied on a reload.
      microphoneOff*: bool
      inputGain*: int

  SerializedLog* = object
    timestamp*: float
    event*: string
    line*: string

  Logger* = ref object
    frameConfig*: FrameConfig
    lock*: Lock
    when not defined(frameosEmbedded) and not defined(frameosWasm):
      # The logger channel only exists on OS-threaded builds; the embedded
      # and wasm builds log synchronously through a host hook.
      channel*: Channel[SerializedLog]
    log*: proc (payload: JsonNode)
    enabled*: bool
    enable*: proc ()
    disable*: proc ()

  MetricsLogger* = ref object
    frameConfig*: FrameConfig
    logger*: Logger

  FieldKind* = enum
    fkString, fkText, fkFloat, fkInteger, fkBoolean, fkColor, fkJson, fkImage, fkNode, fkScene,
    fkSpool, fkNone

  ## A compact tagged union for interpreter values.
  Value* = object
    case kind*: FieldKind
    of fkString, fkText:
      s*: string    ## same storage, different semantics via kind
    of fkSpool:
      ## A string whose bytes may live outside memory (frameos/spool.nim).
      ## Reads as a string everywhere through `asString`, which materializes
      ## it; consumers that can fold incrementally iterate it instead and
      ## never hold the whole thing.
      sp*: Spool
    of fkFloat:
      f*: float64
    of fkInteger:
      i*: int64
    of fkBoolean:
      b*: bool
    of fkColor:
      col*: Color
    of fkJson:
      j*: JsonNode  ## std/json node (ref object)
    of fkImage:
      img*: Image   ## pixie image (ref object)
    of fkNode:
      nId*: NodeId  ## custom node type (ref object)
    of fkScene:
      sId*: SceneId ## custom scene type (ref object)
    of fkNone:
      discard

  # Runtime state while running the scene (for compiled frames)
  FrameScene* = ref object of RootObj
    id*: SceneId
    isRendering*: bool
    frameConfig*: FrameConfig
    logger*: Logger
    state*: JsonNode
    settingsFields*: seq[tuple[name, key: string]]
      ## The fields of a scene that is one app with a `settingsKey`
      ## (docs/scene-guide.md "Service keys"). The key's value is never state:
      ## `app.state` answers it as it is read (app_runtime.nim).
    refreshInterval*: float
    ## The interval is a state field (refresh_interval.nim): the key it is
    ## read back from after every run, and what applies when the state holds
    ## no usable number. "" = the scene has no such field.
    refreshIntervalKey*: string
    refreshIntervalDefault*: float
    ## The scene's own render scale (render_scale.nim): the state key of a
    ## field with role renderScale ("" = none), and `settings.renderScale`
    ## (0 = none). Without either the frame's applies.
    renderScaleKey*: string
    renderScaleSetting*: float
    ## Whether the scene asks its layout for the whole panel (full_screen.nim):
    ## the state key of a field with role fullScreen ("" = none), and
    ## `settings.fullScreen`.
    fullScreenKey*: string
    fullScreenSetting*: bool
    backgroundColor*: Color
    ## The state key of a field with role backgroundColor, "" = none: its
    ## color is the background over `backgroundColor` (scene_background.nim).
    backgroundColorKey*: string
    execNode*: proc(nodeId: NodeId, context: ExecutionContext)
    getDataNode*: proc(nodeId: NodeId, context: ExecutionContext): Value
    lastPublicStateUpdate*: float
    lastPersistedStateUpdate*: float
    ## Custom event name -> the origins its declaration opts into, on top of
    ## what every custom event gets (docs/events.md, "Custom events").
    customEventOrigins*: Table[string, set[EventOrigin]]
    ## The installed copy's event map (event_map.nim): the rule list as the
    ## control plane wrote it (`[{event, match, as}]`), nil for most scenes.
    eventMap*: JsonNode
    ## The service key groups the owner lets this scene have of those a plane
    ## sent the frame (`origin.settings`, written by the plane at each push):
    ## a list of names, nil where the plane set no bound (a scene of the owner's
    ## own on a backend, a scene put on the frame by hand, an older plane).
    settingGrants*: JsonNode
    ## What `app.frame.sceneName` says: the scene's name, and for a layout the
    ## name of the scene it wraps.
    shownName*: string
    ## A built-in scene (system/): what runs it, and the layout of the scene it
    ## was opened from, around it. `systemScene` is on that layout.
    ownRun*: proc (self: FrameScene, context: ExecutionContext) {.nimcall, raises: [Exception].}
    wornLayout*: FrameScene
    wornLayoutFailedFor*: string
    standsIn*: bool
      ## On a layout: its last render around the scene list drew no `<yield />`,
      ## a home of its own in the list's place (docs/scene-layouts.md "A home
      ## of its own"). The keys are the layout's then.
    standsInWait*: float
      ## How long that home asked to wait: the scene list nobody sees has no say
      ## in the frame's next pass.
    systemScene*: bool
    systemApp*: bool
      ## A system app's scene (system/apps.nim, docs/system-apps.md): its
      ## JavaScript runs in the system runtime (sjSystem), its UI at the
      ## built-in scenes' scale (render_scale.effectiveRenderScale).
    selfCopy*: bool
      ## A copy of the scene that holds it, made by its own `<Scene id>` with
      ## props (interpreter.renderEmbeddedScene): a part of the scene drawn on
      ## its own rhythm. It holds no copy of itself.
    ## On a layout: the scene it wraps has the keyboard on the screen up
    ## (`app.frame.typing`), as its last render pass found.
    typing*: bool
    ## On a layout: the scene it wraps asks for the whole panel
    ## (`app.frame.fullScreen`, full_screen.nim), as its last render pass found.
    wrapsFullScreen*: bool
    ## An app of it has asked whether the battery takes charge
    ## (`app.frame.batteryCharging`): the answer is part of what it was drawn
    ## from, as its state is (scene_rhythm.nim `stateKey`).
    tellsCharge*: bool
    ## When this scene renders next, if it is drawn through a scene node
    ## (frameos/scene_rhythm.nim); nil until the first such render.
    rhythm*: SceneRhythm
    ## A generated split: it draws nothing that changes with time, so it waits
    ## until the first of its embedded scenes is due (`followInterval`, set
    ## after each render; < 0 before the first), and never less than its own
    ## interval (refresh_interval.syncRefreshInterval).
    refreshFollowsChildren*: bool
    followInterval*: float
    ## A scene with embedded scenes that pace it without being a split (a JSX
    ## `<Scene>`): `followInterval` brings its own interval forward.
    embedPaced*: bool
    ## This pass's display cannot show frames back to back (e-paper, a deep
    ## sleeper): a split's own interval stays the fastest it renders.
    holdsIntervalFloor*: bool
    ## The scene runs inside a layout (docs/scene-layouts.md): what every
    ## host reads is the time until the layout or the scene is due next.
    layoutPaced*: bool
    layoutInterval*: float
    ## Where this scene's rectangle starts on the canvas it was last drawn
    ## on, and what it holds in its own coordinates: a pointer event goes to
    ## the embedded scene under it, in that scene's coordinates.
    canvasX*, canvasY*: int32
    slots*: seq[SceneSlot]
    ## A UI with holes (its `slots` that are): their rectangles, as one number,
    ## and whether this run found them moved.
    holesKey*: int
    holesMoved*: bool
    ## True while this scene runs although it is not due: the device kept no
    ## copy of what it drew last time, so it draws again only to put that
    ## picture back. Whatever can answer from what it fetched or computed last
    ## time (a node cache) should, rather than fetch or advance anew.
    repainting*: bool

  # An embedded scene in the scene that draws it, in canvas pixels: where its
  # coordinates start, and the left, top, right and bottom of the part that shows.
  SceneSlot* = object
    child*: FrameScene
    x*, y*: float32
    visible*: array[4, float32]
    hole*: bool ## drawn straight into the canvas of the scene that holds it

  # One rectangle a scene drew on the canvas. `copy` is its picture as it left
  # it, when one was kept; nil when the canvas itself holds it.
  RhythmCell* {.acyclic.} = ref object
    origin*, stride*, width*, height*: int
    format*: PixelFormat
    drawnPass*: int ## the pass that last ran the scene here
    copy*: Image
    next*: RhythmCell ## a list and not a seq: a seq of these cost over a KB of ESP32 image in hooks

  # The schedule of one scene drawn through a scene node, and the picture it
  # left there (frameos/scene_rhythm.nim).
  SceneRhythm* = ref object
    dueAt*: float         ## monotonic seconds; 0 = due on the next pass
    interval*: float      ## the wait its last due run set (sizes the slack)
    stateKey*: int        ## hash of its state after its last run
    visitPass*: int       ## the pass that last decided for it
    scheduledPass*: int   ## the pass whose run set `dueAt`
    runsThisPass*: bool   ## that pass found it due: it runs in every cell it draws
    copyRefused*: bool    ## the last copy did not fit the budget (logged once)
    cells*: RhythmCell    ## each rectangle it drew
    embedImage*: Image    ## a `<Scene>`'s own picture (the UI draws it as an image)
    embedRefused*: bool   ## its last picture did not fit the largest free block (logged once)
    embedRefusedBytes*: int ## and how big it was: the same again is asked without letting go of anything
    embedProps*: string   ## the props last written into its state, as JSON
    quiet*: bool          ## `<Scene wakes={false}>`: never brings the scene holding it forward
    chromePass*: int      ## a UI with holes: the pass that last drew around them
    chromeDueAt*: float   ## and its own schedule, which its embedded scenes do not move
    chromeInterval*: float
    holePass*: int        ## the pass that last showed it as a hole (a layout's window) ...
    holeOrigin*, holeStride*, holeWidth*, holeHeight*: int ## ... and where on the canvas

  FontStyle* = ref object
    typeface*: Typeface
    name*: string
    size*: float
    color*: Color
    underline*: bool
    strikethrough*: bool
    borderColor*: Color
    borderWidth*: int

  AppRoot* = ref object of RootObj
    nodeId*: NodeId
    nodeName*: string # used mainly for logging and saving assets
    appKeyword*: string # "data/unsplash": the folder saved assets group under
    scene*: FrameScene
    frameConfig*: FrameConfig

  AppExport* = ref object of RootObj
    init*: proc (params: Table[string, Value]): AppRoot
    run*: proc (self: AppRoot, context: ExecutionContext): void
    get*: proc (self: AppRoot, key: string): Value

  # Exported data/functions of a scene: a native one (system/*) or, as
  # ExportedInterpretedScene, one read from scenes.json.
  #
  # Acyclic, by promise: a scene's export holds its graph, its fields and
  # plain procs, never anything that leads back to it. The registry hands
  # these out to whichever thread asks (scenes.nim, under its lock), the
  # first generation is built on the main thread at module init, and a
  # reload's retired generation is let go on the runner's. ORC keeps a
  # cyclic ref's cycle candidates per thread: one parked by the main thread
  # and destroyed by the runner was taken out of the RUNNER's list at the
  # main thread's index, which corrupted both and crashed a Pi Zero with
  # SIGSEGV a second or two after the second settings push from its backend
  # (the hardware bench, 2026-11-24). An acyclic ref is never a candidate.
  ExportedScene* {.acyclic.} = ref object of RootObj
    publicStateFields*: seq[StateField]
    persistedStateKeys*: seq[string]
    ## The state key that holds the scene's refresh interval ("" = the scene
    ## has none and `FrameScene.refreshInterval` is all there is). See
    ## refresh_interval.nim.
    refreshIntervalKey*: string
    refreshIntervalDefault*: float
    ## The field was added by the runtime rather than declared by the scene:
    ## it is only persisted once somebody moves it off the scene's default, so
    ## editing `settings.refreshInterval` keeps working after a redeploy.
    refreshIntervalImplicit*: bool
    runEvent*: proc (self: FrameScene, context: ExecutionContext): void
    render*: proc (self: FrameScene, context: ExecutionContext): Image
    init*: proc (sceneId: SceneId, frameConfig: FrameConfig, logger: Logger, persistedState: JsonNode): FrameScene

  SceneFilesKind* = enum
    ## Where a scene's app files are read again when an interpreter starts:
    ## the parsed scene keeps none of them (docs/esp32-memory.md, "What a
    ## loaded scene keeps").
    sfResident ## in the scene's `apps` (nowhere to read them again)
    sfJson     ## a JSON file at `path`: a scenes.json(.gz), state/uploaded.json
    sfHost     ## the host's text of the scene, by id (sceneFileReader): an ESP32's slot, the preview's payload
    sfSystem   ## the image's own, a system app's (system/apps.nim `systemAppSources`): on an ESP32 its bytecode

  SceneFiles* = object
    kind*: SceneFilesKind
    path*: string

  # Exported data/functions for interpreted scenes, adds some local state that's normally compiled into the scene
  ExportedInterpretedScene* {.acyclic.} = ref object of ExportedScene
    name*: string
    backgroundColor*: Color
    refreshInterval*: float
    nodes*: seq[DiagramNode]
    edges*: seq[DiagramEdge]
    apps*: JsonNode ## its apps without their files, unless `files` is sfResident
    app*: string ## the scene says it is one app (`"app"`, docs/scene-apps.md): its key in `apps`, and no nodes
    files*: SceneFiles ## where its apps' files are
    stateFields*: seq[StateField] # all state fields, including private ones
    customEventOrigins*: Table[string, set[EventOrigin]] ## see FrameScene.customEventOrigins
    eventMap*: JsonNode ## see FrameScene.eventMap
    settingGrants*: JsonNode ## see FrameScene.settingGrants
    refreshFollowsChildren*: bool ## see FrameScene.refreshFollowsChildren
    isLayout*: bool ## `settings.isLayout`: in no scene list (docs/scene-layouts.md)
    isDesktop*: bool ## a layout with `settings.desktop`: the frame page lists it apart
    windowSize*: string ## `settings.windowSize`, "WxH": the size it opens at in a desktop's window
    system*: bool ## a system app's scene (system/apps.nim): its JavaScript runs in the system runtime
    icon*: string ## `settings.icon` as read by scene_icon.nim: one path in 0 0 24 24, "" for none
    category*: string ## `settings.category`, its name ("Photos") as the scene has it, "" for none
    opens*: string ## `settings.opens`, the file types it opens ("pdf") as the scene has it, "" for none
    layoutSceneId*: SceneId ## the layout this install is wrapped in, "" for none
    layoutState*: JsonNode ## its parameters, as a scene node's config
    renderScaleKey*: string ## see FrameScene.renderScaleKey
    renderScaleSetting*: float ## see FrameScene.renderScaleSetting
    fullScreenKey*: string ## see FrameScene.fullScreenKey
    fullScreenSetting*: bool ## see FrameScene.fullScreenSetting
    backgroundColorKey*: string ## see FrameScene.backgroundColorKey

  # Imported node from scenes.json. Acyclic like the export that holds it
  # (ExportedScene, above): an inheritable ref is a cycle candidate unless it
  # says otherwise, and a Pi 5's main thread filed 155 nodes and edges of the
  # scenes it read at boot, which the runner freed at its second reload and
  # took out of its OWN list at the main thread's places: SIGSEGV a quarter
  # second after the bench's second desktop push (2026-11-25, 2026.11.15).
  DiagramNode* {.acyclic.} = ref object of RootObj
    id*: NodeId
    data*: JsonNode
    nodeType*: string

  # Imported edge from scenes.json (acyclic: see DiagramNode): what the graph
  # interpreter is handed of one, its ends. Its `type` and `data` are the
  # editor's, and are not kept.
  DiagramEdge* {.acyclic.} = ref object of RootObj
    id*: NodeId
    source*: NodeId
    sourceHandle*: string
    target*: NodeId
    targetHandle*: string

  # Imported settings from scenes.json
  FrameSceneSettings* = ref object
    backgroundColor*: Color
    refreshInterval*: float
    ## What the scene's JSX is laid out for, over the frame's (render_scale.nim);
    ## 0 or absent = the frame's.
    renderScale*: float
    ## The scene asks its layout for the whole panel, unless a field with role
    ## fullScreen says otherwise (full_screen.nim).
    fullScreen*: bool
    ## Present on the scenes the split-screen drawer generates. The runtime
    ## only asks whether it is there, so the value is skipped, not parsed
    ## (interpreter.nim's parseHook).
    splitScreenLayout*: SplitLayoutMarker
    ## The scene is a layout: it wraps other scenes and is in no scene list.
    isLayout*: bool
    ## The layout is a desktop that runs the frame's scenes in windows
    ## (docs/scene-layouts.md "Windows"): the frame page lists it apart.
    desktop*: bool
    ## "WxH": the size the scene opens at in a desktop's window, over the
    ## desktop's own "Window size" (docs/scene-layouts.md "Windows"). The
    ## runtime only hands it to the desktop (`app.frame.scenes`).
    windowSize*: string
    ## Its icon (docs/scene-icons.md): one SVG path in a 0 0 24 24 box, ""
    ## when it has none or what it has is no icon (scene_icon.nim).
    icon*: string
    ## Its category, by its name ("Photos"), as the scene has it: the runtime
    ## only hands it to a desktop (`app.frame.scenes`).
    category*: string
    ## The file types it opens, their extensions ("pdf", "txt md"), as the
    ## scene has them: the runtime only lists them (`app.frame.scenes`), and
    ## the Files app hands such a file to the scene's public field `file`.
    opens*: string

  SplitLayoutMarker* = object
    present*: bool

  # Imported scene from scenes.json
  FrameSceneInput* = ref object of RootObj
    id*: SceneId
    name*: string
    nodes*: seq[DiagramNode]
    edges*: seq[DiagramEdge]
    apps*: JsonNode
    files*: SceneFiles ## where its apps' files are (sfResident: in `apps`)
    fields*: seq[StateField]
    settings*: FrameSceneSettings
    ## Template provenance the editor/cloud writes ({href, storeSceneId, version}); nil when absent.
    origin*: JsonNode
    ## The scene's custom event declarations ([{name, origins?, …}]); nil when absent.
    customEvents*: JsonNode
    ## The installed copy's event map ([{event, match, as}], docs/events.md
    ## "Event map"), written by the control plane beside the scene; nil when absent.
    eventMap*: JsonNode
    ## The installed copy's layout ({sceneId, state}), docs/scene-layouts.md.
    layout*: JsonNode
    ## A scene that is one app: the key in `apps` of the app it is
    ## (docs/scene-apps.md), and no nodes; "" for a scene of nodes.
    app*: string

  SceneJsKind* = enum
    ## Where a scene's apps run (js_runtime/runtime.nim, ensureSceneJs).
    sjNone,     ## nowhere: its app has not started, or the scene has none
    sjRealm,    ## a context of its own in that runtime (a board with 8 MB or less)
    sjRuntime   ## a QuickJS runtime of its own
    sjSystem    ## a context of its own in the system runtime (a system app's scene, docs/system-apps.md)

  NodeProfile* = object
    ## One node's debug profile while it runs (interpreter.nim, runSceneApp).
    nodeId*: NodeId
    startedAt*: float
    memoryBefore*: tuple[known: bool, bytes: int]
    keyword*: string

  # Runtime state while running the scene (for interpreted frames)
  InterpretedFrameScene* = ref object of FrameScene
    apps*: JsonNode
    app*: AppRoot
      ## The one app a scene is run by: its own (a scene that is one app) or
      ## the graph interpreter (a scene of nodes, whose own apps are modules
      ## of it). The host keeps no node: nil for a scene with nothing in it.
    sceneNodes*: Table[NodeId, FrameScene]                                     # cache of instantiated child scenes
    layoutSceneId*: SceneId
    layoutState*: JsonNode
    layoutFailedFor*: string                                                   # logged once; the scene shows without it
    capturedChild*: FrameScene                                                 # the embedded scene a pointer pressed on, until it lifts
    capturedPointer*: int
    publicStateFields*: seq[StateField]
    js*: QuickJS       ## its context in the programs' runtime (runtime.nim)
    jsReady*: bool
    jsKind*: SceneJsKind ## a realm of its own or a runtime of its own, once its app starts
    jsGeneration*: int ## which programs' runtime `js` and the program's entries are in
    source*: ExportedInterpretedScene ## what it was started from
    ## The scene's app and the place its picture is put, as the node ids
    ## its log lines and its debug profile carry (scene_app.nim; one id for a
    ## scene of nodes), and what the profile calls the first (`named`: its
    ## keyword and its node's type). 0: a scene with nothing in it, which
    ## draws its background.
    appNode*, imageNode*: NodeId
    named*: array[2, string]
    listens*: seq[string] ## what it runs for: `render`, or what the event nodes of a scene of nodes name
    profiles*: seq[NodeProfile]                   # the nodes being profiled (frameConfig.debug)

  # Context passed around during execution of a node/event in a scene
  ExecutionContext* = ref object
    scene*: FrameScene
    image*: Image
    hasImage*: bool
    event*: string
    payload*: JsonNode
    parent*: ExecutionContext
    loopIndex*: int
    loopKey*: string
    nextSleep*: float
    when defined(frameosWasm):
      # This render fetched its one `<img>` picture the worker could not
      # fetch ahead, and how long its pictures took to decode (js_async.nim
      # urlImage).
      urlImageFetched*: bool
      urlImageNs*: int64
    # The scene's background colour, owed to the canvas since the render
    # began and not painted yet (runEventInner): whatever draws first pays it
    # (`paintPendingBackground`), and a first paint that covers every pixel
    # opaquely — an SVG's full-canvas background rect — waives it
    # (`takeOwedBackground`). A fill is a whole pass over the canvas, on an
    # ESP32 tens of milliseconds of PSRAM traffic, for pixels about to be
    # painted over.
    backgroundPending*: bool
    backgroundColor*: Color
    # This render's flow is a single node: whatever its image input paints
    # into the canvas is the whole frame (utils/svg_frames.nim repaints only
    # the damage on an LCD's buffer then).
    wholeFrame*: bool
    # The app whose picture this render is took the canvas to paint itself
    # (`frameos.canvas()`): it fitted each picture it placed there into the
    # panel's range as it placed it, and what it hands back is fitted no
    # further (apps/render/image, which fits a canvas an app decoded into).
    fitByApp*: bool
    # Set while resolving an image input whose consumer will draw the result
    # onto the canvas full-frame: producers may decode straight into
    # `decodeTargetImage` with `decodeTargetScalingMode` (cover/contain/
    # stretch) and return it, skipping a full-size intermediate copy.
    decodeTargetImage*: Image
    decodeTargetScalingMode*: string
    # The node the target is addressed to. The hint travels on the context, so
    # without this it is a broadcast: any producer that happened to run while
    # one was in flight could take a target meant for another:
    # `takeDecodeTarget` hands it only to that node.
    decodeTargetNodeId*: NodeId

  # One choice of a "select" state field. Scenes store these either as a plain
  # string (value doubles as the label) or as {"value": .., "label": ..}; the
  # parseHook in interpreter.nim accepts both.
  StateFieldOption* = object
    value*: string
    label*: string

  # State field definitions. Used in interpreted scenes, and to show the right form to the user
  StateField* = ref object
    name*: string
    label*: string
    fieldType*: string
    value*: JsonNode
    options*: seq[StateFieldOption]
    placeholder*: string
    required*: bool
    secret*: bool
    persist*: string
    access*: string
    showIf*: JsonNode
    ## What the runtime uses the field for. "refreshInterval": this field's
    ## value is the scene's seconds between renders (refresh_interval.nim).
    role*: string
    ## "openAI.apiKey": while the field is empty, the app of a scene that is
    ## one app reads this service key in its place (FrameScene.settingsFields).
    settingsKey*: string

  RunnerThread* = ref object
    frameConfig*: FrameConfig
    logger*: Logger
    scenes*: Table[SceneId, FrameScene]
    currentSceneId*: SceneId
    lastRenderAt*: float
    ## The `colors` block as last parsed (runner.refreshFrameColorSettings).
    frameColorSettingsText*: string
    when not defined(frameosEmbedded) and not defined(frameosWasm):
      sleepFuture*: Option[Future[void]]
    isRendering*: bool = false
    triggerRenderNext*: bool = false
    forceSceneReload*: bool = false
    ## The next render:done is logged even while fast-render logging is
    ## paused: the first render after a boot or a reload is the line the
    ## control planes end a deploy's progress bar on
    ## (docs/deploy-progress-contract.json). Set at start and by `reload`.
    announceNextRender*: bool = false
    ## Ends startMessageLoop at its next pass. The runtime never sets it; a
    ## test that is done with the loop does, instead of letting a generous
    ## `maxIterations` run out at the loop's idle pace (200 ms a pass).
    stopMessageLoop*: bool = false
    ## Ends startRenderLoop after the pass at hand, its sleep cut short, the
    ## same way: a test done with the loop sets it, rather than waiting out
    ## `maxCycles` at the scenes' own pace.
    stopRenderLoop*: bool = false
    ## Native scenes (system/*) initialized since their last "open": the runner
    ## does not fire it for them a second time.
    openedByInit*: seq[SceneId]
    ## The scene event dispatcher (frameos/event_loop.EventLoop, which imports
    ## this module — hence the base type). Made by the runner on first use.
    eventLoop*: RootRef
    controlCodeRender*: AppRoot
    controlCodeData*: AppRoot
    localAccessRender*: AppRoot
    ## The local network access code text (local_access.localAccessPanelText) the last
    ## render was made for, "" for none; the sleep loop repaints when what
    ## should be on the panel stops matching it. Runner thread only.
    localAccessShownFor*: string
    ## Whether that render actually carries the code (drawing it can fail).
    localAccessDrawn*: bool
    # The control QR (where it holds the frame access key) or a cloud link
    # code went onto the panel's copy of the last render, after it was stored:
    # the image sinks answer from the stored render while it is up.
    panelOverlayDrawn*: bool
    # The recording mark went onto the panel's copy of the last render
    # (docs/audio.md "Privacy"): the next pass after nothing hears takes it
    # away. Runner thread only.
    recordingMarkDrawn*: bool
    linkCodeRender*: AppRoot
    linkCodeQrRender*: AppRoot
    linkCodeQrData*: AppRoot
    # data/qr regenerates on every get(); cache the rendered image keyed on
    # the payload so a pending link code costs one QR render, not one per frame.
    linkCodeQrImage*: Image
    linkCodeQrKey*: string

  RunnerControl* = ref object
    start*: proc(firstSceneId: Option[SceneId])

  ConnectionsState* = ref object
    lock*: Lock
    when not defined(frameosEmbedded) and not defined(frameosWasm):
      items*: seq[WebSocket]

  Server* = ref object
    frameConfig*: FrameConfig
    when not defined(frameosEmbedded) and not defined(frameosWasm):
      # esp_http_server handles HTTP on the embedded firmware's C side.
      mummy*: mummy.Server
    httpWorkerThreads*: int
    runner*: RunnerControl
    url*: string
    connectionsState*: ConnectionsState

  FrameOSDriver* = ref object of RootObj
    name*: string

  Scheduler* = ref object
    frameConfig*: FrameConfig
    logger*: Logger

  NetworkStatus* = enum
    idle, connecting, connected, timeout, error

  HotspotStatus* = enum
    disabled, enabled, starting, stopping, error

  Network* = ref object
    status*: NetworkStatus
    hotspotStatus*: HotspotStatus
    hotspotStartedAt*: float

  FrameOS* = ref object
    frameConfig*: FrameConfig
    logger*: Logger
    metricsLogger*: MetricsLogger
    server*: Server
    runner*: RunnerControl
    network*: Network

proc isDesktopOpen*(layout: FrameScene): bool =
  ## A layout with scenes open in windows, read off its state.
  if not layout.isNil and not layout.state.isNil and layout.state.kind == JObject:
    let open = layout.state{"openScenes"}
    result = not open.isNil and open.kind == JArray and open.len > 0

var onDesktop*: proc(): bool {.nimcall, gcsafe, raises: [Exception].}
  ## Set by the interpreter: whether what is drawn now is inside a desktop of
  ## windows, a layout that keeps the scenes it has open (`openScenes`,
  ## docs/scene-layouts.md "Windows"). A built-in scene there is sized like
  ## the desktop's apps, not like the whole panel (the system apps' own unit).
var frameLayoutShown*: proc(): FrameScene {.nimcall, gcsafe, raises: [Exception].}
  ## Set by the interpreter: the layout the frame's scene wears on the run at
  ## hand, nil outside one. On a desktop that is the scene with the focus: the
  ## frame page drawn in a window beside it wears none itself (the one layout
  ## instance goes along with the focus), and asks here for the frame's.
var layoutToWear*: proc(id: string): FrameScene {.nimcall, gcsafe, raises: [Exception].}
  ## Set by the interpreter: a layout the frame holds and does not wear, as it
  ## would be put on, its public fields and what they hold, with nothing of it
  ## started; nil for one that cannot be read. The frame page shows its
  ## settings where it is picked, before it is saved. Any scene the frame
  ## holds comes the same way, as it would start: the scene's form shows the
  ## settings of the one picked in its select.
var builtInScenesStay* {.threadvar.}: bool
  ## Set by a host that runs a frame's scenes side by side (runner.nim, a
  ## windowed single_scene_host): a built-in scene the frame leaves for
  ## another, without going back by itself, stays open as it was, for a
  ## layout's window (docs/scene-layouts.md "Windows"). Unset, leaving it
  ## closes it.
var builtInsAway* {.threadvar.}: seq[string]
  ## The built-in scenes (the switcher, a scene's settings, the frame page)
  ## the focus left for a window beside them without their going back: open
  ## there as they were, their page and edits kept (`away` in their state).
  ## The scene modules keep it, a layout reads it as `app.frame.keptOpen` and
  ## closes a built-in scene's window only once it is gone from here.

proc builtInAway*(id: string, away: bool) =
  ## The scene modules' half of `builtInsAway`.
  let at = builtInsAway.find(id)
  if away and at < 0:
    builtInsAway.add id
  elif not away and at >= 0:
    builtInsAway.delete(at)

var sceneWentBackTo* {.threadvar.}: string
  ## The scene a built-in scene (the switcher, the settings) last went back
  ## to by itself (its Close or Cancel, its own command again, its timeout),
  ## set by the dispatcher (event_loop.nim `builtInScene`, `settingsWindows`);
  ## "" once anything else picks a scene. A layout reads it as
  ## `app.frame.wentBack`: a desktop opens no window again for a scene the
  ## focus only came back to (docs/scene-layouts.md "Windows").
