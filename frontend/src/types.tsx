import { Edge, Node } from 'reactflow'
import type { FrameId } from './utils/frameId'
import type { ScheduledEventName } from './utils/scheduleEvents'
import type { EventOrigin } from './utils/eventsContract.gen'

// Defined in utils/frameId.ts (which has no imports) and re-exported here so
// the SPA's usual `from '../types'` import keeps working.
export type { FrameId }
export type { ScheduledEventName }

export type FrameErrorBehaviorMode = 'safe_mode' | 'show_error_retry' | 'silent_retry'
export type FrameVirtualColorMode = 'rgb' | 'bw' | 'gray4' | 'bwyr' | 'sevencolor' | 'spectra6'
export type FrameEmbeddedFlashSize = '2MB' | '4MB' | '8MB' | '16MB' | '32MB'
export type FrameEmbeddedHardwarePreset =
  | 'custom'
  | 'waveshare_esp32_s3_photopainter'
  | 'waveshare_esp32_s3_epaper_13_3e6'
  | 'gooddisplay_esp32_133c02'
  | 'trmnl_og'
  | 'trmnl_bwry'
  | 'trmnl_og_diy_kit'
  | 'trmnl_4in26_diy_kit'
  | 'xteink_x4'
  | 'xteink_x4_pro'
  | 'picpak'
  | 'esp32_c3_042_oled'
  | 'seeed_sensecap_indicator_d1'
  | 'sunton_esp32_8048s070'
  | 'elecrow_crowpanel_advance_7'
  | 'elecrow_crowpanel_advance_2in8'
  | 'guition_esp32_4848s040'
  | 'waveshare_esp32_s3_touch_amoled_1_75'
  | 'waveshare_esp32_s3_touch_amoled_2_06'
  | 'waveshare_esp32_s3_rlcd_4_2'
  | 'elecrow_crowpanel_watch_2in01'
  | 'elecrow_crowpanel_rotary_1in46'
  | 'espressif_esp_mosaico'
  | 'seeed_reterminal_sticky'
  | 'seeed_reterminal_e1001'
  | 'seeed_reterminal_e1002'
  | 'seeed_reterminal_e1003'
  | 'seeed_reterminal_e1004'
  | 'seeed_xiao_ee02'
  | 'seeed_xiao_ee03'
  | 'seeed_xiao_ee04'
  | 'seeed_xiao_ee05'
  | 'seeed_xiao_epaper_7in5'
  | 'elecrow_crowpanel_5in79'
  | 'elecrow_crowpanel_epd_4in2'
  | 'pimoroni_inky_frame_4'
  | 'pimoroni_inky_frame_5_7'
  | 'pimoroni_inky_frame_7_3'
  | 'pimoroni_inky_frame_7_3_pico2'
  | 'pimoroni_inky_frame_7_3_spectra'

export interface FrameErrorBehavior {
  mode?: FrameErrorBehaviorMode
  retry_seconds?: number
  silent_retry_seconds?: number
  silent_retry_forever?: boolean
  silent_window_minutes?: number
  show_error_retry_seconds?: number
}

/** One store scene's slice of a cloud assignment push: the version that
 * produced the bytes and the checksum of just that scene's runtime scenes
 * (cloud/apps/auth-web/src/lib/frames.ts buildScenesPayloadForFrame). */
export interface CloudSceneDeployState {
  version?: number | null
  checksum?: string
}

/** Which store-scene assignment a hydrated runtime scene came from. */
export interface CloudSceneSource {
  scene_id: string
  scene_version?: number | null
  /** The version the frame was last sent — the pin, or what "latest" meant at
   * that push. The workspace shows THIS version's content. */
  held_version?: number | null
  /** Set when the store has a newer version the account can install. */
  update_version?: number | null
  /** Service-key groups the assigned version's apps declare (a request):
   * `unsplash`, `openAI`, … Names only. */
  declared_settings_groups?: string[]
  /** The groups the owner allowed this scene on this frame: what the device
   * is served. Always a subset of declared. */
  granted_settings_groups?: string[]
}

export interface ScenePreviewInfo {
  /** The previewed scene's RUNTIME id (null when the push named none). */
  scene_id: string | null
  name: string
  /** Who pushed it: the editor, the voice chat, or the Scene store scene on
   * the frame (`panel`, docs/scene-store.md). */
  source: 'editor' | 'voice' | 'panel'
  at: string
}

/**
 * The processor speed (the contract's `cpu_mode`). On an ESP32 the chip's
 * clock: auto is 240 MHz on an LCD or touch panel, else 160. On a Pi/Linux
 * frame the kernel's CPU governor: auto is ondemand, battery powersave,
 * performance performance.
 */
export type CpuMode = 'auto' | 'battery' | 'performance'
/** The sounds of a tap and a press (docs/cloud-frames-contract.json `click_sounds`). More modes may join. */
export type ClickSounds = 'silent' | 'normal'

/** The 7.5" B's quick black-and-white refresh on an ESP32 (the contract's `partial_refresh`, utils/partialRefresh.ts). */
export type PartialRefresh = 'auto' | 'type1' | 'type2' | 'type3' | 'off'

/** Where each kind of sound goes (the contract's `sound_route`, docs/audio.md "Where sounds go"):
 * an output id from the frame's `soundOutputs`, "" or absent the automatic one. Linux only. */
export interface SoundRoute {
  media?: string
  feedback?: string
  /** Where sound comes from (docs/audio.md "Inputs"): an input id from `soundInputs` for a scene's recording and the voice chat. */
  record?: string
  voice?: string
}

/** One output a frame can sound through (`hardware.soundOutputs`, docs/audio.md "Outputs"). */
export interface SoundOutput {
  /** Stable: `buzzer`, `speaker`, a Pi's `alsa:<card id>`, later `bt:<address>`. */
  id: string
  /** buzzer, speaker, hdmi, headphones, i2s, usb, bluetooth, android, browser; more may join. */
  kind: string
  /** What a person reads ("HDMI 1", "Headphone jack", a card's own name). */
  name: string
  /** Whether it can be heard now (a monitor on that HDMI port, the card plugged in). */
  present: boolean
  /** Where media / signals go now. */
  media?: boolean
  feedback?: boolean
}

/** One input a frame can hear through (`hardware.soundInputs`, docs/audio.md "Inputs"). */
export interface SoundInput {
  /** Stable: an ESP32's `pdm` or `codec`, a Pi's `alsa:<card id>`. */
  id: string
  /** pdm, codec, usb, i2s, bluetooth, android; more may join. */
  kind: string
  /** What a person reads ("USB microphone", a card's own name). */
  name: string
  /** Whether it can hear now (the microphone plugged in). */
  present: boolean
  /** What a recording / the voice chat hears now. */
  record?: boolean
  voice?: boolean
}

/** Where an ESP32's scenes run (the contract's `render_mode`, docs/server-rendering.md):
 * on the frame's own runtime, or on its control plane, which hands it the finished picture. */
export type RenderMode = 'local' | 'remote'

export interface FrameType {
  id: FrameId
  project_id: number
  name: string
  mode?: 'rpios' | 'buildroot' | 'embedded'
  /** Which control plane manages this frame. Cloud-managed frames are
   * interpreted-only: no SSH, no compiled scenes, no shell-flagged apps. */
  managed_by?: 'backend' | 'cloud'
  /** Cloud-managed frames: which service-settings groups ("unsplash",
   * "openAI", …) this frame's assigned scenes declare. Group NAMES only —
   * the keys themselves only ever travel over the device's own authenticated
   * pull (cloud/docs/cloud-frames.md, "Service settings"). */
  service_setting_groups?: string[]
  /** Cloud-managed frames: whether the frame's link still holds
   * `settings:services`, i.e. whether those keys are actually delivered. The
   * owner toggles it per frame; absent means "not reported" (hub broadcasts
   * that do not carry the link), never "off". */
  service_settings_enabled?: boolean
  /** Cloud-managed frames: whether the frame's link holds `telemetry:logs`
   * (and `telemetry:metrics`), i.e. whether the device ships logs and metrics
   * to the cloud at all. Frames enrolled before 2026-08-03 were never granted
   * it; the owner toggles it per frame. Absent means "not reported", never
   * "off". */
  telemetry_enabled?: boolean
  /** The hardware object the device reported at cloud enrollment and on every
   * hub hello (frames.hardware jsonb on the cloud; absent on backend-managed
   * frames). `platform` drives the device-profile capability gating in
   * workspaceSurfaces.ts: an "esp32" frame implements only a subset of the
   * management verbs (docs/cloud-frames.md). Everything past `color` arrived
   * with 2026.8 firmware (fos_cloud.c add_hardware_json) — older devices
   * report only the first six fields, so all of it stays optional. */
  hardware?: {
    /** What the frame has now, changed on its own screen or not (docs/scene-settings.md
     * "What a control plane learns"): the cloud's settings mirror follows them. */
    rotate?: number
    renderScale?: number
    platform?: string | null
    /** Linux/Pi frames only: the Buildroot platform key of the board the
     * device detected itself to be (`raspberry-pi-5` / `raspberry-pi-64` /
     * `raspberry-pi-32`), i.e. which SD image it runs. Absent on boards
     * FrameOS publishes no image for and on firmware older than 2026.8 —
     * `platform` above is the deployment MODE ("buildroot"), never a board. */
    board?: string | null
    device?: string | null
    panel?: string | null
    width?: number | null
    height?: number | null
    color?: string | null
    /** ESP32 only: the `set hardware` bundle the board was provisioned with
     * (`seeed_reterminal_e1004`, …); absent on a custom build. */
    hardwarePreset?: string | null
    /** The GPIO button map the device runs with (pin and label, never a
     * role), from 2026.10.7 firmware and the Linux runtime of the same
     * release. Absent on older firmware; `[]` is a frame with no buttons. */
    gpioButtons?: { pin: number; label: string }[] | null
    /** The frame's event map the device runs with (its board preset's, or
     * the last one pushed; docs/events.md "Event map"), from 2026.10.20
     * firmware and the Linux runtime of the same release. Absent on older
     * firmware; `[]` is a frame with no button actions. */
    eventMap?: EventMapRule[] | null
    /** ESP32 only: the buzzer a button press chirps, -1 = none (2026.10.12+). */
    buzzerPin?: number | null
    /** ESP32 only: the pitch of that tone in Hz (2026.10.12+). */
    buzzerToneHz?: number | null
    /** ESP32 only: the PDM microphone's clock, data and power GPIO, -1 = none (2026.10.20+). */
    micClkPin?: number | null
    micDataPin?: number | null
    micPwrPin?: number | null
    /** ESP32 only: the board has a PDM microphone the voice key's hold opens
     * (docs/voice-chat.md), and whether voice chat is on (2026.10.20+). */
    microphone?: boolean | null
    voiceChat?: boolean | null
    touchBeep?: boolean | null
    /** ESP32 only: the moon over a sleeping frame's picture (`sleep_mark`, 2026.12.3+). */
    sleepMark?: boolean | null
    /** ESP32 only: the sounds of a tap and a press (`click_sounds`, 2026.11.15+). */
    clickSounds?: ClickSounds | null
    /** ESP32 only: the board makes sounds (a buzzer, a speaker, an LED that follows them), 2026.11.15+. */
    sounds?: boolean | null
    /** The frame's volume (0..100) and mute, which every sound obeys (docs/audio.md), 2026.12.7+. */
    volume?: number | null
    muted?: boolean | null
    /** What the frame can sound through and where each kind of sound goes now (docs/audio.md "Outputs"), 2026.12.7+. */
    soundOutputs?: SoundOutput[] | null
    /** Linux only: where each kind of sound was chosen to go (`sound_route`), 2026.12.7+. */
    soundRoute?: SoundRoute | null
    /** What the frame can hear through and what each use hears now (docs/audio.md "Inputs"), Linux 2026.12.7+. */
    soundInputs?: SoundInput[] | null
    /** The microphone's switch and its gain in dB (`microphone_off`, `input_gain`), 2026.12.7+. */
    microphoneOff?: boolean | null
    inputGain?: number | null
    /** ESP32 only: the board has an accelerometer (docs/accelerometer.md). */
    imu?: boolean | null
    /** ESP32 only: auto-rotate, the picture turned upright as the frame is turned (`auto_rotate`, 2026.11.17+). */
    autoRotate?: boolean | null
    /** The experimental e-paper waveform picked (`epaper_waveform`, docs/epaper-waveforms.md, 2026.12.6+). */
    epaperWaveform?: string | null
    /** That waveform's options as the frame holds them, `name=value` pairs as text (`epaper_waveform_options`). */
    epaperWaveformOptions?: string | null
    /**
     * The processor speed setting (`cpu_mode`) and the clock it gave, in MHz:
     * an ESP32's chip clock (2026.11.7+), a Linux frame's CPU at the report
     * under its kernel governor (2026.11.15+; on `auto` it moves with the load).
     */
    cpuMode?: CpuMode | null
    cpuMhz?: number | null
    /** Linux only: the CPU frequency governor running (`ondemand`, `powersave`, `performance`, …), 2026.11.15+. */
    cpuGovernor?: string | null
    /** ESP32 only: where its scenes run now (`render_mode`, 2026.11.7+); a board
     * without a runtime of its own (`localRenderSupported: false`) is always remote. */
    renderMode?: RenderMode | null
    localRenderSupported?: boolean | null
    /** ESP32 only: the status LED that follows the buzzer's notes (fos_led.c),
     * -1 = none, and how it is lit (2026.10.20+). */
    ledPin?: number | null
    ledType?: 'gpio' | 'gpio_inverted' | 'ws2812' | null
    /** ESP32 only: the I2C chips that answered at boot (fos_i2c.c) — a
     * real-time clock, a battery charger (its word on USB power rides the
     * metrics), a climate sensor — and whether the SD card mounted. */
    rtc?: boolean | null
    charger?: boolean | null
    climateSensor?: boolean | null
    /** A fuel gauge reads the cell (the reTerminal Sticky's BQ27220). */
    gauge?: boolean | null
    /** A touch panel answered at boot: fingers reach scenes as pointer events. */
    touch?: boolean | null
    /** The buzzer's notes play on a codec speaker (the Waveshare boards' ES8311). */
    speaker?: boolean | null
    sdCard?: boolean | null
    mac?: string | null
    /** ESP32 only: the panel's packed format (fos_pixel_format_t: 1 black and
     * white, 4 and 8 greys, ...). A grey panel draws in a luma or 4-bit canvas,
     * any other in RGB565. */
    pixelFormat?: number | null
    /** major*100 + minor, as esp_chip_info reports it */
    chipRevision?: number | null
    chipCores?: number | null
    memory?: {
      internalHeapBytes?: number | null
      psramBytes?: number | null
    } | null
    /** Partition-map byte counts, mirroring the USB console's status JSON. */
    storage?: {
      flashBytes?: number | null
      nvsBytes?: number | null
      otadataBytes?: number | null
      phyBytes?: number | null
      factorySlotBytes?: number | null
      otaSlots?: number | null
      otaSlotBytes?: number | null
      otaBytes?: number | null
      stateBytes?: number | null
      /** ESP32: what the state partition holds right now (see `frameSceneStorage`). */
      stateTotalBytes?: number | null
      stateUsedBytes?: number | null
      scenesBytes?: number | null
      sceneCount?: number | null
      /** ESP32: each scene's footprint on the state partition, by scene id. */
      sceneBytes?: Record<string, number> | null
    } | null
    ota?: {
      supported?: boolean | null
      slotBytes?: number | null
    } | null
    sd?: {
      enabled?: boolean | null
      mounted?: boolean | null
      capacityBytes?: number | null
    } | null
  } | null
  /** Cloud only: the firmware version the device itself reports, refreshed on
   * every hub hello/state. Compare against the latest published release
   * (GET /api/frames/firmware, whose `release` keeps its "v" prefix). */
  frameos_version?: string | null
  /** Cloud only: bumped whenever the hub hears from the device. */
  last_seen_at?: string | null
  /** Cloud only, deep-sleeping (battery) ESP32 frames: the device's own
   * forecast from just before it went to sleep — when it redials next, when
   * the panel refreshes next (later than the wake when the wake is only a
   * command check-in), and why it sleeps. Cleared by the hub on connect;
   * null on firmware without the `sleep` message, in which case
   * frameCheckin() estimates from the power settings. */
  next_wake_at?: string | null
  next_render_at?: string | null
  sleep_reason?: 'battery' | 'always' | 'battery_critical' | 'checkin' | string | null
  /** The device's last firmware-update log line (the ESP32's `ota:<plane>`,
   * the Pi's `cloud:upgrade`), folded into the row in one vocabulary while
   * an update runs (downloading, progress "<written>/<total>", verified,
   * error <why>, …) — by the hub on the cloud, by models/log.py on the
   * backend. The boot that follows a verified install, or reports a version
   * the row did not know, folds it into `done` with the version now running
   * (frameFirmwareUpdateOutcome); see frameFirmwareUpdateProgress(). */
  firmware_update?: FrameFirmwareUpdate | null
  /**
   * How far the deploy / update / restart in flight has come (or the last
   * one), from the click to the first render on the new code — one record in
   * the vocabulary of docs/deploy-progress-contract.json, kept by both
   * control planes. frameDeployProgress (decorators/frame.tsx) draws the bar.
   */
  deploy_progress?: FrameDeployProgress | null
  /** The contract verbs still queued for the device (pending or
   * sent-but-unacked, unexpired), as the list and detail routes of both
   * control planes report them. What lets the frames list say "upgrade
   * queued" instead of offering the same notify_update_available a second
   * time to a sleeping frame. */
  pending_command_types?: string[]
  frame_host: string
  frame_port: number
  frame_access_key: string
  frame_access: string
  frame_admin_auth?: {
    enabled?: boolean
    user?: string
    pass?: string
  }
  https_proxy?: {
    enable?: boolean
    port?: number
    expose_only_port?: boolean
    certs?: {
      server?: string
      server_key?: string
      client_ca?: string
    }
    server_cert_not_valid_after?: string
    client_ca_cert_not_valid_after?: string
  }
  ssh_user?: string
  ssh_pass?: string
  ssh_port: number
  ssh_keys?: string[]
  server_host?: string
  server_port: number
  /** "http" | "https": how the frame reaches the backend. Stated, never derived from the port. */
  server_scheme?: 'http' | 'https'
  server_api_key?: string
  server_send_logs?: boolean
  status: string
  archived?: boolean
  version?: string
  width?: number
  height?: number
  device?: string
  timezone?: string
  timezone_updater?: {
    enabled?: boolean
    hour?: number
    url?: string
  } | null
  device_config?: {
    vcom?: number | string
    partial?: boolean
    partialMaxAreaPercent?: number
    partialMaxRefreshesBeforeFull?: number
    uploadUrl?: string
    uploadHeaders?: { name: string; value: string }[]
    /** A Samsung EMDX display on the network (frameos/src/drivers/samsungEmdx). */
    emdxHost?: string
    emdxPin?: string
    emdxMac?: string
    emdxServePort?: number
    /** An ESP32 USB disk board's EMDX (`samsung.em32dx_usb*`, `samsung.em32dx_net*`;
     * docs/usb-disk.md "The display on the network"): its network standby, set
     * by the board at each connection (`off`, `on` or `keep`; unset = `off`).
     * The board reads it at emdxHost with emdxPin, as the Pi driver does. */
    emdxStandby?: string
    /** A virtual frame on an EMDX: how long a picture waits for a display that
     * does not take it (minutes; unset = a day). */
    emdxWaitMinutes?: number
    /** The USB disk (device `usb.disk`, `samsung.em32dx_usb*`; docs/usb-disk.md): the
     * folder on the stick (unset or "" = the device's own, "/" = the root), the file
     * name without its extension (`{n}` = the picture's number; unset = frameos-{n})
     * and how long the stick is unplugged between pictures (ms, 0 = no replug;
     * unset = 1500), the display's inks (`rgb` or `spectra6`, unset = the
     * device's: docs/usb-disk.md "Colors"). The picture's size is the frame's
     * width and height, the display's own shape. */
    usbFolder?: string
    usbFile?: string
    usbReplugMs?: number
    usbInks?: string
    psramMB?: number
    /** ESP32 power management, backend-managed frames.
     *
     * The cloud pushes these as top-level `set_settings` keys (see
     * deep_sleep/battery_pin/… below); a backend-managed board reads them
     * from here — provisioned over the USB console and re-sent on every
     * settings poll (embedded_frame_settings in
     * backend/app/api/embedded_device.py). Both spellings appear in the wild:
     * the workspace writes camelCase, USB-console provisioning writes
     * snake_case, and the backend reads either. */
    deepSleep?: boolean
    deep_sleep?: boolean
    deepSleepOnBattery?: boolean
    deep_sleep_on_battery?: boolean
    wakeCheckSeconds?: number
    wake_check_seconds?: number
    awakeAfterInputSeconds?: number
    awake_after_input_seconds?: number
    /** ESP32: the moon over the picture while deep asleep, where the panel draws one (utils/sleepMark.ts). Default on. */
    sleepMark?: boolean
    sleep_mark?: boolean
    /** ESP32: the glass's brightness in percent and its dim after idle (2026.11.16, docs/cloud-frames-contract.json). */
    brightness?: number
    dimAfterSeconds?: number
    dim_after_seconds?: number
    dimBrightness?: number
    dim_brightness?: number
    /** ESP32: while dimmed, drawn at most once every this many seconds, on the clock (2026.12.8); 0 = as the scene asks. */
    dimRenderSeconds?: number
    dim_render_seconds?: number
    batteryPin?: number
    battery_pin?: number
    batteryDivider?: number
    battery_divider?: number
    /** GPIO held high to switch the battery divider on while sampling; -1 = none. */
    batteryEnablePin?: number
    battery_enable_pin?: number
    /** GPIO of the buzzer a button press chirps; -1 = none / silent. */
    buzzerPin?: number
    buzzer_pin?: number
    /** Pitch of that tone in Hz (default 2000 on the device). */
    buzzerToneHz?: number
    buzzer_tone_hz?: number
    /** The PDM microphone's clock, data and power GPIO (docs/voice-chat.md); -1 = none, unset = the board's own. */
    micClkPin?: number
    mic_clk_pin?: number
    micDataPin?: number
    mic_data_pin?: number
    micPwrPin?: number
    mic_pwr_pin?: number
    /** Voice chat: holding the voice key opens the microphone (docs/voice-chat.md). Default on. */
    voiceChat?: boolean
    voice_chat?: boolean
    touchBeep?: boolean
    touch_beep?: boolean
    /** The sounds of a tap and a press: silent, or the buzzer's own (default). */
    clickSounds?: ClickSounds
    click_sounds?: ClickSounds
    /** Auto-rotate: the picture turned upright as the frame is turned, by its accelerometer. Default off. */
    autoRotate?: boolean
    auto_rotate?: boolean
    /** The frame's volume in percent and its mute (docs/audio.md "One volume, one mute"):
     * a Pi's frame.json deviceConfig and an ESP32's settings poll. Unset = 100 and not muted. */
    volume?: number
    muted?: boolean
    /** Linux: where each kind of sound goes (frame.json deviceConfig.soundRoute); unset = automatic. */
    soundRoute?: SoundRoute
    sound_route?: SoundRoute
    /** Every microphone off, and the dB added to what one hears (docs/audio.md "Inputs"):
     * a Pi's frame.json deviceConfig and an ESP32's settings poll. Unset = on, 0 dB. */
    microphoneOff?: boolean
    microphone_off?: boolean
    inputGain?: number
    input_gain?: number
    /** ESP32: the 7.5" B's quick black-and-white refresh; unset = auto. A Pi's is `partial`. */
    partialRefresh?: PartialRefresh
    partial_refresh?: PartialRefresh
    /** ESP32: the chip's clock (main.c, at boot); unset = auto. */
    cpuMode?: CpuMode
    cpu_mode?: CpuMode
    /** The experimental e-paper waveform (docs/epaper-waveforms.md), a Pi's and
     * an ESP32's, taken by the panel driver at init; unset = stock. */
    epaperWaveform?: string
    epaper_waveform?: string
    /** That waveform's options: text the frame alone reads, `name=value` pairs a
     * space apart, at most 128 characters; unset or "" = the waveform's own. */
    epaperWaveformOptions?: string
    epaper_waveform_options?: string
    /** What the voice chat may do (docs/voice-chat.md "What the voice chat may
     * do"): the backend's spelling of the three switches; plane-side, never
     * polled by the device. Unset = the default (settings and installed
     * scenes on, new scenes off). The cloud keeps `voice_permissions`. */
    voiceChangeSettings?: boolean
    voice_change_settings?: boolean
    voiceUseScenes?: boolean
    voice_use_scenes?: boolean
    voiceCreateScenes?: boolean
    voice_create_scenes?: boolean
    voiceUseAlbums?: boolean
    voice_use_albums?: boolean
    /** The status LED that follows the buzzer's notes (fos_led.c); -1 = none, unset = the board's own. */
    ledPin?: number
    led_pin?: number
    /** How that LED is lit: gpio (high; the reTerminal E1004), gpio_inverted (low; the E1001/E1002), ws2812 (one pixel). */
    ledType?: 'gpio' | 'gpio_inverted' | 'ws2812'
    led_type?: 'gpio' | 'gpio_inverted' | 'ws2812'
    /** Where the scenes run (docs/server-rendering.md): `remote` hands them to
     * the backend, which renders each picture. The other spellings are old
     * aliases the backend still reads (embedded_render_mode_for_frame). */
    renderMode?: 'local' | 'remote' | 'on_device' | 'thin_client' | 'backend'
    render_mode?: 'local' | 'remote' | 'on_device' | 'thin_client' | 'backend'
    hardwarePreset?: FrameEmbeddedHardwarePreset
    /** Virtual frames only: how the backend quantizes the rendered image.
     * Mirrors VIRTUAL_COLOR_MODES in backend/app/api/virtual_frame.py. */
    colorMode?: FrameVirtualColorMode
    // View-only credential for the virtual image/page URLs
    viewToken?: string
    pins?: {
      rst?: number
      dc?: number
      cs?: number
      cs2?: number
      busy?: number
      sck?: number
      sclk?: number
      mosi?: number
      pwr?: number
      // Pimoroni Inky Frame extras: BUSY and the front buttons live behind a
      // shift register; consumed by the pico firmware only.
      sr_clock?: number
      sr_latch?: number
      sr_data?: number
      busy_bit?: number
      hold_vsys?: number
    }
    sdCardAssets?: {
      enabled?: boolean
      preset?:
        | 'custom'
        | 'waveshare_esp32_s3_photopainter'
        | 'waveshare_esp32_s3_epaper_13_3e6'
        | 'gooddisplay_esp32_133c02'
        | 'seeed_reterminal_e1001'
        | 'seeed_reterminal_e1002'
        | 'seeed_reterminal_e1003'
        | 'seeed_reterminal_e1004'
        | 'seeed_reterminal_sticky'
        | 'sunton_esp32_8048s070'
        | 'waveshare_esp32_s3_touch_amoled_1_75'
        | 'waveshare_esp32_s3_touch_amoled_2_06'
        | 'waveshare_esp32_s3_rlcd_4_2'
        | 'elecrow_crowpanel_5in79'
        | 'elecrow_crowpanel_advance_2in8'
        | 'elecrow_crowpanel_epd_4in2'
        | 'xteink_x4_pro'
      pins?: {
        cs?: number
        sck?: number
        miso?: number
        mosi?: number
        /** The slot's power switch and card-detect contact (the reTerminal
         * E-series: 16 and 15); -1 or unset = not wired. */
        pwr?: number
        det?: number
      }
      maxFrequencyKHz?: number
      mountPath?: string
    }
  }
  color?: string
  metrics_interval: number
  max_http_response_bytes?: number
  scaling_mode: string
  /** What a UI from a .tsx/.jsx app is laid out for (utils/renderScale.ts); 0 or unset = automatic. */
  render_scale?: number
  /** The frame page behind the gear of the settings on the frame's own screen
   * (docs/scene-settings.md "The frame page"); unset = on. */
  frame_settings_on_screen?: boolean
  rotate?: number
  /** ESP32 power management (cloud set_settings mirror, frames.settings). */
  deep_sleep?: boolean
  deep_sleep_on_battery?: boolean
  wake_check_seconds?: number
  awake_after_input_seconds?: number
  /** ESP32: the moon over the picture while deep asleep (`sleep_mark`, 2026.12.3+); unset = on. */
  sleep_mark?: boolean
  /** ESP32: the glass's brightness in percent, and its dim after idle (`dim_after_seconds`, 0 = never). */
  brightness?: number
  dim_after_seconds?: number
  dim_brightness?: number
  /** ESP32: while dimmed, drawn at most once every this many seconds, on the clock (`dim_render_seconds`, 2026.12.8+); 0 = as the scene asks. */
  dim_render_seconds?: number
  /** ESP32: the 7.5" B's quick black-and-white refresh (`partial_refresh`, 2026.12.10+); unset = auto. */
  partial_refresh?: PartialRefresh
  battery_pin?: number
  battery_divider?: number
  battery_enable_pin?: number
  /** ESP32: the buzzer a button press chirps; -1 = silent. */
  buzzer_pin?: number
  /** ESP32: pitch of the button beep in Hz. */
  buzzer_tone_hz?: number
  /** ESP32: voice chat, the microphone switch of the voice key's hold (docs/voice-chat.md). */
  voice_chat?: boolean
  touch_beep?: boolean
  /** ESP32: the sounds of a tap and a press (`click_sounds`); unset = normal. */
  click_sounds?: ClickSounds
  /** ESP32: auto-rotate by the accelerometer (`auto_rotate`); unset = off. */
  auto_rotate?: boolean
  /** ESP32 USB disk (`hardware.panel` USB_DISK, docs/usb-disk.md, 2026.12.2+): the
   * folder on the stick ("" or "/" = the root), the file name without its extension
   * (`{n}` = the picture's number), how long the stick is unplugged between
   * pictures (ms, 0 = no replug), and the picture's size (0 = 1920x1080; a restart). */
  usb_folder?: string
  usb_file?: string
  usb_replug_ms?: number
  /** The display's inks: `rgb` (any color) or `spectra6`, which the picture is dithered to. */
  usb_inks?: string
  usb_width?: number
  usb_height?: number
  /** ESP32 USB disk: how the pictures go, `usb` (the stick) or `network` (a
   * Samsung EMDX at emdx_host; docs/usb-disk.md "The display on the network"),
   * a restart. The EMDX's address, its MDC PIN (never reported back) and the
   * network standby the board sets (`keep`, `off`, `on`). */
  picture_via?: string
  emdx_host?: string
  emdx_pin?: string
  emdx_standby?: string
  /** ESP32: the chip's clock, 160 MHz (battery) or 240 (performance); unset = auto. */
  cpu_mode?: CpuMode
  /** The frame's volume in percent and its mute (docs/audio.md), both profiles (2026.12.7+); unset = 100, not muted. */
  volume?: number
  muted?: boolean
  /** Linux: where each kind of sound goes (`sound_route`, 2026.12.7+); unset = automatic. */
  sound_route?: SoundRoute
  /** Every microphone off, no voice chat and no recording (docs/audio.md "Inputs"), both profiles (2026.12.7+). */
  microphone_off?: boolean
  /** dB added to what the microphone hears, -12 to 24 (2026.12.7+); unset = 0. */
  input_gain?: number
  /** The experimental e-paper waveform (docs/epaper-waveforms.md); unset = stock. */
  epaper_waveform?: string
  /** That waveform's options as text (`name=value` pairs); unset or "" = the waveform's own. */
  epaper_waveform_options?: string
  /** ESP32: where its scenes run (docs/server-rendering.md); unset = on the frame. */
  render_mode?: RenderMode
  /** ESP32: the PDM microphone's clock, data and power GPIO; -1 = none. */
  mic_clk_pin?: number
  mic_data_pin?: number
  mic_pwr_pin?: number
  /** ESP32: the status LED that follows the buzzer's notes; -1 = none, and how it is lit. */
  led_pin?: number
  led_type?: 'gpio' | 'gpio_inverted' | 'ws2812'
  flip?: 'horizontal' | 'vertical' | 'both' | ''
  scenes?: FrameScene[]
  /** How many of the frame's scenes carry Nim that nothing runs since FrameOS 2026.12.0 (sceneCarriesNim). */
  nim_scene_count?: number
  debug?: boolean
  last_log_at?: string
  log_to_file?: string
  assets_path?: string
  save_assets?: boolean | Record<string, boolean>
  upload_fonts?: string
  /** Backend only: the SSH server key pinned on the first connect ("<type> <base64>"),
   * and its SHA256 fingerprint. Null until the first SSH connection records it. */
  ssh_host_key?: string | null
  ssh_host_key_fingerprint?: string | null
  /** Backend only: the frame as it was last deployed, minus its secrets
   * (each replaced by an HMAC fingerprint under `secret_fingerprints`). */
  last_successful_deploy?: Record<string, any>
  last_successful_deploy_at?: string
  /** Backend only: {settingsGroup: hmac} of the service keys frame.json
   * would ship right now. The deploy baseline carries the same map from
   * deploy time, so the diff says "keys changed since the last deploy"
   * without either side holding a value. */
  settings_fingerprints?: Record<string, string>
  /** Backend only: fingerprints of the row's CURRENT secrets, keyed by dotted
   * path (`ssh_pass`, `agent.agentSharedSecret`, ...). Compared with the ones
   * in last_successful_deploy to tell an unchanged secret from a rotated one
   * (utils/frameSecrets.ts). */
  secret_fingerprints?: Record<string, string>
  active_scene_id?: string
  /** The scene the frame shows for now without holding it in its saved list:
   * the editor's "Preview on frame" (docs/scene-previews.md), the voice
   * chat's picture (docs/voice-chat.md `show_image`) or a store scene
   * previewed from the Scene store scene on the frame (docs/scene-store.md). Both planes report the
   * newest scene push when it was a preview; null once a push of the saved
   * list is newer. The scene list draws it as a preview row. */
  scene_preview?: ScenePreviewInfo | null
  /** Cloud only: the device-reported state the hub mirrors onto the frame row (e.g. active_scene). */
  last_state?: Record<string, any>
  /** Cloud only: the checksum of the scene payload the CONTROL PLANE has
   * assigned, and the one the DEVICE last acknowledged applying. Equal means
   * in sync; a device that never acked one has never had a scene delivered,
   * which is the cloud's notion of "not deployed yet" (there is no
   * last_successful_deploy_at on this control plane). */
  assigned_checksum?: string | null
  scenes_checksum?: string | null
  /** Cloud only: per-STORE-scene deploy ledger ({storeSceneId: {version,
   * checksum}}). assigned_scene_state describes the last assignment push;
   * deployed_scene_state is the hub's copy of it from the moment the device
   * acked the matching set checksum. Null/absent on frames that predate the
   * ledger — per-scene sync state then falls back to all-or-nothing. */
  assigned_scene_state?: Record<string, CloudSceneDeployState> | null
  deployed_scene_state?: Record<string, CloudSceneDeployState> | null
  /** Cloud only, client-side: which store scene each hydrated RUNTIME scene
   * came from, recorded while fetching scenes.json per assignment
   * (framesModel.hydrateCloudFrameScenes). Keyed by runtime scene id. */
  cloud_scene_sources?: Record<string, CloudSceneSource>
  /** Cloud only: the newest metrics sample the device sent. Read for the
   * memory advisory (utils/frameMemory.ts) — an embedded frame can render
   * fine while having too little internal RAM left to open its TLS link. */
  last_metrics?: Record<string, any>
  reboot?: {
    enabled?: 'true' | 'false'
    crontab?: string
    type?: 'frameos' | 'raspberry'
  }
  control_code?: {
    enabled?: 'true' | 'false'
    position?: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right' | 'center'
    size?: string
    padding?: string
    offsetX?: string
    offsetY?: string
    qrCodeColor?: string
    backgroundColor?: string
  }
  schedule?: FrameSchedule
  /** Cloud frames: what the voice chat may do (docs/voice-chat.md "What the
   * voice chat may do"), the owner's three switches with the defaults filled
   * in, from GET /api/frames/{id}; saved through POST .../voice/permissions,
   * its own route like the schedule. Backend frames keep the same three in
   * device_config (voiceChangeSettings, voiceUseScenes, voiceCreateScenes, voiceUseAlbums). */
  voice_permissions?: { change_settings: boolean; use_scenes: boolean; create_scenes: boolean; use_albums: boolean }
  gpio_buttons?: GPIOButton[]
  /** The frame's event map (docs/events.md "Event map"): what its buttons do
   * whatever scene shows, "Button actions" in Settings. Undefined: never set
   * (a cloud frame runs its board preset's, `hardware.eventMap`). */
  event_map?: EventMapRule[]
  input_settings?: InputSettings
  /** Cloud frames: whether scenes may reach private/local addresses. Read-only
   * here: it changes on the device (a code shown on the panel to turn it on)
   * and the cloud mirrors it. null/absent: the frame does not report it. */
  lan_access?: boolean | null
  /** Cloud frames: the self-hosted backend set on the device, as it reports it
   * (`hardware.backend`, an origin). While set, the frame turns down the
   * cloud's scenes, settings and schedule. null/absent: none. */
  owning_backend?: string | null
  network?: {
    wifiSSID?: string
    wifiPassword?: string
    networkCheck?: boolean
    networkCheckTimeoutSeconds?: number
    networkCheckUrl?: string
    // A touch screen (a HyperPixel) draws first and checks behind its scene;
    // true makes it wait and raise its boot hotspot like any other frame
    // (frameos/src/frameos/boot_network.nim).
    networkCheckOnTouch?: boolean
    wifiHotspot?: string
    wifiHotspotSsid?: string
    wifiHotspotPassword?: string
    wifiHotspotTimeoutSeconds?: number
    // ISO 3166-1 alpha-2 regulatory domain for the Wi-Fi radio ("FR"); ""
    // leaves the kernel's world domain, where channels 12/13 cannot be joined.
    wifiCountry?: string
    // What scenes the backend runs for this frame may reach: a virtual frame's
    // renders and every frame's live preview (backend embedded_render.py
    // scene_network_policy / preview_network_policy). Unset: a virtual frame
    // public addresses only, a frame with hardware its LAN too.
    allowLocalNetworkAccess?: boolean
  }
  agent?: {
    agentEnabled?: boolean
    agentRunCommands?: boolean
    agentSharedSecret?: string
    deployWithAgent?: boolean
    agentVersion?: string | null
  }
  mountpoints?: FrameMountpointsConfig
  error_behavior?: FrameErrorBehavior
  palette?: Palette
  colors?: FrameColors
  /** How the control plane dithers the packed picture (docs/dithering.md); null = Floyd–Steinberg. Never sent to the device. */
  dither?: FrameDither | null
  buildroot?: FrameBuildrootConfig
  embedded?: FrameEmbeddedConfig
  rpios?: FrameRpiOSConfig
  /** Backend only: what a Linux frame last said of its sound (its `sound:outputs`
   * log line, docs/audio.md): the outputs, the inputs and where each kind goes. Read
   * through utils/frameSound.ts, never here. A cloud frame says it as
   * `hardware.soundOutputs` and `hardware.soundInputs`. */
  sound?: {
    outputs?: SoundOutput[] | null
    inputs?: SoundInput[] | null
    route?: SoundRoute | null
    at?: string | null
  } | null
  terminal_history?: string[]
  active_connections?: number
  // Cloud frames only: whether the device's management WebSocket is live on
  // the hub right now. Commands sent while false queue until it redials.
  connected?: boolean
  frame_sync_hint?: FrameSyncHint
}

export type FrameSyncSectionId = 'frame_json' | 'scenes_json'
export type FrameSyncChoice = 'backend' | 'frame' | 'ignore'
export type FrameSyncSceneChoice = FrameSyncChoice | 'both'

export interface FrameSyncHint {
  has_changes: boolean
  checked_at?: string | null
  current_revision?: string | null
  deployed_revision?: string | null
  frame_config_modified_at?: string | null
  scenes_modified_at?: string | null
  last_successful_deploy_at?: string | null
}

export interface FrameSyncChangeDetail {
  path: string
  backend: string
  frame: string
}

export interface FrameSyncChange {
  path: string
  choice_key?: string
  label: string
  kind: 'added' | 'removed' | 'changed'
  backend: string
  frame: string
  backend_json?: Record<string, any>
  frame_json?: Record<string, any>
  details?: FrameSyncChangeDetail[]
}

export interface FrameSyncSection {
  id: FrameSyncSectionId
  label: string
  filename: string
  has_changes: boolean
  backend_updated_at?: string | null
  frame_updated_at?: string | null
  changes: FrameSyncChange[]
}

export interface FrameSyncStatus {
  status: 'ok'
  has_changes: boolean
  checked_at: string
  last_in_sync_at?: string | null
  backend?: {
    last_successful_deploy_at?: string | null
    updated_at?: string | null
  }
  frame?: {
    id?: number | string | null
    name?: string | null
    current_revision?: string | null
    deployed_revision?: string | null
    frame_config_modified_at?: string | null
    scenes_modified_at?: string | null
    last_successful_deploy_at?: string | null
  }
  sections: FrameSyncSection[]
}

export interface FrameMountpointConfig {
  enabled?: boolean
  source?: string
  target?: string
  username?: string
  password?: string
  domain?: string
  options?: string
}

export interface FrameMountpointsConfig {
  enabled?: boolean
  items?: FrameMountpointConfig[]
}

export type FrameMode = 'rpios' | 'buildroot' | 'embedded' | 'import' | 'adopt'
export type FrameInstallMethod = 'sd_card' | 'ssh' | 'script' | 'embedded'
export interface NewFrameFormType {
  mode: FrameMode
  install_method?: FrameInstallMethod
  name?: string | null
  frame_host?: string | null
  device?: string | null
  device_config?: FrameType['device_config']
  embedded?: FrameEmbeddedConfig
  /** Virtual frames only. FrameCreateRequest has no width/height fields, so
   * these are applied with a follow-up update right after creation. */
  width?: number
  height?: number
  timezone?: string | null
  server_host?: string | null
  ssh_pass?: string | null
  ssh_keys?: string[]
  gpio_buttons?: GPIOButton[]
  event_map?: EventMapRule[]
  platform?: string | null
  agent?: {
    agentEnabled?: boolean
    agentRunCommands?: boolean
    deployWithAgent?: boolean
  }
  network?: {
    wifiSSID?: string
    wifiPassword?: string
  }
  rememberWifi?: boolean
}

export interface GPIOButton {
  pin: number
  label: string
  /** What the button means to a scene (`button {role}`): one of the event
   * contract's `buttons.roles`. Empty: the default for the label. */
  role?: string
}

/** How a person's input reaches a scene (frame.json `inputSettings`). */
/** One tonal range of the frame-wide correction, -100 .. 100 each. */
export interface FrameColorTone {
  luminance?: number
  r?: number
  g?: number
  b?: number
}

/** One hue range of the frame-wide correction: degrees, then -100 .. 100. */
export interface FrameColorHue {
  hue?: number
  saturation?: number
  luminance?: number
}

/** The frame-wide correction: the sidecar's slider set without a palette (docs/asset-color-profiles.md). */
export interface FrameColorGlobal {
  exposure?: number
  contrast?: number
  whites?: number
  blacks?: number
  saturation?: number
  shadows?: FrameColorTone
  midtones?: FrameColorTone
  highlights?: FrameColorTone
  hues?: Record<string, FrameColorHue>
}

/** frame.json's `colors` (docs/asset-color-profiles.md). */
/** The frame's `dither` setting (backend/app/utils/panel_dither.py, cloud panel-dither.ts). */
export interface FrameDither {
  method: 'floydSteinberg' | 'opendisplay'
  algorithm?: string
  dbs?: boolean
  exposure?: number
  viewingDistanceCm?: number
  /** OKLab saturation multiplier, 0 to 2 (1 = unchanged). */
  saturation?: number
  /** Shadow lift, 0 to 1. */
  shadows?: number
  /** Highlight compression, 0 to 1. */
  highlights?: number
  /** Black-point lift onto the panel's range, 0 to 1. */
  tone?: number
  /** Gamut compression, 0 to 1. */
  gamut?: number
  /** Overrides the pixel density read from the panel's name (50 to 600); null = from the name. */
  ppi?: number | null
}

/** One of the owner's own dithering presets (the `ditherPresets` settings group). */
export interface DitherPreset {
  id: string
  name: string
  dither: FrameDither
}

export interface FrameColors {
  /** The look of a color e-paper: FrameOS Neutral (the default) or FrameOS Warm. */
  dither?: 'neutral' | 'warm'
  /** The automatic fit of drawn images into the panel's range: `default` = on when the panel dithers to a palette. */
  autoFit?: 'default' | 'on' | 'off'
  global?: FrameColorGlobal
}

export interface InputSettings {
  /** One of the event contract's `keyboard.layouts`; the default is `us`. */
  keyboardLayout?: string
  /** Take keyboards away from the console while the runtime runs (default on). */
  grabKeyboard?: boolean
}

export interface FrameSchedule {
  events: ScheduledEvent[]
  disabled?: boolean
}

export interface ScheduledEvent {
  id: string
  minute: number
  hour: number
  weekday: number // undefined/null/''/0 for every day, 1-7 mon-sun, 8 for every weekday, 9 for every weekend
  /**
   * setCurrentScene shows a scene; restart / reboot (ScheduledEventName,
   * utils/scheduleEvents.ts) carry an empty payload, and so does a scene's
   * custom event, which is any other name. setVolume carries the volume or
   * the mute it sets (docs/audio.md "Commands").
   */
  event: string
  payload: { sceneId?: string; state?: Record<string, any>; volume?: number; muted?: boolean }
  disabled?: boolean
  /** A turn of a loop (utils/scheduleLoops.ts, docs/schedule.md): the round, its place in it, and whose it is. */
  every?: number
  at?: number
  loop?: string
}

export interface TemplateType {
  id?: string
  name: string
  description?: string
  scenes?: FrameScene[]
  /** Repository templates ship metadata only; fetch the scenes from here on install or when needed. */
  scenesUrl?: string
  /** Template version (explicit or a content hash of the scenes); used to detect scene updates. */
  version?: string
  /** Set to false in template.json when the template cannot run on embedded (ESP32) frames. */
  embedded?: boolean
  image?: any
  imageWidth?: number
  imageHeight?: number
  /** Publisher display name (FrameOS Cloud store scenes). */
  author?: string
  /** The publisher's page on the cloud store: everything they published (FrameOS Cloud store scenes). */
  authorUrl?: string
  /** The publisher's mark, a key of utils/publisherBadge.ts (FrameOS Cloud store scenes). */
  authorBadge?: string
  /** When the scene last changed, ISO 8601 (FrameOS Cloud store scenes). */
  updated?: string
  /** When the scene was first added, ISO 8601 (FrameOS Cloud store scenes). */
  created?: string
  /** How many times the scene was installed (FrameOS Cloud store scenes). */
  downloads?: number
  /** FrameOS version the scene was exported with (FrameOS Cloud store scenes). */
  frameosVersion?: string
  /** Risk flags computed by the cloud store, e.g. 'shell' for scenes that run shell commands. */
  flags?: string[]
  /** The main scene's icon, one SVG path in a 24 box (FrameOS Cloud store scenes; docs/scene-icons.md). */
  icon?: string
  /** Store category slug (FrameOS Cloud store scenes); see utils/storeCategories. */
  category?: string
  /** What the scene needs of a frame, worked out by the cloud store at publish (utils/sceneNeeds.ts). */
  needs?: string[]
  /** Free-form tags (FrameOS Cloud store scenes). */
  tags?: string[]
  /** Store scene uuid ("Private cloud scenes" entries). */
  sceneId?: string
  /** Scene page on the cloud store. */
  url?: string
  /** 'private' | 'public' ("Private cloud scenes" entries). */
  visibility?: string
}

export interface TemplateForm extends TemplateType {
  exportScenes?: string[]
}

export interface RepositoryType {
  id?: string
  name: string
  description?: string
  url: string
  last_updated_at?: string
  templates?: TemplateType[]
}

export interface LogType {
  id: number
  timestamp: string
  ip: string
  type: string
  line: string
  frame_id: FrameId
}

export interface AiSceneLogType {
  message: string
  requestId?: string
  status?: string
  stage?: string
  timestamp: string
}

export interface FrameDeployProgress {
  id: string
  kind: string
  stage: string
  status: 'running' | 'done' | 'error'
  detail?: string | null
  progress?: { current: number; total: number } | null
  version?: string | null
  error?: string | null
  started_at: string
  at: string
}

export interface FrameFirmwareUpdate {
  status: string
  detail: string
  plane?: string
  version?: string | null
  /** ISO instant the control plane recorded the line. */
  at: string
}

export interface AssetType {
  path: string
  size: number
  mtime: number
  is_dir?: boolean
}

export interface MetricsType {
  id: string
  timestamp: string
  frame_id: FrameId
  metrics: Record<string, any>
}

export type FieldType =
  | 'string'
  | 'text'
  | 'float'
  | 'integer'
  | 'boolean'
  | 'color'
  | 'date'
  | 'json'
  | 'node'
  | 'scene'
  | 'image'
  | 'font'
  | 'path'

export const fieldTypes = [
  'string',
  'text',
  'float',
  'integer',
  'boolean',
  'color',
  'date',
  'json',
  'node',
  'scene',
  'image',
  'font',
  'path',
] as const

/** What a 'path' field may point at. Defaults to 'file' when absent. */
export type PathFieldPick = 'file' | 'folder' | 'any'

export type AppConfigFieldType = FieldType | 'select' | 'font'

export const appConfigFieldTypes = [...fieldTypes, 'select'] as const

export const toFieldType: (value: string | AppConfigFieldType) => FieldType = (value) =>
  fieldTypes.includes(value as any) ? (value as FieldType) : 'string'

export type ConfigFieldConditionOperator =
  | 'eq'
  | 'ne'
  | 'gt'
  | 'lt'
  | 'gte'
  | 'lte'
  | 'empty'
  | 'notEmpty'
  | 'in'
  | 'notIn'

export interface ConfigFieldCondition {
  field: string | '.meta.showOutput' | '.meta.showNextPrev'
  operator?: ConfigFieldConditionOperator
  value?: any
}

export interface ConfigFieldConditionAnd {
  and: ConfigFieldCondition[]
}

/**
 * One choice of a 'select' field: a plain string (the value doubles as the label),
 * or an explicit pair when the stored value and the text shown differ.
 */
export type SelectFieldOption = string | { value: string; label: string }

export interface AppConfigField {
  /** Unique config field keyword */
  name: string
  /** Human readable label */
  label: string
  /** Type of the field */
  type: AppConfigFieldType
  /** List of options for the field, only used if type is 'select' */
  options?: SelectFieldOption[]
  /** Whether the path points at a file, a folder or either, only used if type is 'path' */
  pick?: PathFieldPick
  /** Allowed file extensions without the dot (e.g. ["jpg", "png"]), only used if type is 'path' */
  extensions?: string[]
  /** Whether the field is required */
  required?: boolean
  /** Whether the field is a secret and is hidden from display */
  secret?: boolean
  /**
   * A service key from the settings, "openAI.apiKey": while the field is empty the app reads that key in its place.
   * On an app's field, or a field of a scene that is one app (utils/settingsKey.ts; FrameOS 2026.12.8+).
   */
  settingsKey?: string
  /** Default value for the field */
  value?: any
  /** Placeholder text for the field */
  placeholder?: string
  /** Info tooltip contents (markdown) */
  hint?: string
  /** Number of rows for the field, only used if type is 'text' */
  rows?: number
  /** Turn the field into a multidimensional array of fields. seq=[1, "rows"] --> for 1 to rows */
  seq?: [string, number | string, number | string][]
  /** Conditions on which to show the field */
  showIf?: (ConfigFieldCondition | ConfigFieldConditionAnd)[]
  /** Runtime-only: what this input port can negotiate. Never shown in the editor. */
  capabilities?: InputPortCapabilities
  /**
   * Event payload fields only (frontend/schema/events.json, from the contract's
   * `filter: "more"`): the event node keeps this filter folded until one is set.
   */
  filter?: 'more'
}

/**
 * Execution protocols a port declares (docs/value-pipeline.md). They were the
 * frame's image planner's, which went with the graph's old runtime: only
 * `byteIter` on an input is still read, for a JavaScript app's field. The rest
 * stay as what the built-in apps' config.json files say.
 */
export interface ProvidesTargetCapability {
  /** Config field carrying the fit (cover/contain/stretch) to ask the producer for */
  fitFrom?: string
  /** Fits this port can hand upstream */
  fits?: string[]
  /** Field -> values it must statically resolve to for the capability to apply */
  requireStatic?: Record<string, string[]>
  /**
   * Extra requireStatic constraints applied when the producer composites into the
   * target (a JS app drawing source-over) instead of overwriting every fitted pixel
   */
  compositingRequireStatic?: Record<string, string[]>
  /** Fields that must be neither configured nor wired */
  requireUnset?: string[]
  /** Field/value combinations where an app-owned scratch target changes the pixels */
  ownedTargetExcludes?: Record<string, string>[]
}

export interface IntoTargetCapability {
  fits?: string[]
  requireStatic?: Record<string, string[]>
  requireUnset?: string[]
  /**
   * Color fields that must statically resolve to a fully opaque color for the
   * capability to apply — the "output is opaque given these fields" promise
   * that lets a generator (gradient, solid color) fill the target in place.
   */
  requireOpaqueColor?: string[]
}

export interface ForwardsTargetCapability {
  /** Input port the target request is passed on to */
  input: string
  requireStatic?: Record<string, string[]>
}

export interface InputPortCapabilities {
  /** Consumes the string a window at a time: the value can be bigger than memory. A JS app reads it with frameos.openLines. */
  byteIter?: Record<string, never>
  /** This input can hand its producer an image to write into */
  providesTarget?: ProvidesTargetCapability
}

export interface ForwardsBoundsCapability {
  /** Input port the consumer's useful-resolution bounds are passed on to */
  input: string
  /**
   * Field controlling the geometry (a rotation degree): values in `swap`
   * exchange width and height, values in `keep` pass them through, anything
   * else refuses the bounds plan.
   */
  swapWhen?: { field: string; swap: string[]; keep: string[] }
  /** Or replace the bounds with these fields' static values (a resize) */
  widthFrom?: string
  heightFrom?: string
}

export interface OutputPortCapabilities {
  /** This output writes into a caller-supplied image instead of allocating one */
  intoTarget?: IntoTargetCapability
  /** This output passes a target request upstream and mutates the result in place */
  forwardsTarget?: ForwardsTargetCapability
  /** This output passes useful-resolution bounds upstream (requestedBounds) */
  forwardsBounds?: ForwardsBoundsCapability
}

export interface OutputField {
  /** Name of the output field */
  name: string
  /** Type of the field */
  type: FieldType
  /** Example output (stringified) */
  example?: string
  /** Runtime-only: what this output port can negotiate. Never shown in the editor. */
  capabilities?: OutputPortCapabilities
}

/** config.json schema */
export interface AppConfig {
  /** Name for this app */
  name: string
  /** Category for this app */
  category?: string
  /** Description for this app */
  description?: string
  /** Version for this app */
  version?: string
  /** On its way out: scenes that have it keep working, and nothing offers it any more (the app pickers, the scene AIs' and MCP servers' app lists) */
  deprecated?: boolean
  /** List of top level settings exported for this app */
  settings?: string[]
  /**
   * What the app may do on the frame (utils/sceneAccess.ts): "shell", "files" (read any file),
   * "assets" (read the assets folder), "assets-write" (write it), "frame" (frameos.frame: the
   * frame page's settings and powers, FrameOS 2026.11.8+), "code" (frameos.code), "store"
   * (frameos.storeAction: the scenes on the frame and its layout, FrameOS 2026.11.15+), "microphone"
   * (frameos.record: recordings of what the frame hears, FrameOS 2026.12.7+). Filled
   * from a JS app's code on every save; the frame gives the app exactly this list (FrameOS 2026.10.16+).
   */
  permissions?: ('shell' | 'files' | 'assets' | 'assets-write' | 'frame' | 'code' | 'store' | 'microphone')[]
  /**
   * The events a JS app's onEvent hears, without an event node: contract names, the scene's
   * custom events, or "*" (docs/events.md "Apps that subscribe"; FrameOS 2026.11+).
   */
  events?: string[]
  /** Fields for app in diagram editor */
  fields?: (AppConfigField | MarkdownField)[]
  /** Returned fields */
  output?: OutputField[]
  /** Default cache settings */
  cache?: CacheConfig
  /** Origin app this app was created from, such as repo/apps/text/jsText */
  origin?: string
}

export interface SceneApp extends Partial<AppConfig> {
  sources: Record<string, string>
}

export interface FontMetadata {
  file: string
  name: string
  weight: number
  weight_title: string
  italic: boolean
}

/** What the runtime uses a state field for (see utils/refreshInterval.ts and utils/renderScale.ts). */
export type StateFieldRole = 'refreshInterval' | 'renderScale' | 'backgroundColor' | 'fullScreen'

export interface StateField extends AppConfigField {
  persist?: 'memory' | 'disk'
  access?: 'private' | 'public'
  /**
   * `refreshInterval`: this field's value is the scene's seconds between renders.
   * `renderScale`: this field's value is the scene's scale, over its `settings.renderScale`.
   * `backgroundColor`: this color field's value is the scene's background, over its `settings.backgroundColor`.
   * `fullScreen`: this boolean field says whether the scene asks its layout for the whole panel, over its
   * `settings.fullScreen` (utils/fullScreen.ts).
   * One field per role per scene.
   */
  role?: StateFieldRole
}

export interface MarkdownField {
  /** Block of markdown text to display between fields */
  markdown: string
  /** Conditions on which to show the field */
  showIf?: ConfigFieldCondition[]
}

export interface CacheConfig {
  enabled?: boolean

  inputEnabled?: boolean

  durationEnabled?: boolean
  duration?: string

  expressionEnabled?: boolean
  expression?: string
  expressionType?: FieldType
}

export type NodeType = 'app' | 'source' | 'dispatch' | 'code' | 'event' | 'state' | 'scene'
export type EdgeType = 'appNodeEdge' | 'codeNodeEdge'

export interface AppNodeData {
  keyword: string
  name?: string
  config: Record<string, unknown>
  sources?: Record<string, string>
  cache?: CacheConfig
}

export interface CodeArg {
  name: string
  type: FieldType
}

export interface CodeNodeData {
  code?: string
  codeJS?: string
  codeArgs?: CodeArg[]
  codeOutputs?: CodeArg[]
  cache?: CacheConfig
  logOutput?: boolean
}

export interface StateNodeData {
  keyword: string
}

export interface EventNodeData {
  keyword: string
  config?: Record<string, unknown>
}

export interface ButtonEventNodeData extends EventNodeData {
  keyword: 'button'
  label?: string
}

export interface DispatchNodeData {
  keyword: string
  config: Record<string, unknown>
}

export interface SceneNodeData {
  keyword: string
  config: Record<string, unknown>
}

export type NodeData = AppNodeData | CodeNodeData | EventNodeData | DispatchNodeData | StateNodeData | SceneNodeData

export type DiagramNode = Node<NodeData, NodeType>
// Scene edges are serialized JSON and only use custom string edge types, so `label` is
// narrowed to `string`: React 19 types ReactElement props as `unknown`, which kea-forms'
// DeepPartial can't recurse into, making the raw `Edge<any>` (whose `label` is a ReactNode)
// unusable in form value types.
export type DiagramEdge = Omit<Edge<any>, 'label'> & { label?: string }

export interface HandleType {
  handleId: string
  handleType: 'source' | 'target'
}

export interface PrevNodeHandle extends HandleType {
  handleId: 'prev'
  handleType: 'target'
}

export interface NextNodeHandle extends HandleType {
  handleId: 'next'
  handleType: 'source'
}

export interface AppInputHandle extends HandleType {
  handleId: `fieldInput/${string}`
  handleType: 'target'
}

export interface AppNodeOutputHandle extends HandleType {
  handleId: `field/${string}`
  handleType: 'source'
}

export interface NewCodeInputHandle extends HandleType {
  handleId: `codeField/+`
  handleType: 'target'
}

export interface CodeInputHandle extends HandleType {
  handleId: `codeField/${string}`
  handleType: 'target'
}

export interface CodeOutputHandle extends HandleType {
  handleId: `fieldOutput`
  handleType: 'source'
}

export interface StateOutputHandle extends HandleType {
  handleId: `stateOutput`
  handleType: 'source'
}

export interface EdgeConnectionType {
  sourceHandle: HandleType & { handleType: 'source' }
  targetHandle: HandleType & { handleType: 'target' }
  sourceNodeType: NodeType
  targetNodeType: NodeType
}

export interface ConnectionAppNextPrev extends EdgeConnectionType {
  sourceHandle: NextNodeHandle
  targetHandle: PrevNodeHandle
  sourceNodeType: 'app' | 'source' | 'scene' | 'event'
  targetNodeType: 'app' | 'source' | 'scene'
}

export interface ConnectionAppNodeOutputPrev extends EdgeConnectionType {
  sourceHandle: AppNodeOutputHandle
  targetHandle: PrevNodeHandle
  sourceNodeType: 'app' | 'source'
  targetNodeType: 'app' | 'source'
}

export interface F extends EdgeConnectionType {
  sourceHandle: CodeOutputHandle
  targetHandle: CodeInputHandle
  sourceNodeType: 'app' | 'source' | 'event'
  targetNodeType: 'app' | 'source'
}

export interface ConnectionCodeOutputAppInput extends EdgeConnectionType {
  sourceHandle: CodeOutputHandle
  targetHandle: AppInputHandle
  sourceNodeType: 'app' | 'source' | 'event'
  targetNodeType: 'app' | 'source'
}

export interface ConnectionAppOutputAppInput extends EdgeConnectionType {
  sourceHandle: AppNodeOutputHandle
  targetHandle: AppInputHandle
  sourceNodeType: 'app' | 'source'
  targetNodeType: 'app' | 'source'
}

export interface FrameSceneSettings {
  refreshInterval?: number
  backgroundColor?: string
  /** What a UI from a .tsx/.jsx app is laid out for (utils/renderScale.ts); unset or 0 = the frame's. */
  renderScale?: number
  /** The scene asks the frame's layout for the whole panel, unless a field with role fullScreen says otherwise
   * (utils/fullScreen.ts). */
  fullScreen?: boolean
  /** Always written 'interpreted' (older runtimes read it). 'compiled' is only ever READ, off a scene saved before
   * FrameOS 2026.12.0 removed compiled scenes; normalizeSceneExecution stamps it 'interpreted'. */
  execution?: 'compiled' | 'interpreted'
  autoArrangeOnLoad?: boolean
  splitScreenLayout?: Record<string, any>
  /** This scene is a layout: it wraps other scenes and stays out of the scene lists (docs/scene-layouts.md). */
  isLayout?: boolean
  /** A layout that is a desktop of windows: the frame's settings page lists it apart (docs/scene-layouts.md). */
  desktop?: boolean
  /** A layout made for these devices (hardware ids, `seeed_reterminal_sticky`): the store's
   * Device layouts shelf (utils/sceneLayouts.ts `layoutDevices`, docs/scene-layouts.md). */
  devices?: string[]
  /** "WxH": the size this scene opens at in a desktop layout's window
   * (utils/sceneWindowSize.ts, docs/scene-layouts.md "Windows"); unset = 800x480. */
  windowSize?: string
  /** Its icon: one SVG path in a 0 0 24 24 box, filled with the color around it
   * (utils/sceneIcon.ts, docs/scene-icons.md); unset = each list's own placeholder. */
  icon?: string
  /** Its category by its name, "Photos" or "Clocks & time", picked from the store's titles
   * (utils/sceneCategory.ts): a desktop layout groups its list of scenes by it. */
  category?: string
  /** It works on a round screen (true) or is not offered for one (false); unset = what its code says
   * (utils/sceneNeeds.ts `round`, docs/scene-guide.md "Round panels"). */
  round?: boolean
  /** The file types it opens, their extensions as text ("pdf", "txt md json"): the Files app hands
   * such a file to its public field `file` as "<storage>:<path>" (docs/scene-guide.md "Opening files"). */
  opens?: string
}

/** The layout an installed scene wears, and the layout's settings for it. */
export interface SceneLayoutRef {
  sceneId: string
  state?: Record<string, any>
}

/**
 * Where an installed scene came from, so we can say so and offer updates when
 * the source moves on. Store installs carry `href` + `storeSceneId` + `version`
 * (the FrameOS Cloud store stamps every scene it serves — scenes.json, the zip
 * download and the cloud frame push all agree); repository template installs
 * carry the repository/template fields.
 */
export interface SceneOrigin {
  /** The source's page, e.g. "https://scenes.frameos.net/s/visited-world-map". */
  href?: string
  /** FrameOS Cloud store scene uuid. */
  storeSceneId?: string
  /** Repository id, e.g. "system-gallery" or a database uuid. */
  repositoryId?: string
  repositoryUrl?: string
  /** Template id/slug within the repository; matching falls back to templateName when absent. */
  templateId?: string
  templateName?: string
  /** The scene's id inside the template's scenes.json, used to re-link scenes on update. */
  sceneId?: string
  /** Source version at install time: a store version number ("4") or a template version/content hash. */
  version?: string
  /**
   * Whether this copy was changed since that version was installed
   * (utils/sceneEdits.ts): false as installed, absent on a copy from before
   * this was kept track of, which is updated like one that is false.
   */
  edited?: boolean
}

export type EventMapValue = string | number | boolean

/**
 * One rule of an event map (docs/events.md, "Event map"): an event of this
 * name whose payload carries every `match` value is either delivered with
 * `as` written over its payload (no `emit`) or replaced by the event `emit`
 * names, carrying `as` as its payload, and the scene never hears it. The
 * frame has a map (`event_map`, "Button actions", utils/frameEventMap.ts)
 * and so does each installed scene (`eventMap` beside `nodes`, "Map
 * buttons", utils/sceneEventMap.ts); the device's dispatcher applies both.
 */
export interface EventMapRule {
  event: string
  match?: Record<string, EventMapValue>
  /** The device also takes nested objects here (a `setSceneState` emit's
   * `state`, and "Button actions"' Show scene, `setCurrentScene {sceneId,
   * state}`). Rules the SPA did not write are kept as it finds them. */
  as: Record<string, EventMapValue | { [key: string]: any }>
  emit?: string
}

export interface FrameScene {
  id: string
  name: string
  /** Absent on a scene that is one app (`app`, docs/scene-apps.md): read
   * them through `sceneNodes` / `sceneEdges` (utils/sceneApp.ts), or expand
   * the scene first. The editor works on the expanded graph. */
  nodes?: DiagramNode[]
  edges?: DiagramEdge[]
  /** The key in `apps` of the app this scene is, when it is one app. */
  app?: string
  apps?: Record<string, SceneApp>
  fields?: StateField[]
  customEvents?: FrameEvent[]
  default?: boolean
  settings?: FrameSceneSettings
  origin?: SceneOrigin
  /**
   * The INSTALLED copy's button map, beside the scene and never part of it:
   * a scene update keeps it, and templates, zips and store versions never
   * carry it. The backend stores it on the installed entry, the cloud on the
   * assignment row (`event_maps`, hydrated in here per runtime scene).
   */
  eventMap?: EventMapRule[]
  /** The layout this installed copy wears, beside the scene like `eventMap`
   * (docs/scene-layouts.md): the cloud's assignment row keeps it as `layouts`. */
  layout?: SceneLayoutRef | null
}

export interface FrameSceneIndexed {
  id: string
  name: string
  nodes: Record<string, DiagramNode>
  edges: Record<string, DiagramEdge[]>
}

export type ChatContextType = 'scene' | 'frame' | 'app'

export interface ChatSummary {
  id: string
  /** null for a chat about no frame in particular (the frames home's AI box). */
  frameId: FrameId | null
  sceneId?: string | null
  contextType?: ChatContextType | null
  contextId?: string | null
  createdAt: string
  updatedAt: string
  messageCount?: number
  /** The first user message, cut to one line (both planes' chat lists). */
  title?: string | null
  isLocal?: boolean
}

export interface ChatMessageRecord {
  id: string
  role: 'user' | 'assistant'
  content: string
  tool?: string | null
  createdAt: string
  /** Structured extras of the turn (cloud): delivered scenes, proposed
   * frame installs. */
  payload?: Record<string, any> | null
}

/** config.json schema */
export interface FrameEvent {
  /** Name for this app */
  name: string
  /** Description for this event */
  description?: string
  /** Fields for app in diagram editor */
  fields?: AppConfigField[]
  /** Can this event be dispatched */
  canDispatch?: boolean
  /** Can this event be listened to */
  canListen?: boolean
  /**
   * Custom events only: who, beyond the scene itself and the frame's own API,
   * may send this event: 'schedule', 'cloud'. Absent means neither; the device
   * checks it (docs/events.md).
   */
  origins?: EventOrigin[]
  /**
   * Custom events only: other ways to say it, for the frame's voice key
   * (docs/voice-chat.md "Voice actions"). The frame ignores them.
   */
  aliases?: string[]
  /**
   * Custom events only: how the voice key may name it. `match` (the default:
   * offered when it has a description or aliases), `fallback` (what was said
   * goes here when nothing on the screen matches) or `never`.
   */
  voice?: 'match' | 'fallback' | 'never'
}

/** The settings by group. A service of the owner's own is a group too, read through utils/services.ts. */
export interface FrameOSSettings {
  defaults?: {
    timezone?: string
    wifiSSID?: string
    wifiPassword?: string
    backendHost?: string
    backendPort?: string | number
  }
  homeAssistant?: {
    url?: string
    accessToken?: string
    syncEnabled?: boolean
    mqttHost?: string
    mqttPort?: string | number
    mqttUsername?: string
    mqttPassword?: string
  }
  frameOS?: {
    apiKey?: string
  }
  github?: {
    api_key?: string
  }
  immich?: {
    url?: string
    apiKey?: string
  }
  openAI?: {
    apiKey?: string
    backendApiKey?: string
    model?: string
    chatModel?: string
    /** Cloud only: reasoning effort for the workspace chat's model
     * ("minimal" | "low" | "medium" | "high"; empty = the default). */
    chatReasoningEffort?: string
    sceneModel?: string
    reviewModel?: string
    appChatModel?: string
    appEditModel?: string
  }
  posthog?: {
    backendApiKey?: string
    backendHost?: string
    backendEnableErrorTracking?: boolean
    backendEnableLlmAnalytics?: boolean
  }
  repositories?: RepositoryType[]
  personal?: {
    favouriteTemplateIds?: string[]
  }
  ssh_keys?: {
    keys?: SSHKeyEntry[]
    default?: string
    default_public?: string
  }
  unsplash?: {
    accessKey?: string
  }
  buildEnvironment?: {
    provider?: 'none' | 'docker' | 'buildHost' | 'modal'
  }
  buildHost?: {
    enabled?: boolean
    host?: string
    user?: string
    port?: number
    sshKey?: string
    sshPublicKey?: string
    /** The build host's SSH key pinned on first connect (utils/ssh_host_keys.py); empty = record on next connect. */
    hostKey?: string
    hostKeyFingerprint?: string
  }
  modalSandbox?: {
    enabled?: boolean
    tokenId?: string
    tokenSecret?: string
    appName?: string
    image?: string
    timeout?: number
    idleTimeout?: number
    cpu?: number
    memory?: number
    region?: string
    cloud?: string
    environmentName?: string
    enableDocker?: boolean
  }
  /** The owner's own dithering presets (docs/dithering.md). */
  ditherPresets?: DitherPreset[]
}

/** Mirrors GET /api/cloud/status (backend/app/api/cloud.py and the frame's cloud_api_routes.nim) */
export interface CloudUsage {
  scenes: { private_bytes: number; private_max_bytes: number; public_bytes: number }
  backups: { bytes: number; max_bytes: number }
  frame_logs: { bytes: number; max_bytes: number }
}

export interface CloudStatus {
  enabled: boolean
  provider_url: string | null
  default_provider_url: string | null
  status: 'disconnected' | 'connecting' | 'connected'
  can_edit_provider: boolean
  poll_error: string | null
  connection: {
    user_code: string | null
    verification_uri: string | null
    verification_uri_complete: string | null
    expires_at: string | null
    interval_seconds: number
  } | null
  link: {
    linked_client_id: string | null
    scopes: string[]
    account_id: string | null
    account_email: string | null
    connected_at: string | null
    last_inventory_sync_at: string | null
    /** Storage usage + quota snapshot from the provider's grants poll.
     * Public scenes are quota-free, hence the private/public split. */
    usage?: CloudUsage | null
  } | null
  /** True unless cloud login is enforced (local passwords disabled). */
  local_fallback_enabled?: boolean
  /** Local switches: the backup scopes come with the account, but nothing is
   * uploaded until these are turned on. */
  backup_scenes_enabled?: boolean
  backup_frames_enabled?: boolean
  /** Short id (e.g. "AB12-CD34") of the key sealing every backup payload;
   * null until the key is generated with the first backup. */
  backup_key_fingerprint?: string | null
  /** A pending feature change awaiting owner approval on the provider. */
  upgrade?: {
    user_code: string | null
    verification_uri: string | null
    verification_uri_complete: string | null
    expires_at: string | null
    interval_seconds: number
  } | null
  /** The current user's linked cloud identity, if any. */
  identity?: {
    cloud_account_id: string | null
    email: string | null
    name: string | null
    provider_url: string | null
    last_login_at: string | null
  } | null
  /** Frame admin only: set once the frame is enrolled as cloud-managed. */
  mode?: 'managed'
  /** Frame admin only: a self-hosted backend controls this frame, so
   * cloud-managed enrollment is unavailable until serverHost is cleared. */
  backend_managed?: boolean
  /** Frame admin only: the link carries `frame:managed` and no self-hosted
   * backend is in the way, so the "manage from the cloud" switch can be used. */
  managed_available?: boolean
  /** Frame admin only: why the last hand-over to cloud management failed. */
  managed_enroll_error?: string | null
  /** Frame admin only: the link carries `auth:login`, so the cloud sign-in
   * switch can be used. */
  cloud_login_available?: boolean
  /** Frame admin only: whether this frame's login page offers the cloud
   * button right now. Purely local — the grant stays either way. */
  cloud_login_enabled?: boolean
  /** Frame admin only: the link carries a telemetry scope, so the "ship logs
   * and metrics" switch can be used. */
  telemetry_available?: boolean
  /** Frame admin only: whether the hub session pushes logs and metrics.
   * Local switch over the grant; on by default. */
  telemetry_enabled?: boolean
}

/** Mirrors GET /api/cloud/login/options (open endpoint for the login/setup screens) */
export interface CloudLoginOptions {
  available: boolean
  provider_url: string | null
  local_login_enabled: boolean
  setup_mode: boolean
}

/** GET /api/cloud/backup-key: the recovery code for the account backup key. */
export interface CloudBackupKey {
  fingerprint: string
  recovery_code: string
}

/** One backup as listed by GET /api/cloud/backups (proxied from the provider) */
export interface CloudBackupItem {
  id: string
  kind: 'templates' | 'frames' | string
  item_key: string
  name: string | null
  size_bytes: number
  sha256: string
  content_type: string | null
  created_at: string
  updated_at: string
}

export interface SSHKeyEntry {
  id: string
  // `| undefined` spelled out: the cloud's strict type program
  // (exactOptionalPropertyTypes) checks the shared sshKeys utils.
  name?: string | undefined
  private?: string | undefined
  public?: string | undefined
  use_for_new_frames?: boolean | undefined
}

export interface FrameStateCacheInfo {
  cached: boolean
  refreshing: boolean
  fetched_at?: number | null
  refresh_after?: number | null
  retry_after?: number | null
  error?: string | null
}

export interface FrameStateRecord {
  sceneId: string
  states: Record<string, Record<string, any>>
  cache?: FrameStateCacheInfo
}

export interface FrameUploadedScenesRecord {
  scenes: FrameScene[]
}

export interface Palette {
  name?: string
  colors: string[]
  colorNames?: string[]
}

export interface FrameBuildrootConfig {
  // Set by adoption: this backend never wrote the card, so nothing of ours
  // (SSH key, FrameOS Remote) is on it until someone puts it there.
  adopted?: boolean
  platform?: string
  sdImage?: {
    status?: 'idle' | 'queued' | 'building' | 'ready' | 'error' | 'missing' | 'stale'
    buildId?: string
    requestId?: string
    queueJobId?: string
    platform?: string
    buildrootVersion?: string
    filename?: string
    rawFilename?: string
    path?: string
    compressed?: boolean
    customizationVersion?: number
    rawSize?: number
    rawSha256?: string
    size?: number
    sha256?: string
    downloadUrl?: string
    queuedAt?: string
    startedAt?: string
    completedAt?: string
    createdAt?: string
    error?: string
  }
}

export interface FrameRpiOSConfig {
  platform?: string
  crossCompilation?: '' | 'auto' | 'always' | 'never'
}

export interface FrameEmbeddedConfig {
  platform?: string
  flashSize?: FrameEmbeddedFlashSize
  /** What the state partition holds, from the frame's last check-in. */
  storage?: {
    stateTotalBytes?: number | null
    stateUsedBytes?: number | null
    scenesBytes?: number | null
    sceneCount?: number | null
    sceneBytes?: Record<string, number> | null
  }
  hardwarePreset?: FrameEmbeddedHardwarePreset
  lastBoot?: {
    at?: string
    source?: string
    version?: string
    frameosVersion?: string
    ip?: string
    width?: number
    height?: number
    pixelFormat?: number
    mode?: string
    renderMode?: string
    panel?: string
    wifi?: string
  }
  /** The board's flash layout (from the release image's partition table)
   * and the on-device memory plan for its panel. Derived by the backend on
   * every frame read, never stored — the firmware is a signed release
   * asset, so there is no per-frame build state to keep. */
  layout?: {
    flash?: {
      flashSize?: FrameEmbeddedFlashSize
      flashBytes?: number
      partitionTable?: string | null
      otaSupported?: boolean
      flashOffset?: string
      partitions?: {
        name: string
        type?: string
        subtype?: string
        offset: number
        size: number
        end?: number
        appSlot?: boolean
        usedBytes?: number | null
      }[]
    }
    ram?: {
      psramBytes?: number
      panel?: string
      width?: number
      height?: number
      pixelFormat?: number
      pixelFormatName?: string
      renderMode?: 'local' | 'remote'
      rgbaBufferBytes?: number
      canvasBufferBytes?: number
      canvasBytesPerPixel?: number
      packedBufferBytes?: number
      renderReserveBytes?: number
      renderWorkingBytes?: number
      quickJsHeapLimitBytes?: number
      previewSnapshotBytes?: number
      previewSnapshotReserveBytes?: number
      previewBmpBytes?: number
      displayStateBytes?: number
      httpResponseLimitBytes?: number
    }
  }
}
