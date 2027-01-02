import { FrameosShell } from '../../../../frontend/src/scenes/workspace/FrameosShell'
import { FlasherInCloud } from '../../flasher/FlasherApp'
import { CloudGate } from './Cloud'

// The flasher as a page of the workspace (cloud/docs/flasher.md "Inside
// FrameOS Cloud"): /flash on the cloud's origin, served to someone signed in
// (auth-web app/flash). The same form and engine as flash.frameos.net, with
// the session the page is served with: a board flashed here is a frame of the
// account, and a board that already runs FrameOS is added without a flash. A
// file of its own, so the form is a chunk only this page loads.
export function CloudFlash() {
  return (
    <CloudGate>
      <FrameosShell
        mode="frames"
        title="Flash a frame"
        tree={null}
        topBar={null}
        showAiButton={false}
        mainClassName="settings-workspace-main min-h-screen overflow-visible py-6 pr-8 max-lg:min-h-0 max-lg:px-4 max-lg:pb-6 max-lg:pt-0"
      >
        <FlasherInCloud />
      </FrameosShell>
    </CloudGate>
  )
}
