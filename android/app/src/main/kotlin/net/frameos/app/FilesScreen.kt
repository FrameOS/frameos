package net.frameos.app

import android.graphics.BitmapFactory
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import net.frameos.kit.core.ApiError
import net.frameos.kit.models.ActionOutcome
import net.frameos.kit.models.Frame
import net.frameos.kit.services.AssetEntry
import net.frameos.kit.services.FrameOsService
import net.frameos.kit.services.assetData
import net.frameos.kit.services.assets
import net.frameos.kit.services.createAssetFolder
import net.frameos.kit.services.deleteAsset
import net.frameos.kit.services.renameAsset
import net.frameos.kit.services.uploadAsset

/** One folder of the frame's files (the iOS app's AssetsModel). */
class FilesModel(private val app: AppModel, val frameId: String, val folder: String) : ViewModel() {
    var entries by mutableStateOf<List<AssetEntry>>(emptyList())
        private set
    var loading by mutableStateOf(false)
        private set
    var error by mutableStateOf<String?>(null)
        private set

    /** ESP32: false when no SD card is in. */
    var mounted by mutableStateOf<Boolean?>(null)
        private set

    /** 0 to 1 while an upload runs. */
    var uploadProgress by mutableStateOf<Double?>(null)
        private set

    init {
        viewModelScope.launch { load() }
    }

    /** The cloud asks the frame for its listing: looked at again shortly, a few times. */
    suspend fun load(refresh: Boolean = false) {
        val service = app.service ?: return
        val frame = app.frame(frameId) ?: return
        loading = true
        try {
            var refreshNow = refresh
            for (attempt in 1..4) {
                val listing = service.assets(frame, folder, refreshNow)
                entries = listing.entries
                mounted = listing.mounted
                error = null
                val wait = listing.retryAfter
                if (!listing.refreshing || wait == null || attempt == 4) break
                refreshNow = false
                delay(wait.coerceIn(1.0, 5.0).seconds)
            }
        } catch (failure: ApiError) {
            error = failure.message
        } finally {
            loading = false
        }
    }

    fun path(name: String): String = if (folder.isEmpty()) name else "$folder/$name"

    /** One after the other, in the app's scope: leaving the folder does not stop them. */
    fun upload(files: List<PickedFile>) {
        val service = app.service ?: return
        val frame = app.frame(frameId) ?: return
        app.quietly("Upload") {
            for (file in files) {
                uploadProgress = 0.0
                try {
                    app.perform("Upload") {
                        service.uploadAsset(frame, folder, file.name, file.bytes) { uploadProgress = it }
                        ActionOutcome.done("Uploaded ${file.name}.")
                    }
                } finally {
                    uploadProgress = null
                }
            }
            load()
        }
    }

    fun makeFolder(name: String) = act("New folder", "Created $name.") { service, frame -> service.createAssetFolder(frame, path(name)) }

    fun rename(entry: AssetEntry, name: String) = act("Rename", "Renamed.") { service, frame -> service.renameAsset(frame, entry.path, path(name)) }

    fun delete(entry: AssetEntry) = act("Delete", "Deleted ${entry.name}.") { service, frame -> service.deleteAsset(frame, entry.path) }

    private fun act(title: String, done: String, action: suspend (FrameOsService, Frame) -> Unit) {
        val service = app.service ?: return
        val frame = app.frame(frameId) ?: return
        app.launch(title, {
            action(service, frame)
            ActionOutcome.done(done)
        }) { load() }
    }
}

/** The files on the frame (the Assets panel): browse, look, upload, rename, delete. The iOS app's AssetsView. */
@Composable
fun FilesScreen(app: AppModel, frameId: String, folder: String, open: (Screen) -> Unit, back: () -> Unit) {
    val model: FilesModel = viewModel { FilesModel(app, frameId, folder) }
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var adding by remember { mutableStateOf(false) }
    var newFolder by rememberSaveable { mutableStateOf(false) }
    var renaming by rememberSaveable { mutableStateOf<String?>(null) }
    val pickFiles = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        scope.launch { model.upload(uris.mapNotNull { pickedFile(context, it) }) }
    }
    val pickPhotos = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia()) { uris ->
        scope.launch { model.upload(uris.mapNotNull { pickedPhoto(context, it) }) }
    }
    val title = if (folder.isEmpty()) "Files" else folder.substringAfterLast('/')
    Page(
        title, back,
        actions = {
            Box {
                IconButton(onClick = { adding = true }) { Icon(painterResource(R.drawable.ic_add), "Add") }
                DropdownMenu(expanded = adding, onDismissRequest = { adding = false }) {
                    DropdownMenuItem(
                        text = { Text("Upload a file") }, leadingIcon = { Icon(painterResource(R.drawable.ic_upload_file), null) },
                        onClick = {
                            adding = false
                            pickFiles.launch(arrayOf("*/*"))
                        },
                    )
                    DropdownMenuItem(
                        text = { Text("Upload photos") }, leadingIcon = { Icon(painterResource(R.drawable.ic_image), null) },
                        onClick = {
                            adding = false
                            pickPhotos.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
                        },
                    )
                    DropdownMenuItem(
                        text = { Text("New folder") }, leadingIcon = { Icon(painterResource(R.drawable.ic_new_folder), null) },
                        onClick = {
                            adding = false
                            newFolder = true
                        },
                    )
                }
            }
        },
        onRefresh = { model.load(refresh = true) },
    ) {
        if (model.mounted == false) row("no-card") { Box(Modifier.padding(top = 12.dp)) { Warning("No SD card in the frame: it has nowhere to keep files.") } }
        model.uploadProgress?.let { progress ->
            row("upload") {
                Column(Modifier.padding(top = 12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text("Uploading")
                    LinearProgressIndicator(progress = { progress.toFloat() }, Modifier.fillMaxWidth())
                }
            }
        }
        model.error?.let { error -> row("error") { Box(Modifier.padding(top = 12.dp)) { Warning(error) } } }
        if (model.loading && model.entries.isEmpty()) {
            row("loading") { Box(Modifier.fillMaxWidth().padding(top = 32.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator() } }
        }
        for (entry in model.entries) {
            row("entry:${entry.path}") {
                EntryRow(
                    entry,
                    open = { open(if (entry.isDir) Screen.FilesPage(frameId, entry.path) else Screen.FilePage(frameId, entry.path)) },
                    rename = { renaming = entry.path },
                    delete = { model.delete(entry) },
                )
            }
        }
        if (model.entries.isEmpty() && !model.loading && model.error == null) {
            row("empty") { Text("Empty folder.", Modifier.padding(top = 12.dp), color = MaterialTheme.colorScheme.onSurfaceVariant) }
        }
    }
    if (newFolder) NameDialog("New folder", "", "Create", dismiss = { newFolder = false }) { model.makeFolder(it) }
    renaming?.let { path ->
        val entry = model.entries.firstOrNull { it.path == path }
        if (entry == null) {
            renaming = null
        } else {
            NameDialog("Rename", entry.name, "Rename", dismiss = { renaming = null }) { model.rename(entry, it) }
        }
    }
}

@Composable
private fun EntryRow(entry: AssetEntry, open: () -> Unit, rename: () -> Unit, delete: () -> Unit) {
    var menu by remember { mutableStateOf(false) }
    Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable(onClick = open),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        val icon = when {
            entry.isDir -> R.drawable.ic_folder
            entry.isImage -> R.drawable.ic_image
            else -> R.drawable.ic_file
        }
        Icon(painterResource(icon), null, tint = if (entry.isDir) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant)
        Text(entry.name, Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
        if (!entry.isDir) Text(byteWords(entry.size.toLong()), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        Box {
            IconButton(onClick = { menu = true }) { Icon(painterResource(R.drawable.ic_more_vert), "More for ${entry.name}") }
            DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                DropdownMenuItem(text = { Text("Rename") }, leadingIcon = { Icon(painterResource(R.drawable.ic_edit), null) }, onClick = {
                    menu = false
                    rename()
                })
                DropdownMenuItem(
                    text = { Text("Delete", color = MaterialTheme.colorScheme.error) },
                    leadingIcon = { Icon(painterResource(R.drawable.ic_delete), null, tint = MaterialTheme.colorScheme.error) },
                    onClick = {
                        menu = false
                        delete()
                    },
                )
            }
        }
    }
}

/** What a file of the frame's is, once it is here. */
internal sealed interface Shown {
    data object Loading : Shown
    class Picture(val bytes: ByteArray, val bitmap: android.graphics.Bitmap) : Shown
    class Words(val bytes: ByteArray, val text: String) : Shown
    class Other(val bytes: ByteArray) : Shown
    class Failed(val why: String) : Shown
}

/** One file, the way it is held: a picture, text, or its size; Share hands it to another app. The iOS app's AssetPreview. */
class FileModel(private val app: AppModel, frameId: String, path: String) : ViewModel() {
    internal var shown by mutableStateOf<Shown>(Shown.Loading)
        private set

    init {
        viewModelScope.launch {
            val service = app.service
            val frame = app.frame(frameId)
            if (service == null || frame == null) {
                shown = Shown.Failed("This frame is gone.")
                return@launch
            }
            shown = try {
                val bytes = service.assetData(frame, path)
                withContext(Dispatchers.Default) { read(bytes) }
            } catch (failure: ApiError) {
                Shown.Failed(failure.message)
            }
        }
    }

    private fun read(bytes: ByteArray): Shown {
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.let { return Shown.Picture(bytes, it) }
        val head = bytes.copyOf(minOf(bytes.size, 200_000))
        val decoder = Charsets.UTF_8.newDecoder()
        return try {
            Shown.Words(bytes, decoder.decode(java.nio.ByteBuffer.wrap(head)).toString())
        } catch (_: java.nio.charset.CharacterCodingException) {
            Shown.Other(bytes)
        }
    }
}

@Composable
fun FileScreen(app: AppModel, frameId: String, path: String, back: () -> Unit) {
    val model: FileModel = viewModel { FileModel(app, frameId, path) }
    val context = LocalContext.current
    val name = path.substringAfterLast('/')
    val shown = model.shown
    val bytes = when (shown) {
        is Shown.Picture -> shown.bytes
        is Shown.Words -> shown.bytes
        is Shown.Other -> shown.bytes
        else -> null
    }
    Page(
        name, back,
        actions = {
            if (bytes != null) IconButton(onClick = { shareFile(context, name, bytes) }) { Icon(painterResource(R.drawable.ic_share), "Share") }
        },
    ) {
        row("file") {
            Box(Modifier.fillMaxWidth().padding(top = 16.dp), contentAlignment = Alignment.Center) {
                when (shown) {
                    Shown.Loading -> Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        CircularProgressIndicator()
                        Text("Asking the frame", color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    is Shown.Picture -> Image(shown.bitmap.asImageBitmap(), name, Modifier.fillMaxWidth(), contentScale = ContentScale.FillWidth)
                    is Shown.Words -> SelectionContainer {
                        Text(shown.text, Modifier.fillMaxWidth(), style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace))
                    }
                    is Shown.Other -> Text("$name · ${byteWords(shown.bytes.size.toLong())}", color = MaterialTheme.colorScheme.onSurfaceVariant)
                    is Shown.Failed -> Warning("Could not open it: ${shown.why}")
                }
            }
        }
    }
}
