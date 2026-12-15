package net.frameos.app

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import kotlin.time.Duration.Companion.milliseconds
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import net.frameos.kit.contracts.FrameGroups
import net.frameos.kit.contracts.StoreCategories
import net.frameos.kit.core.ApiClient
import net.frameos.kit.core.ApiError
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.models.ActionOutcome
import net.frameos.kit.models.CatalogItem
import net.frameos.kit.models.Frame
import net.frameos.kit.services.catalog
import net.frameos.kit.services.install
import net.frameos.kit.services.reportStoreScene
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Request

/** The catalog: the cloud store (or the account's own scenes), or a backend's saved scenes and repositories. The iOS app's CatalogModel. */
class CatalogModel(private val app: AppModel) : ViewModel() {
    var items by mutableStateOf<List<CatalogItem>>(emptyList())
        private set
    var query by mutableStateOf("")
    var mine by mutableStateOf(false)
    var hasMore by mutableStateOf(false)
        private set
    var loading by mutableStateOf(false)
        private set
    var error by mutableStateOf<String?>(null)
        private set
    private var page = 1
    private var running: Job? = null

    /** From the first page again: what was asked before is dropped. */
    fun reload() {
        running?.cancel()
        running = viewModelScope.launch { load(reset = true) }
    }

    fun loadMore() {
        if (!hasMore || loading) return
        running = viewModelScope.launch { load(reset = false) }
    }

    suspend fun load(reset: Boolean = true) {
        val service = app.service ?: return
        if (reset) page = 1 else page += 1
        loading = true
        try {
            val result = service.catalog(query, page, mine)
            items = if (reset) result.items else items + result.items
            hasMore = result.hasMore
            error = null
        } catch (failure: ApiError) {
            error = failure.message
        } finally {
            loading = false
        }
    }

    /** The store's shelves in shelf order (the SPA's Add scene drawer), anything else (a repository, My scenes) as it came. */
    val groups: List<Pair<String, List<CatalogItem>>>
        get() = items.groupBy { it.group }.entries.withIndex()
            .sortedWith(compareBy({ StoreCategories.rank(it.value.key) }, { it.index }))
            .map { it.value.key to it.value.value }

    /** Installs [item] on [frame]: [done] once it is there. */
    fun install(item: CatalogItem, frame: Frame, activate: Boolean, done: () -> Unit): Job {
        val service = app.service
        var installed = false
        return app.launch("Install", {
            service ?: throw ApiError(0, "Signed out.")
            service.install(item, frame, activate).also { installed = true }
        }) {
            if (!installed) return@launch
            // The new scene's picture (on a backend, the cover the install
            // copied): a row that drew the placeholder first loads it again.
            app.bumpImage(frame.id)
            app.reloadFrame(frame.id)
            done()
        }
    }

    fun report(storeSceneId: String, reason: String) {
        val service = app.service ?: return
        app.launch("Report", {
            service.reportStoreScene(storeSceneId, reason.ifBlank { "Reported from the Android app." })
            ActionOutcome.done("Reported. Thank you.")
        })
    }
}

/**
 * "Add scene": browse and install. From a frame's page it installs on that
 * frame ([target]); with none it asks which frame at install time. The iOS
 * app's CatalogView.
 */
@Composable
fun CatalogScreen(app: AppModel, target: FrameModel?, plane: PlaneKind, open: (Screen) -> Unit, back: (() -> Unit)?, installed: () -> Unit) {
    val model: CatalogModel = viewModel { CatalogModel(app) }
    var chosen by remember { mutableStateOf<CatalogItem?>(null) }
    val focus = LocalFocusManager.current
    LaunchedEffect(model.mine, model.query) {
        // Typing settles before the store is asked.
        if (model.query.isNotEmpty()) delay(400.milliseconds)
        model.reload()
    }
    val choose: (CatalogItem) -> Unit = {
        focus.clearFocus()
        chosen = it
    }
    BoxWithConstraints {
        // A tablet: the shelves as grids of covers; rows across its width were a line of text beside a thumbnail.
        val columns = if (maxWidth >= 700.dp) ((maxWidth - 40.dp) / 236.dp).toInt().coerceAtLeast(2) else 1
        Page(
            if (target == null) "Scenes" else "Add scene", back,
            onRefresh = { model.load() },
        ) {
            if (target != null) {
                // The web drawer's first actions: here only Generate scene (no editor in the app).
                section("actions") {
                    LinkRow("Generate scene", R.drawable.ic_sparkles, "Open AI chat for this frame") {
                        open(Screen.Chat(null, target.frameId, generating = true))
                    }
                    // A frame with no layout yet has "Add layout" here (the SPA's drawer); one with a layout has New layout under Layouts.
                    if (target.layouts.isEmpty()) {
                        LinkRow("Add layout", R.drawable.ic_layout, "Drawn around your scenes, like a bar with the clock") {
                            open(Screen.FramePart(target.frameId, Screen.Part.LAYOUT_STARTERS))
                        }
                    }
                }
            }
            row("search") {
                Column(Modifier.padding(top = 12.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    OutlinedTextField(
                        model.query, { model.query = it }, Modifier.fillMaxWidth(),
                        placeholder = { Text("Search scenes") }, singleLine = true,
                        leadingIcon = { Icon(painterResource(R.drawable.ic_search), null) },
                    )
                    // Both planes: the store (its shelves) or the account's own saved scenes.
                    SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth()) {
                        listOf(false to "Store", true to "Saved").forEachIndexed { index, (mine, words) ->
                            SegmentedButton(
                                selected = model.mine == mine, onClick = { model.mine = mine },
                                shape = SegmentedButtonDefaults.itemShape(index, 2),
                            ) { Text(words) }
                        }
                    }
                }
            }
            model.error?.let { row("error") { Box(Modifier.padding(top = 12.dp)) { Warning(it) } } }
            if (model.loading && model.items.isEmpty()) {
                row("loading") { Box(Modifier.fillMaxWidth().padding(top = 32.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator() } }
            }
            for ((group, items) in model.groups) {
                section("group:$group", group) {}
                if (columns == 1) {
                    for (item in items) row("item:${item.id}") { CatalogRow(app, item) { choose(item) } }
                } else {
                    items.chunked(columns).forEachIndexed { index, line ->
                        item(key = "cards:$group:$index") {
                            Row(Modifier.widthIn(max = 1200.dp).padding(horizontal = 20.dp, vertical = 8.dp), horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                                for (item in line) CatalogCard(app, item, Modifier.weight(1f)) { choose(item) }
                                repeat(columns - line.size) { Box(Modifier.weight(1f)) }
                            }
                        }
                    }
                }
            }
            if (model.hasMore) {
                row("more") {
                    LaunchedEffect(model.items.size) { model.loadMore() }
                    Box(Modifier.fillMaxWidth().padding(16.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
                }
            }
            if (model.items.isEmpty() && !model.loading && model.error == null) {
                row("empty") {
                    Text(
                        when {
                            model.query.isNotEmpty() -> "No scenes match \"${model.query}\"."
                            model.mine -> "No saved scenes yet. Save one in the web editor and it shows here."
                            else -> "Nothing here yet."
                        },
                        Modifier.padding(top = 16.dp), color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }
    }
    chosen?.let { item ->
        InstallSheet(app, model, item, target?.frame, plane, dismiss = { chosen = null }) {
            chosen = null
            target?.load()
            installed()
        }
    }
}

@Composable
private fun CatalogRow(app: AppModel, item: CatalogItem, onClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().clickable(onClick = onClick).padding(vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        CatalogImage(app, item, Modifier.size(72.dp, 54.dp).clip(RoundedCornerShape(8.dp)))
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(item.name, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (item.description.isNotEmpty()) {
                Text(item.description, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
            item.author?.takeIf { it.isNotEmpty() }?.let {
                Text(it, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.outline)
            }
        }
    }
}

/** One scene in the store's grid: its cover, name, what it does, who made it. */
@Composable
private fun CatalogCard(app: AppModel, item: CatalogItem, modifier: Modifier, onClick: () -> Unit) {
    val shape = RoundedCornerShape(16.dp)
    Column(
        modifier.clip(shape).border(1.dp, MaterialTheme.colorScheme.outlineVariant, shape).clickable(onClick = onClick).padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        // The store's covers are 4:3 (800 x 600).
        CatalogImage(app, item, Modifier.fillMaxWidth().aspectRatio(4f / 3f).clip(RoundedCornerShape(10.dp)))
        Column(Modifier.padding(horizontal = 4.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(item.name, style = MaterialTheme.typography.titleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
            // Two lines kept for every card, so a row of cards is one height.
            Text(item.description, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 2, minLines = 2, overflow = TextOverflow.Ellipsis)
            item.author?.takeIf { it.isNotEmpty() }?.let {
                Text(it, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.outline, maxLines = 1)
            }
        }
    }
}

@Composable
private fun CatalogImage(app: AppModel, item: CatalogItem, modifier: Modifier) {
    val image = item.image
    val client = app.service?.client
    val placeholder: @Composable () -> Unit = {
        Box(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.surfaceVariant), contentAlignment = Alignment.Center) {
            if (image == null) Icon(painterResource(R.drawable.ic_grid), null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
    if (image == null || client == null) {
        Box(modifier) { placeholder() }
        return
    }
    RemoteImage("catalog:$image", load = { catalogImage(client, image) }, modifier = modifier, contentScale = ContentScale.Crop, placeholder = placeholder)
}

/**
 * A catalog cover. The account's credentials go to its own origin alone
 * (scheme, host and port): a catalog names any address, and the same host on
 * another port, or over plain http, is not the plane the app signed in to.
 */
suspend fun catalogImage(client: ApiClient, image: String): ByteArray {
    if (!image.startsWith("http://") && !image.startsWith("https://")) return client.bytes(image).bytes
    val url = image.toHttpUrlOrNull() ?: throw ApiError(0, "No such address.")
    val request = Request.Builder().url(url).header("User-Agent", client.host.userAgent).header("Accept", "*/*")
    if (client.account.isSameOrigin(image)) {
        when (client.kind) {
            PlaneKind.BACKEND -> client.currentCredentials.bearer?.takeIf(String::isNotEmpty)?.let { request.header("Authorization", "Bearer $it") }
            PlaneKind.CLOUD -> request.header("Origin", client.account.origin)
        }
        return client.send(request.build()).bytes
    }
    // Elsewhere: no account's cookie, no credentials.
    return withContext(Dispatchers.IO) {
        try {
            client.host.http.newCall(request.build()).execute().use { answer ->
                if (!answer.isSuccessful) throw ApiError(answer.code, "The picture is not there.")
                answer.body.bytes()
            }
        } catch (failure: java.io.IOException) {
            throw ApiError(0, failure.message ?: "No answer.", cause = failure)
        }
    }
}

/** Install one catalog scene: on which frame, shown now or not. The iOS app's InstallSheet. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun InstallSheet(
    app: AppModel,
    model: CatalogModel,
    item: CatalogItem,
    target: Frame?,
    plane: PlaneKind,
    dismiss: () -> Unit,
    done: () -> Unit,
) {
    var frameId by rememberSaveable { mutableStateOf(target?.id ?: app.frames.singleOrNull()?.id) }
    var activate by rememberSaveable { mutableStateOf(true) }
    var reporting by rememberSaveable { mutableStateOf(false) }
    val frame = target ?: frameId?.let { app.frame(it) }
    ModalBottomSheet(onDismissRequest = dismiss, sheetState = rememberWholeSheetState()) {
        Column(Modifier.navigationBarsPadding()) {
            Column(
                Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()).padding(horizontal = 20.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(item.name, style = MaterialTheme.typography.titleLarge)
                // At most 220 dp tall: on a tablet the cover alone was most of the sheet.
                Box(Modifier.fillMaxWidth().heightIn(max = 220.dp), contentAlignment = Alignment.Center) {
                    CatalogImage(app, item, Modifier.aspectRatio(4f / 3f).clip(RoundedCornerShape(10.dp)))
                }
                if (item.description.isNotEmpty()) Text(item.description)
                val byline = listOfNotNull(item.author?.takeIf { it.isNotEmpty() }?.let { "By $it" }, item.category?.takeIf { it.isNotEmpty() })
                if (byline.isNotEmpty()) Text(byline.joinToString(" · "), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                if (item.needsShell) Warning("This scene runs commands on the frame. Install it only if you trust where it comes from.")
                Section(
                    footer = if (plane == PlaneKind.BACKEND) {
                        "The scene is added to the frame's list and deployed."
                    } else {
                        "The scene is added to the frame's list and pushed; a sleeping frame gets it when it wakes."
                    },
                ) {
                    if (target == null) {
                        // The frames list's order: Active, Inactive, Archived.
                        val choices = listOf(Choice<String?>(null, "Choose a frame")) +
                            FrameGroups.byStatus(app.frames).flatMap { group -> group.frames.map { Choice<String?>(it.id, it.displayName, group.label) } }
                        ChoiceRow("Frame", choices, frameId) { frameId = it }
                    }
                    SwitchRow("Show it now", activate) { activate = it }
                }
                val source = item.source
                if (source is CatalogItem.Source.CloudStore) {
                    // Other people's scenes: the store's report queue, as on the web.
                    BusyButton("Report this scene", kind = ButtonKind.DESTRUCTIVE, icon = R.drawable.ic_flag) { reporting = true }
                    if (reporting) {
                        ReportDialog(
                            "Report this scene",
                            "Reports go to the FrameOS team, who remove scenes that break the store's rules.",
                            dismiss = { reporting = false },
                        ) { model.report(source.sceneId, it) }
                    }
                }
            }
            // Always on screen: at the end of the form it was below the bottom of a tablet's sheet.
            Box(Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 12.dp)) {
                BusyButton(if (activate) "Install & activate" else "Install on frame", Modifier.fillMaxWidth(), enabled = frame != null) {
                    frame ?: return@BusyButton
                    model.install(item, frame, activate, done).join()
                }
            }
        }
    }
}

/** What is wrong with something the FrameOS team should look at: a store's scene, a reply of the AI. */
@Composable
internal fun ReportDialog(title: String, hint: String, dismiss: () -> Unit, report: (String) -> Unit) {
    var reason by rememberSaveable { mutableStateOf("") }
    AlertDialog(
        onDismissRequest = dismiss,
        title = { Text(title) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(hint)
                OutlinedTextField(reason, { reason = it }, Modifier.fillMaxWidth(), placeholder = { Text("What is wrong with it?") })
            }
        },
        confirmButton = {
            TextButton(onClick = {
                dismiss()
                report(reason.trim())
            }) { Text("Report", color = MaterialTheme.colorScheme.error) }
        },
        dismissButton = { TextButton(onClick = dismiss) { Text("Cancel") } },
    )
}
