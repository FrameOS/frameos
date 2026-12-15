package net.frameos.app

import androidx.compose.runtime.Composable
import net.frameos.kit.core.PlaneKind

/** Every page about one frame, each on that frame's [model]. */
@Composable
fun FramePages(screen: Screen.OfFrame, app: AppModel, model: FrameModel, plane: PlaneKind, planeLabel: String, nav: Nav, back: () -> Unit) {
    val toFrame = { nav.backToFrame(screen.frameId) }
    when (screen) {
        is Screen.FramePage -> FrameScreen(app, model, plane, planeLabel, nav::open, back, gone = { nav.closeFrame(screen.frameId) })
        is Screen.ScenePage -> SceneScreen(app, model, plane, screen.sceneId, nav::open, back)
        is Screen.LayoutPage -> LayoutScreen(model, screen.layoutId, nav::open, back)
        is Screen.LayoutSettingsPage -> LayoutSettingsScreen(model, plane, screen, back)
        is Screen.FilesPage -> FilesScreen(app, screen.frameId, screen.folder, nav::open, back)
        is Screen.FilePage -> FileScreen(app, screen.frameId, screen.path, back)
        is Screen.FramePart -> when (screen.part) {
            Screen.Part.SETTINGS -> FrameSettingsScreen(app, model, plane, nav::open, back)
            Screen.Part.LAN_ACCESS -> LanAccessScreen(app, model, back)
            Screen.Part.SCHEDULE -> ScheduleScreen(app, model, back)
            Screen.Part.BUTTONS -> ButtonMapScreen(app, model, plane, back)
            Screen.Part.VOICE -> VoiceScreen(app, model, plane, back)
            Screen.Part.LOGS -> LogsScreen(app, screen.frameId, back)
            Screen.Part.METRICS -> MetricsScreen(app, screen.frameId, back)
            Screen.Part.LAYOUT_STARTERS -> LayoutStartersScreen(model, back, done = toFrame)
            Screen.Part.ADD_SCENE -> CatalogScreen(app, model, plane, nav::open, back, installed = toFrame)
        }
    }
}
