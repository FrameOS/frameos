// frameos-wasm: run FrameOS scenes in the browser via WebAssembly.
//
// The runtime assets (frameos.js, frameos.wasm, preview-worker.js) ship in
// this package under ./assets — serve that directory same-origin and pass
// `workerUrl: '<mount>/preview-worker.js'`. Version tracks the FrameOS
// release the runtime was built from (versions.json in the FrameOS repo).
export {
  FrameOSPreview,
  createFrameOSPreview,
  type BeforeDitherHook,
  type DeviceMemoryUsage,
  type FrameOSPreviewOptions,
} from './preview'
export {
  describeDeviceLimits,
  describeOutOfMemory,
  deviceLimitsFor,
  devicePresetFor,
  devicePresets,
  ESP32_PIXEL_RGB565,
  ESP32_SHARED_CANVAS_FIRMWARE,
  esp32CanvasBytesPerPixel,
  esp32CanvasIsPanelBuffer,
  esp32CanvasRotation,
  esp32DeviceHeapBytes,
  esp32DeviceLimits,
  esp32PreviewMemoryBytes,
  esp32PixelFormatIsGrey,
  esp32PreviewOverheadBytes,
  piDeviceHeapBytes,
  type DeviceLimits,
  type DevicePreset,
  type DevicePresetKey,
} from './devices'
export { parseTones, playTones } from './tones'
export {
  MICROPHONE_WORDS,
  PageSound,
  Resampler,
  SOUND_WORDS,
  icecastMeta,
  icecastStatusUrl,
  icyMeta,
  icyStreamTitle,
  id3Meta,
  interleaveSamples,
  microphoneErrorWords,
  soundErrorWords,
  soundForPage,
  soundMime,
  type MicrophoneHandle,
  type SoundEnvironment,
  type SoundFile,
  type SoundHeard,
  type SoundMeta,
  type SoundOwner,
  type SoundMicrophone,
  type SoundPlay,
  type SoundRecord,
  type SoundRecorded,
  type SoundRecordHeard,
  type SoundReport,
  type SoundSamples,
} from './sound'
export { VIDEO_WORDS, browserVideoUrl, fitRect, videoMime } from './video'
export {
  PreviewCursor,
  composeCursor,
  cssCursor,
  cursorRect,
  type CursorRect,
  type CursorSprite,
} from './cursor'
export { pageHasGesture, pickFiles, safeFileName, saveFile, type PickedFile, type PreviewFileRequest } from './files'
export { ditherFrame, panelPalettes, panelPaletteFor, type PanelPaletteKey } from './dither'
export { mountFrameOSManager, type FrameOSManagerHandle, type FrameOSManagerOptions } from './manager'
export { selectFieldOptions } from './options'
export {
  POINTER_AXIS_MAX,
  PREVIEW_GESTURE_MS,
  attachKeyboardInput,
  attachPointerInput,
  isPasteChord,
  keyPayload,
  keyText,
  pointerAxis,
  pointerButton,
  pointerButtonsMask,
  pointerIdOf,
  pointerMovePayload,
  pointerPictureRect,
  pointerTypeOf,
  previewHasGesture,
  wheelNotches,
  writeHostClipboard,
  type AttachPointerOptions,
  type PointerEventSink,
  type PointerRect,
} from './pointer'
export {
  REFRESH_INTERVAL_FIELD_NAME,
  REFRESH_INTERVAL_LABEL,
  REFRESH_INTERVAL_ROLE,
  parseRefreshSeconds,
  refreshIntervalFieldIndex,
  sceneStateFields,
} from './refreshInterval'
export { coerceStateFieldValue, evaluateShowIf, stateFieldShowIfValues, visiblePublicStateFields } from './showIf'
export {
  KEYBOARD_EVENTS,
  LIFECYCLE_EVENTS,
  POINTER_EVENTS,
  sceneEventButtons,
  type ConfigFieldCondition,
  type ConfigFieldConditionAnd,
  type FrameOSScene,
  type PreviewAssetEntry,
  type PreviewAssetsInfo,
  type PreviewFrame,
  type PreviewRuntimeInfo,
  type SceneEventButton,
  type SceneInfo,
  type SceneNode,
  type SelectFieldOption,
  type ShowIfCondition,
  type StateField,
  type AppTestError,
  type AppTestLogLine,
  type AppTestReport,
  type AppTestResult,
  type AppTestSuiteResult,
} from './types'
