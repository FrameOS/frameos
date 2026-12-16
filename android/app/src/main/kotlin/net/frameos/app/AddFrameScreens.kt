package net.frameos.app

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedSecureTextField
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import net.frameos.kit.contracts.AdoptFrame
import net.frameos.kit.contracts.EnrolledFrame
import net.frameos.kit.contracts.LinkCode
import net.frameos.kit.contracts.VirtualFrame
import net.frameos.kit.core.ApiError
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.models.Frame
import net.frameos.kit.services.DeviceLinkRequest
import net.frameos.kit.services.NewVirtualFrame
import net.frameos.kit.services.adoptFrame
import net.frameos.kit.services.approveDeviceLink
import net.frameos.kit.services.createVirtualFrame
import net.frameos.kit.services.denyDeviceLink
import net.frameos.kit.services.deviceLinkRequest
import net.frameos.kit.services.frames
import net.frameos.kit.services.newFrameServerHost

// Adding a frame, as far as a phone goes: linking one that already runs to
// FrameOS Cloud by the code it shows, adopting one into a self-hosted backend,
// and a virtual frame on either. Flashing a board, an SD card and an install
// over SSH stay on the web (docs/mobile-apps.md). The iOS app's AddFrameView.

/** The pages of Add frame. [added] closes them and opens the new frame's own, if they are still open. */
@Composable
fun AddFrameScreen(screen: Screen.AddFrame, app: AppModel, plane: PlaneKind, open: (Screen) -> Unit, back: () -> Unit, added: (Frame) -> Unit) {
    when (screen.step) {
        Screen.AddFrame.Step.CHOOSE -> AddFrameChooser(app, plane, open, back)
        Screen.AddFrame.Step.LINK -> LinkFrameScreen(app, back, added)
        Screen.AddFrame.Step.ADOPT -> AdoptFrameScreen(app, back, added)
        Screen.AddFrame.Step.VIRTUAL -> VirtualFrameScreen(app, plane, back, added)
    }
}

/** What there is to add on this account. */
@Composable
private fun AddFrameChooser(app: AppModel, plane: PlaneKind, open: (Screen) -> Unit, back: () -> Unit) {
    val uri = LocalUriHandler.current
    val cloud = plane == PlaneKind.CLOUD
    Page("Add frame", back) {
        section("choices") {
            if (cloud) {
                LinkRow(
                    "Link a frame that already runs", R.drawable.ic_link,
                    "FrameOS runs on it? Type the code it shows to link it to this account.",
                ) { open(Screen.AddFrame(Screen.AddFrame.Step.LINK)) }
            } else {
                LinkRow(
                    "Adopt a frame that already runs", R.drawable.ic_link,
                    "FrameOS runs on it? Type its address and the code it shows to manage it here.",
                ) { open(Screen.AddFrame(Screen.AddFrame.Step.ADOPT)) }
            }
            LinkRow(
                "Virtual frame", R.drawable.ic_display,
                "No hardware: ${if (cloud) "FrameOS Cloud" else "the backend"} draws the scenes, and any screen with a browser shows them.",
            ) { open(Screen.AddFrame(Screen.AddFrame.Step.VIRTUAL)) }
        }
        section("web", footer = "A new board or SD card is set up on the web, from a computer. The frame shows up here as soon as it is.") {
            LinkRow("Open the web workspace", R.drawable.ic_open_in_new) {
                val current = app.service?.account ?: return@LinkRow
                val workspace = if (cloud) current.baseUrl.newBuilder().addPathSegment("frames").build() else current.baseUrl
                uri.openUri(workspace.toString())
            }
        }
    }
}

/**
 * FrameOS Cloud: the code a frame shows, who waits with it, and the frame once
 * it has enrolled (the web's LinkRunningFrameForm).
 */
@Composable
private fun LinkFrameScreen(app: AppModel, back: () -> Unit, added: (Frame) -> Unit) {
    val scope = rememberCoroutineScope()
    var code by rememberPageState("code") { "" }
    var request by rememberPageState<DeviceLinkRequest?>("request") { null }
    var refusal by rememberPageState<String?>("refusal") { null }
    // Approved: the account's frames as they were, and the watch for the one beyond them.
    var known by rememberPageState<Set<String>?>("known") { null }
    var late by rememberPageState("late") { false }

    LaunchedEffect(known) {
        val before = known ?: return@LaunchedEffect
        val started = System.currentTimeMillis()
        while (true) {
            val frames = try {
                app.service?.frames().orEmpty()
            } catch (_: ApiError) {
                emptyList()
            }
            EnrolledFrame.find(frames, before)?.let { frame ->
                app.show("${frame.displayName} is linked.", Notice.Tone.SUCCESS)
                added(frame)
                return@LaunchedEffect
            }
            if (System.currentTimeMillis() - started > EnrolledFrame.HINT_SECONDS * 1_000) late = true
            delay(EnrolledFrame.POLL_SECONDS.seconds)
        }
    }

    suspend fun find() {
        val service = app.service ?: return
        val asked = code
        refusal = null
        try {
            val answer = service.deviceLinkRequest(asked)
            if (asked == code) request = answer
        } catch (failure: ApiError) {
            if (asked == code) refusal = failure.message
        }
    }

    Page("Link a frame", back) {
        if (known != null) {
            section(
                "waiting",
                footer = "Nothing yet. A frame usually joins within seconds. If its screen still shows the code, check that it can reach the internet: it keeps trying while the code is valid."
                    .takeIf { late },
            ) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                    CircularProgressIndicator(Modifier.size(24.dp), strokeWidth = 3.dp)
                    Text("Approved. ${request?.name ?: "The frame"} joins at its next look, and opens here as soon as it does.")
                }
            }
            return@Page
        }
        section(
            "code",
            footer = "On the frame, open Settings, then the gear, then Link to cloud, and type the code it shows here. " +
                "The code proves you can see the frame.",
        ) {
            OutlinedTextField(
                code,
                { typed ->
                    val kept = LinkCode.input(typed)
                    if (kept != code) request = null
                    code = kept
                    refusal = null
                },
                Modifier.fillMaxWidth(), label = { Text("Code from the frame") }, placeholder = { Text("H7LU-JLWN") }, singleLine = true,
                textStyle = MaterialTheme.typography.titleLarge.copy(fontFamily = FontFamily.Monospace),
                keyboardOptions = KeyboardOptions(
                    capitalization = KeyboardCapitalization.Characters, autoCorrectEnabled = false,
                    keyboardType = KeyboardType.Ascii, imeAction = ImeAction.Search,
                ),
                keyboardActions = KeyboardActions(onSearch = { if (LinkCode.isWhole(code)) scope.launch { find() } }),
            )
        }
        val waiting = request
        if (waiting == null) {
            section("find") { SubmitButton("Find frame", refusal, enabled = LinkCode.isWhole(code)) { find() } }
            return@Page
        }
        section("request", "Waiting with this code") {
            Text(waiting.name, style = MaterialTheme.typography.titleMedium)
            Text(
                listOfNotNull(if (waiting.isFrame) "A FrameOS frame" else "A FrameOS backend", waiting.localOrigin).joinToString("\n"),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            waiting.refusal?.let { Warning(it) }
        }
        if (waiting.canLink) {
            section("answer") {
                SubmitButton("Link this frame", refusal) {
                    app.submit({ refusal = it }) {
                        // The service now: "Confirm it is you" on the web gave the app a new session.
                        val service = app.service ?: return@submit
                        refusal = null
                        // Before the approval: the frame enrolls within seconds of it.
                        val before = service.frames().map { it.id }.toSet()
                        service.approveDeviceLink(waiting)
                        known = before
                    }.join()
                }
                BusyButton("Not my frame", Modifier.fillMaxWidth(), kind = ButtonKind.DESTRUCTIVE) {
                    app.submit({ refusal = it }) {
                        app.service?.denyDeviceLink(waiting)
                        request = null
                        code = ""
                        app.show("Not linked. The frame shows a new code when asked.")
                    }.join()
                }
            }
        }
    }
}

/**
 * A self-hosted backend: the frame's address, the code it shows (or a Pi's
 * admin login) and where it finds this backend (the web's AdoptFramePane).
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun AdoptFrameScreen(app: AppModel, back: () -> Unit, added: (Frame) -> Unit) {
    var adoption by rememberPageState("adoption") { AdoptFrame() }
    val password = rememberTextFieldState()
    var refusal by rememberPageState<String?>("refusal") { null }
    var working by rememberPageState("working") { false }
    LaunchedEffect(Unit) {
        if (adoption.serverHost.isNotEmpty()) return@LaunchedEffect
        val host = app.service?.newFrameServerHost().orEmpty()
        if (adoption.serverHost.isEmpty()) adoption = adoption.copy(serverHost = host)
    }
    val byCode = adoption.method == AdoptFrame.Method.CODE
    val asked = adoption.copy(adminPassword = password.text.toString())
    Page("Adopt a frame", back) {
        section(
            "frame", "The frame",
            if (byCode) {
                "On the frame, open Settings, then the gear, then Link to backend. It shows its address and a six-digit code. " +
                    "What its QR code says can be pasted into the address."
            } else {
                "The admin login you set on a Pi's local admin page."
            },
        ) {
            SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth()) {
                val ways = listOf(AdoptFrame.Method.CODE to "Code on its screen", AdoptFrame.Method.LOGIN to "Admin login")
                ways.forEachIndexed { index, (method, label) ->
                    SegmentedButton(
                        selected = adoption.method == method,
                        onClick = { adoption = adoption.copy(method = method) },
                        shape = SegmentedButtonDefaults.itemShape(index, ways.size),
                    ) { Text(label) }
                }
            }
            FormField("Frame address", adoption.host, "frame.local or 10.0.0.42", KeyboardType.Uri) { adoption = adoption.typeHost(it) }
            FormField("Port", adoption.port, "8787, or 80 for an ESP32", KeyboardType.Number) { adoption = adoption.copy(port = it) }
            if (byCode) {
                FormField("Six-digit code", adoption.code, "123456", KeyboardType.Number) {
                    adoption = adoption.copy(code = AdoptFrame.codeInput(it))
                }
            } else {
                FormField("Admin username", adoption.adminUser, keyboard = KeyboardType.Ascii) { adoption = adoption.copy(adminUser = it) }
                OutlinedSecureTextField(password, Modifier.fillMaxWidth(), label = { Text("Admin password") })
            }
        }
        val loopback = AdoptFrame.isLoopback(adoption.serverHost)
        section(
            "backend", "This backend, as seen from the frame",
            "The frame sends its logs here and takes deploys from it.".takeUnless { loopback },
        ) {
            FormField("Backend address", adoption.serverHost, "10.0.0.5:8989", KeyboardType.Uri) { adoption = adoption.copy(serverHost = it) }
            if (loopback) {
                Warning("The frame cannot reach this backend at ${adoption.serverHost.trim()}. Use its address on the frame's network.")
            }
        }
        section("name", footer = "Left empty, the frame keeps its own.") {
            FormField("Name (optional)", adoption.name) { adoption = adoption.copy(name = it) }
        }
        section(
            "adopt",
            footer = if (working) {
                "Asking the frame. An ESP32 restarts first, which takes up to a minute."
            } else {
                "The frame keeps its settings and scenes: they are imported here, and it reports here from then on."
            },
        ) {
            SubmitButton("Adopt frame", refusal, enabled = asked.canSubmit && !working) {
                val service = app.service ?: return@SubmitButton
                refusal = null
                working = true
                app.submit({
                    working = false
                    refusal = it
                }) {
                    val frame = service.adoptFrame(asked)
                    working = false
                    app.show("${frame.displayName} is adopted.", Notice.Tone.SUCCESS)
                    added(frame)
                }.join()
            }
        }
    }
}

/**
 * A frame with no hardware, then the link that shows it (the web's
 * VirtualFrameForm, and the backend's virtual install in NewFrame.tsx).
 */
@Composable
private fun VirtualFrameScreen(app: AppModel, plane: PlaneKind, back: () -> Unit, added: (Frame) -> Unit) {
    val cloud = plane == PlaneKind.CLOUD
    var name by rememberPageState("name") { "" }
    // null: a size of one's own.
    var size by rememberPageState<VirtualFrame.Size?>("size") { VirtualFrame.sizes.first() }
    var width by rememberPageState("width") { "800" }
    var height by rememberPageState("height") { "480" }
    var colorMode by rememberPageState("color") { VirtualFrame.colorModes.first().value }
    var refusal by rememberPageState<String?>("refusal") { null }
    var made by rememberPageState<NewVirtualFrame?>("made") { null }
    Page("Virtual frame", back) {
        made?.let {
            ready(app, it, added)
            return@Page
        }
        section(
            "form",
            footer = if (cloud) {
                "A frame with no hardware. FrameOS Cloud draws its scenes and shows the picture at a private link: open it in a " +
                    "browser on a spare screen, an old tablet or a TV. It draws while someone is looking, at most every five " +
                    "minutes, and its scenes cannot reach your home network."
            } else {
                "A frame with no hardware. The backend draws its scenes and shows the picture at a link: open it in a browser " +
                    "on a spare screen, an old tablet or a TV."
            },
        ) {
            FormField("Name", name, "Virtual frame") { name = it }
            ChoiceRow("Size", VirtualFrame.sizes.map { Choice<VirtualFrame.Size?>(it, it.label) } + Choice(null, "Custom"), size) { size = it }
            if (size == null) {
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    Column(Modifier.weight(1f)) { FormField("Width", width, keyboard = KeyboardType.Number) { width = it } }
                    Column(Modifier.weight(1f)) { FormField("Height", height, keyboard = KeyboardType.Number) { height = it } }
                }
            }
            if (!cloud) ChoiceRow("Colors", VirtualFrame.colorModes.map { Choice(it.value, it.label) }, colorMode) { colorMode = it }
        }
        val across = size?.width ?: width.trim().toIntOrNull()?.takeIf { it in VirtualFrame.sides }
        val down = size?.height ?: height.trim().toIntOrNull()?.takeIf { it in VirtualFrame.sides }
        section("create") {
            SubmitButton("Create frame", refusal, enabled = across != null && down != null) {
                val service = app.service ?: return@SubmitButton
                refusal = null
                app.submit({ refusal = it }) {
                    made = service.createVirtualFrame(name, across ?: return@submit, down ?: return@submit, colorMode)
                    app.refreshFrames()
                }.join()
            }
        }
    }
}

/** The virtual frame is there: its link, for the screen that is to show it. */
private fun LazyListScope.ready(app: AppModel, made: NewVirtualFrame, added: (Frame) -> Unit) {
    val url = made.viewUrl
    section(
        "link",
        footer = ("Open this link on the screen that should show the frame. Anyone with the link can see the picture, so keep it to " +
            "yourself. It stays in the frame's settings on the web, where you can replace it.").takeIf { url != null },
    ) {
        val context = LocalContext.current
        Text("${made.frame.displayName} is ready", style = MaterialTheme.typography.titleMedium)
        if (url != null) {
            SelectionContainer { Text(url, style = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace)) }
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                BusyButton("Share link", kind = ButtonKind.OUTLINED, icon = R.drawable.ic_share) { shareText(context, url) }
                BusyButton("Copy link", kind = ButtonKind.OUTLINED, icon = R.drawable.ic_copy) { copyText(app, context, url) }
            }
        }
    }
    section("open", footer = "Give it a scene, and it starts drawing.") {
        BusyButton("Open frame", Modifier.fillMaxWidth()) { added(made.frame) }
    }
}

/**
 * A form's one action, as wide as the page, under why it was [refused] last.
 * The keyboard goes, and the refusal scrolls into view with the button: the
 * words alone can push both below the fold.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SubmitButton(text: String, refused: String?, enabled: Boolean = true, action: suspend () -> Unit) {
    val focus = LocalFocusManager.current
    val view = remember { BringIntoViewRequester() }
    // Again as the keyboard is gone: the tab bar is back then, over the end of the page.
    val typing = WindowInsets.isImeVisible
    LaunchedEffect(refused, typing) {
        if (refused == null) return@LaunchedEffect
        // Laid out with the words first: before, this would be the button alone.
        withFrameNanos {}
        view.bringIntoView()
    }
    Column(Modifier.bringIntoViewRequester(view), verticalArrangement = Arrangement.spacedBy(16.dp)) {
        refused?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        BusyButton(text, Modifier.fillMaxWidth(), enabled) {
            focus.clearFocus()
            action()
        }
    }
}

/** One line of text of a form. */
@Composable
private fun FormField(label: String, value: String, example: String = "", keyboard: KeyboardType = KeyboardType.Text, onChange: (String) -> Unit) {
    OutlinedTextField(
        value, onChange, Modifier.fillMaxWidth(), label = { Text(label) }, singleLine = true,
        placeholder = { if (example.isNotEmpty()) Text(example) },
        keyboardOptions = KeyboardOptions(autoCorrectEnabled = keyboard == KeyboardType.Text, keyboardType = keyboard),
    )
}
