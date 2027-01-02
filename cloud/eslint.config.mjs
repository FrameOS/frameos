import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/.next/**",
      "**/coverage/**",
      "**/dist/**",
      "**/node_modules/**",
      // Copied frameos-wasm/frameos-editor/cloud-frontend assets
      // (see copy-*-assets.mjs).
      "**/public/frameos-wasm/**",
      "**/public/frameos-editor/**",
      "**/public/frames-app/**",
      // The playground's Welcome: an app a frame runs, not this package's code.
      "**/playground-scenes/**",
      "pnpm-lock.yaml",
      // Renders the legacy workspace's FrameActionsMenu; its import graph
      // (frontend/src) predates auth-web's strict compiler options, so the
      // file is excluded from that tsconfig — which typed linting requires.
      // Vitest still runs it.
      "**/src/test/shared-spa/esp32-frame-controls.test.tsx",
      // Same exclusion: builds a scene through frontend/src/utils/sceneApps.
      "**/src/test/shared-spa/photos.test.ts",
      // Imports frontend/src/utils/duplicateScenes, excluded from the
      // package tsconfig for its pre-strict FrameEvent typing; the project
      // service therefore cannot parse it. Vitest still runs it.
      "**/src/test/shared-spa/duplicate-scenes.test.ts",
      "**/src/test/shared-spa/frame-panel-preview.test.ts",
      "**/src/test/shared-spa/frame-secrets-mirror.test.ts",
      // Mounts the real frameLogic and framesModel, as above.
      "**/src/test/shared-spa/frame-form-after-broadcast.test.ts",
      "**/src/test/shared-spa/cloud-saved-scene-is-saved.test.ts",
      // Imports frameLogic's scene comparison: the same import graph.
      "**/src/test/shared-spa/scene-save-compares-equal.test.ts",
      // Same exclusion, same reason: mounts the real framesModel, whose
      // import graph reaches the legacy workspace components.
      "**/src/test/shared-spa/cloud-scene-deploy.test.ts",
      // Same exclusion, same reason: renders the whole deploy drawer.
      "**/src/test/shared-spa/cloud-deploy-dialog.test.tsx",
      "**/src/test/shared-spa/scene-update-deploy.test.ts",
      // Same exclusion, same reason: renders the signed-out store front.
      "**/src/test/shared-spa/public-store-front.test.tsx",
      // Same exclusion, same reason: mounts EmbeddedWebFlasher.
      "**/src/test/shared-spa/embedded-flash-shared.test.ts",
      // Same exclusion, same reason: imports embeddedFlashShared.
      "**/src/test/shared-spa/usb-scenes-upload-plan.test.ts",
      // Same exclusion, same reason: mounts EmbeddedReleaseFlasher.
      "**/src/test/shared-spa/embedded-release-flasher.test.tsx",
      // The USB board classifier type-imports embeddedUsbLogsModel; the
      // scene-Nim corpus runner imports utils/sceneApps. Both are in the
      // tsconfig exclude for the same strict-compiler reason.
      "**/src/test/shared-spa/usb-board-identity.test.ts",
      "**/src/test/shared-spa/scene-nim-fixtures.test.ts",
      // Same exclusion, same reason: imports utils/sceneApps.
      "**/src/test/shared-spa/app-list-category.test.ts",
      // Same exclusion, same reason: mounts embeddedUsbConnectLogic.
      "**/src/test/shared-spa/usb-connect-probe.test.ts",
      "**/src/test/shared-spa/usb-hand-back-to-cloud.test.ts",
      // Same exclusion, same reason: the banner reaches workspaceLogic.
      "**/src/test/shared-spa/cloud-backend-owner-banner.test.tsx",
      // Same exclusion, same reason: embeddedUsbLogsModel itself, and
      // esp32Hardware.ts (devices.ts reaches components/Select.tsx), and the
      // mounted USB connect card.
      "**/src/test/shared-spa/pico-usb-bootsel.test.ts",
      "**/src/test/shared-spa/pico-inky-frame-pins.test.ts",
      "**/src/test/shared-spa/pico-firmware-card.test.tsx",
      // Same exclusion, same reason: imports frameLogic, whose graph reaches
      // the legacy workspace components.
      "**/src/test/shared-spa/frame-change-value.test.ts",
      // Same exclusion, same reason: builds every logic the embedded editor
      // mounts; workspaceLogic reaches the legacy workspace components.
      "**/src/test/shared-spa/embedded-editor-logics.test.ts",
      "**/src/test/shared-spa/embedded-editor-file-tree-logic.test.ts",
      "**/src/test/shared-spa/scene-state-logic.test.ts",
      // Same exclusion, same reason: frameStatusGroups's import graph
      // reaches decorators/frame.tsx and the legacy components.
      "**/src/test/shared-spa/frame-status-groups.test.ts",
      "**/src/test/shared-spa/frame-checkin.test.ts",
      "**/src/test/shared-spa/frame-health.test.ts",
      "**/src/test/shared-spa/frame-firmware-update.test.ts",
      "**/src/test/shared-spa/deploy-progress.test.tsx",
      "**/src/test/shared-spa/frame-status-fixtures.test.ts",
      "**/src/test/shared-spa/frame-image-sleep-badge.test.tsx",
      "**/src/test/shared-spa/frame-image-spinner.test.tsx",
      "**/src/test/shared-spa/frame-admin-ai-drawer.test.tsx",
      "**/src/test/shared-spa/ai-chat-drawer-url.test.tsx",
      "**/src/test/shared-spa/ai-chat-report.test.tsx",
      "**/src/test/shared-spa/render-check-image.test.ts",
      "**/src/test/shared-spa/chat-editor-scene.test.ts",
      "**/src/test/shared-spa/store-refresh.test.ts",
      // Same exclusion, same reason: devices.ts reaches components/Select.tsx.
      "**/src/test/shared-spa/device-catalog-mirror.test.ts",
      // Same exclusion, same reason: importing frameLogic pulls in
      // framesModel and the decorators behind it.
      "**/src/test/shared-spa/cloud-frame-change-details.test.ts",
      // Same exclusion, same reason: mounts framesModel itself.
      "**/src/test/shared-spa/cloud-device-scenes.test.ts",
      "**/src/test/shared-spa/cloud-frame-scenes-loading.test.ts",
      // Same exclusion, same reason: imports frameLogic's sanitizeScene.
      "**/src/test/shared-spa/cloud-scene-persist-equality.test.ts",
      "**/src/test/shared-spa/scene-origin.test.ts",
      // Same exclusion, same reason: sanitizeIncomingScenes is a thin wrapper
      // over that same sanitizeScene.
      "**/src/test/shared-spa/embedded-editor-scene-sanitize.test.ts",
      // Same again: buildSplitScene ends in that same sanitizeScene.
      "**/src/test/shared-spa/split-scene-settings.test.ts",
      // Same exclusion, same reason from the other direction: it imports
      // metricsLogic, whose RebootMarker literals spell optional fields as
      // `undefined`.
      "**/src/test/shared-spa/battery-misreads.test.ts",
      // Same exclusion, same reason: chartData takes its types from
      // metricsLogic, and BrushChart draws chartData's output.
      "**/src/test/shared-spa/metrics-chart-data.test.ts",
      "**/src/test/shared-spa/metrics-brush-chart.test.tsx",
      // Same exclusion, same reason, widest graph of the lot: mounts the
      // whole FrameSettings panel and the colour picker behind it.
      "**/src/test/shared-spa/cloud-frame-settings-panel.test.tsx",
      // Same exclusion, same reason: mounts frameLogic and the Settings panel.
      "**/src/test/shared-spa/frame-sound-settings.test.tsx",
      // Same exclusion, same reason: imports frameLogic.
      "**/src/test/shared-spa/frame-service-keys-change.test.ts",
      "**/src/test/shared-spa/fleet-update.test.ts",
      "**/src/test/shared-spa/frame-update-fixtures.test.ts",
      // Same exclusion, same reason: diagramLogic against the embed shim,
      // and export helpers that reach frameLogic / duplicateScenes.
      "**/src/test/shared-spa/diagram-history.test.ts",
      "**/src/test/shared-spa/editor-export-secrets.test.ts",
      "**/src/test/shared-spa/preview-key-consent.test.ts",
      // The scene-editor logic tests (2026-09 review §11), same reason.
      "**/src/test/shared-spa/diagram-clipboard.test.ts",
      "**/src/test/shared-spa/new-node-picker.test.ts",
      "**/src/test/shared-spa/markdown-safety.test.tsx",
      "**/src/test/shared-spa/monaco-paths.test.ts",
      "**/src/test/shared-spa/app-node-logic.test.ts",
      "**/src/test/shared-spa/scene-json-logic.test.ts",
      "**/src/test/shared-spa/scene-app-editor.test.ts",
      "**/src/test/shared-spa/select-options.test.ts",
      "**/src/test/shared-spa/select-missing-value.test.tsx",
      // The store error-code wording (2026-09 review §2), same reason.
      "**/src/test/shared-spa/store-scene-errors.test.ts",
      "**/src/test/shared-spa/shell-less-deploy-dialog.test.tsx",
      "**/src/test/shared-spa/long-running-task-toast.test.tsx",
      // Imports frameSettingsHelpers.tsx, which types React returns with the
      // bare `JSX` namespace; out of the tsconfig for the same reason.
      "**/src/test/shared-spa/frame-upgrade-card-labels.test.ts",
      "**/src/test/shared-spa/flow-bridging.test.ts",
      // Mounts sceneUpdatesLogic (→ frameLogic); out of the tsconfig too.
      "**/src/test/shared-spa/scene-update-available.test.ts",
      "**/src/test/shared-spa/scene-update-banner.test.tsx",
      // Mounts buttonMapLogic (→ frameLogic); out of the tsconfig too.
      "**/src/test/shared-spa/button-map-modal.test.tsx",
      // Same exclusion, same reason: mounts sceneLayoutLogic (→ frameLogic).
      "**/src/test/shared-spa/scene-layout-picker.test.tsx",
      // Mounts templatesLogic (→ frameLogic); out of the tsconfig too.
      "**/src/test/shared-spa/template-install-feedback.test.ts",
      "**/src/test/shared-spa/template-needs-linux.test.ts",
      // Mounts eventsLogic (→ frameLogic); out of the tsconfig too.
      "**/src/test/shared-spa/custom-event-origins.test.ts",
      // Mounts frameLogic for Save & Deploy; out of the tsconfig too.
      "**/src/test/shared-spa/save-and-deploy-waits-for-save.test.ts",
      // Mounts lanAccessLogic and renders FrameSettings; out of the tsconfig too.
      "**/src/test/shared-spa/lan-access.test.tsx",
      "**/src/test/shared-spa/local-api.test.tsx",
      // Renders FrameSettings for a backend ESP32 frame; out of the tsconfig too.
      "**/src/test/shared-spa/backend-esp32-time-zone.test.tsx",
      // Renders FrameSettings on both planes for the e-paper waveform's
      // options; out of the tsconfig too.
      "**/src/test/shared-spa/epaper-waveform-options.test.tsx",
      // Imports the home page's logics (→ decorators/frame.tsx); out of the tsconfig too.
      "**/src/test/shared-spa/home-page.test.ts",
      // Mounts scenesLogic (→ frameLogic, framesModel); out of the tsconfig too.
      "**/src/test/shared-spa/scene-preview-plane-first.test.ts",
      // Mounts sceneEditorPageLogic (→ frameLogic, framesModel); out of the tsconfig too.
      "**/src/test/shared-spa/scene-page-preview-follows-edits.test.ts",
      // Mounts assetsLogic (→ frameLogic) and renders the Assets panel; out of the tsconfig too.
      "**/src/test/shared-spa/asset-storages.test.tsx",
      // flash.frameos.net's page, bridge, standalone plan and the backend page's
      // bridge logic: their graphs reach embeddedFlashShared, esp32Hardware
      // and framesModel; out of the tsconfig too.
      "**/src/test/shared-spa/flasher-bridge.test.ts",
      "**/src/test/shared-spa/flasher-bridge-opener.test.ts",
      "**/src/test/shared-spa/flasher-standalone.test.ts",
      "**/src/test/shared-spa/flasher-form.test.tsx",
      "**/src/test/shared-spa/flasher-cloud-form.test.tsx",
      // Holds the cloud's Pico boards to esp32Hardware's presets; out of the
      // tsconfig too.
      "**/src/test/shared-spa/pico-boards.test.ts",
      // Renders CloudFrameUsbRelink (→ embeddedUsbConnectLogic, workspaceLogic);
      // out of the tsconfig too.
      "**/src/test/shared-spa/cloud-frame-usb-relink.test.tsx",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.{ts,tsx}"],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "no-undef": "off",
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
        },
      ],
    },
  },
);
