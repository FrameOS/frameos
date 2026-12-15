package net.frameos.app

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SheetValue
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.rememberBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import java.util.Locale
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import net.frameos.kit.contracts.FrameGroups
import net.frameos.kit.core.ApiError
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.double
import net.frameos.kit.core.get
import net.frameos.kit.core.isNull
import net.frameos.kit.core.items
import net.frameos.kit.core.jsonObject
import net.frameos.kit.core.obj
import net.frameos.kit.core.string
import net.frameos.kit.models.ActionOutcome
import net.frameos.kit.services.AlbumOptions
import net.frameos.kit.services.FrameOsService
import net.frameos.kit.services.PhotoEntry
import net.frameos.kit.services.PhotoShare
import net.frameos.kit.services.PhotosStatus
import net.frameos.kit.services.createAlbum
import net.frameos.kit.services.createShare
import net.frameos.kit.services.deletePhotos
import net.frameos.kit.services.deleteShare
import net.frameos.kit.services.installAlbum
import net.frameos.kit.services.movePhotos
import net.frameos.kit.services.photoFile
import net.frameos.kit.services.photoMetadata
import net.frameos.kit.services.photoShares
import net.frameos.kit.services.photoThumbnail
import net.frameos.kit.services.photos
import net.frameos.kit.services.photosStatus
import net.frameos.kit.services.removePhotoMetadata
import net.frameos.kit.services.renamePhoto
import net.frameos.kit.services.shareUrl
import net.frameos.kit.services.uploadPhoto

/** An upload under way: how many are in, of how many, and the one going now. */
data class PhotoUpload(val done: Int, val total: Int, val progress: Double)

/** One album of the library ("" the top). The iOS app's PhotoFolderModel. */
class PhotoFolderModel(private val app: AppModel, val path: String) : ViewModel() {
    var entries by mutableStateOf<List<PhotoEntry>>(emptyList())
        private set
    var loading by mutableStateOf(false)
        private set
    var error by mutableStateOf<String?>(null)
        private set
    var status by mutableStateOf<PhotosStatus?>(null)
        private set
    var uploading by mutableStateOf<PhotoUpload?>(null)
        private set

    init {
        viewModelScope.launch { load() }
    }

    suspend fun load() {
        val service = app.service ?: return
        loading = true
        try {
            if (path.isEmpty()) {
                status = try {
                    service.photosStatus()
                } catch (_: ApiError) {
                    null
                }
            }
            entries = service.photos(path)
            error = null
        } catch (failure: ApiError) {
            error = if (failure.code == "photos_unavailable" || failure.status == 503) status?.message ?: failure.message else failure.message
        } finally {
            loading = false
        }
    }

    fun child(name: String): String = if (path.isEmpty()) name else "$path/$name"

    /** One after the other, in the app's scope: leaving the album does not stop them. */
    fun upload(context: Context, uris: List<Uri>) {
        val service = app.service ?: return
        if (uris.isEmpty()) return
        app.background {
            uploading = PhotoUpload(0, uris.size, 0.0)
            val failures = mutableListOf<String>()
            try {
                uris.forEachIndexed { index, uri ->
                    val photo = pickedPhoto(context, uri)
                    if (photo == null) {
                        failures += "one photo could not be read"
                    } else {
                        try {
                            service.uploadPhoto(path, photo.name, photo.bytes) { uploading = PhotoUpload(index, uris.size, it) }
                        } catch (failure: ApiError) {
                            failures += failure.message
                        }
                    }
                    uploading = PhotoUpload(index + 1, uris.size, 0.0)
                }
            } finally {
                uploading = null
            }
            if (failures.isEmpty()) {
                app.show("Uploaded ${uris.size} photo${if (uris.size == 1) "" else "s"}.", Notice.Tone.SUCCESS)
            } else {
                app.show("Some uploads failed: ${failures.toSet().joinToString("; ")}", Notice.Tone.FAILURE)
            }
            load()
        }
    }

    fun run(title: String, action: suspend (FrameOsService) -> String) {
        val service = app.service ?: return
        app.launch(title, { ActionOutcome.done(action(service)) }) { load() }
    }
}

/** What a long press on a tile asks about. */
private enum class PhotoAction { PLAY, SHARE, RENAME, MOVE, DELETE }

/** The photo library (docs/photos.md): albums and photos, the same on both planes. The iOS app's PhotoFolderView. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PhotosScreen(app: AppModel, path: String, open: (Screen) -> Unit, back: (() -> Unit)?) {
    val model: PhotoFolderModel = viewModel { PhotoFolderModel(app, path) }
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var adding by remember { mutableStateOf(false) }
    var newAlbum by rememberSaveable { mutableStateOf(false) }
    /** The entry a sheet or a question is about, and which. */
    var chosen by remember { mutableStateOf<Pair<PhotoAction, PhotoEntry>?>(null) }
    val pickPhotos = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(50)) { uris ->
        model.upload(context, uris)
    }
    val thisAlbum = PhotoEntry(jsonObject("path" to path, "kind" to "folder", "name" to path).entries)
    val folders = model.entries.filter { it.isFolder }
    val photos = model.entries.filter { !it.isFolder }
    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text(if (path.isEmpty()) "Photos" else path.substringAfterLast('/'), maxLines = 1, overflow = TextOverflow.Ellipsis) },
                navigationIcon = { if (back != null) IconButton(onClick = back) { Icon(painterResource(R.drawable.ic_arrow_back), "Back") } },
                actions = {
                    Box {
                        IconButton(onClick = { adding = true }) { Icon(painterResource(R.drawable.ic_add), "Add") }
                        DropdownMenu(expanded = adding, onDismissRequest = { adding = false }) {
                            DropdownMenuItem(text = { Text("Add photos") }, leadingIcon = { Icon(painterResource(R.drawable.ic_add_photo), null) }, onClick = {
                                adding = false
                                pickPhotos.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
                            })
                            DropdownMenuItem(text = { Text("New album") }, leadingIcon = { Icon(painterResource(R.drawable.ic_new_folder), null) }, onClick = {
                                adding = false
                                newAlbum = true
                            })
                            if (path.isNotEmpty()) {
                                DropdownMenuItem(text = { Text("Play on a frame") }, leadingIcon = { Icon(painterResource(R.drawable.ic_play), null) }, onClick = {
                                    adding = false
                                    chosen = PhotoAction.PLAY to thisAlbum
                                })
                                DropdownMenuItem(text = { Text("Share links") }, leadingIcon = { Icon(painterResource(R.drawable.ic_link), null) }, onClick = {
                                    adding = false
                                    chosen = PhotoAction.SHARE to thisAlbum
                                })
                            }
                        }
                    }
                },
            )
        },
    ) { insets ->
        var pulling by remember { mutableStateOf(false) }
        PullToRefreshBox(
            isRefreshing = pulling,
            onRefresh = {
                pulling = true
                scope.launch {
                    try {
                        model.load()
                    } finally {
                        pulling = false
                    }
                }
            },
            modifier = Modifier.fillMaxSize().padding(insets),
        ) {
            BoxWithConstraints(Modifier.fillMaxSize()) {
                // Larger tiles on a tablet: a phone's photos made nine columns of stamps there.
                val wide = maxWidth >= 700.dp
                LazyVerticalGrid(
                    GridCells.Adaptive(if (wide) 150.dp else 104.dp),
                    Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(16.dp),
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    model.uploading?.let { upload ->
                        item("uploading", span = { GridItemSpan(maxLineSpan) }) {
                            Column(Modifier.padding(bottom = 8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                Text("Uploading ${minOf(upload.done + 1, upload.total)} of ${upload.total}")
                                LinearProgressIndicator(progress = { upload.progress.toFloat() }, Modifier.fillMaxWidth())
                            }
                        }
                    }
                    model.error?.let { error -> item("error", span = { GridItemSpan(maxLineSpan) }) { Warning(error) } }
                    val status = model.status
                    val quota = status?.quotaBytes
                    if (path.isEmpty() && status != null && quota != null && quota > 0) {
                        item("quota", span = { GridItemSpan(maxLineSpan) }) {
                            Column(Modifier.padding(bottom = 8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                Text(
                                    "${byteWords(status.usedBytes.toLong())} of ${byteWords(quota.toLong())} used",
                                    style = MaterialTheme.typography.bodySmall,
                                )
                                LinearProgressIndicator(progress = { (status.usedBytes / quota).toFloat().coerceIn(0f, 1f) }, Modifier.fillMaxWidth())
                            }
                        }
                    }
                    if (folders.isNotEmpty()) {
                        item("albums-title", span = { GridItemSpan(maxLineSpan) }) { Text("Albums", style = MaterialTheme.typography.titleMedium) }
                        item("albums", span = { GridItemSpan(maxLineSpan) }) {
                            AlbumGrid(app, folders, if (wide) 190.dp else 150.dp, open) { action, entry -> chosen = action to entry }
                        }
                    }
                    if (photos.isNotEmpty() && folders.isNotEmpty()) {
                        item("photos-title", span = { GridItemSpan(maxLineSpan) }) {
                            Text("Photos", Modifier.padding(top = 12.dp), style = MaterialTheme.typography.titleMedium)
                        }
                    }
                    items(photos, key = { "photo:${it.path}" }) { photo ->
                        PhotoTile(app, photo, open = { open(Screen.Photo(JsonValue.Obj(photo.raw).encode())) }) { action -> chosen = action to photo }
                    }
                    if (model.entries.isEmpty() && !model.loading && model.error == null) {
                        item("empty", span = { GridItemSpan(maxLineSpan) }) {
                            Column(Modifier.padding(top = 48.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                Text(if (path.isEmpty()) "No photos yet" else "Empty album", style = MaterialTheme.typography.titleMedium)
                                Text(
                                    if (path.isEmpty()) "Make an album, add photos, and play it on a frame." else "Add photos to this album.",
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                        }
                    }
                    if (model.loading && model.entries.isEmpty()) {
                        item("loading", span = { GridItemSpan(maxLineSpan) }) {
                            Box(Modifier.padding(top = 48.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
                        }
                    }
                }
            }
        }
    }

    if (newAlbum) {
        NameDialog("New album", "", "Create", dismiss = { newAlbum = false }) { name ->
            val target = model.child(name)
            model.run("New album") {
                it.createAlbum(target)
                "Created $name."
            }
        }
    }
    when (val pick = chosen) {
        null -> Unit
        else -> {
            val (action, entry) = pick
            val done = { chosen = null }
            when (action) {
                PhotoAction.RENAME -> NameDialog("Rename", entry.name, "Rename", dismiss = done) { name ->
                    model.run("Rename") {
                        it.renamePhoto(entry.path, name)
                        "Renamed."
                    }
                }
                PhotoAction.DELETE -> ConfirmDialog(
                    "Delete ${entry.name}?",
                    if (entry.isFolder) {
                        "The album, every photo in it and its share links go. A frame playing it shows that."
                    } else {
                        "A frame playing this album stops showing the photo."
                    },
                    "Delete", dismiss = done,
                ) {
                    model.run("Delete") {
                        it.deletePhotos(listOf(entry.path))
                        "Deleted ${entry.name}."
                    }
                }
                PhotoAction.MOVE -> MoveSheet(app, entry, done) { scope.launch { model.load() } }
                PhotoAction.PLAY -> PlayAlbumSheet(app, entry.path, done)
                PhotoAction.SHARE -> ShareLinksSheet(app, entry.path, done)
            }
        }
    }
}

/** The albums as tiles, as many to a row as fit. */
@Composable
private fun AlbumGrid(app: AppModel, folders: List<PhotoEntry>, tile: androidx.compose.ui.unit.Dp, open: (Screen) -> Unit, act: (PhotoAction, PhotoEntry) -> Unit) {
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        val columns = ((maxWidth + 12.dp) / (tile + 12.dp)).toInt().coerceAtLeast(2)
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            for (line in folders.chunked(columns)) {
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    for (folder in line) {
                        AlbumTile(app, folder, Modifier.weight(1f), open = { open(Screen.Album(folder.path)) }) { act(it, folder) }
                    }
                    repeat(columns - line.size) { Box(Modifier.weight(1f)) }
                }
            }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun AlbumTile(app: AppModel, entry: PhotoEntry, modifier: Modifier, open: () -> Unit, act: (PhotoAction) -> Unit) {
    var menu by remember { mutableStateOf(false) }
    Box(modifier) {
        Column(
            Modifier.combinedClickable(onClickLabel = "Open ${entry.name}", onLongClick = { menu = true }, onClick = open),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            val shape = RoundedCornerShape(10.dp)
            Box(Modifier.fillMaxWidth().aspectRatio(1f).clip(shape).background(MaterialTheme.colorScheme.surfaceVariant), contentAlignment = Alignment.Center) {
                val cover = entry.cover
                if (cover != null) {
                    Thumb(app, PhotoEntry(jsonObject("path" to cover, "kind" to "file").entries), Modifier.fillMaxSize())
                } else {
                    Icon(painterResource(R.drawable.ic_photos), null, Modifier.size(32.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
            Text(entry.name, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text("${entry.files} photo${if (entry.files == 1) "" else "s"}", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        EntryMenu(menu, dismiss = { menu = false }, folder = true, act = act)
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun PhotoTile(app: AppModel, entry: PhotoEntry, open: () -> Unit, act: (PhotoAction) -> Unit) {
    var menu by remember { mutableStateOf(false) }
    Box(
        Modifier.aspectRatio(1f).clip(RoundedCornerShape(4.dp))
            .semantics { contentDescription = if (entry.hasLocation) "${entry.name}, has a location" else entry.name }
            .combinedClickable(onClickLabel = "Open ${entry.name}", onLongClick = { menu = true }, onClick = open),
    ) {
        Thumb(app, entry, Modifier.fillMaxSize())
        if (entry.hasLocation) {
            Icon(painterResource(R.drawable.ic_place), null, Modifier.align(Alignment.BottomEnd).padding(4.dp).size(16.dp), tint = Color.White)
        }
        EntryMenu(menu, dismiss = { menu = false }, folder = false, act = act)
    }
}

@Composable
private fun EntryMenu(open: Boolean, dismiss: () -> Unit, folder: Boolean, act: (PhotoAction) -> Unit) {
    DropdownMenu(expanded = open, onDismissRequest = dismiss) {
        val item = @Composable { action: PhotoAction, words: String, icon: Int ->
            DropdownMenuItem(text = { Text(words) }, leadingIcon = { Icon(painterResource(icon), null) }, onClick = {
                dismiss()
                act(action)
            })
        }
        if (folder) {
            item(PhotoAction.PLAY, "Play on a frame", R.drawable.ic_play)
            item(PhotoAction.SHARE, "Share links", R.drawable.ic_link)
        }
        item(PhotoAction.RENAME, "Rename", R.drawable.ic_edit)
        item(PhotoAction.MOVE, "Move", R.drawable.ic_folder)
        DropdownMenuItem(
            text = { Text("Delete", color = MaterialTheme.colorScheme.error) },
            leadingIcon = { Icon(painterResource(R.drawable.ic_delete), null, tint = MaterialTheme.colorScheme.error) },
            onClick = {
                dismiss()
                act(PhotoAction.DELETE)
            },
        )
    }
}

/** A photo's thumbnail; the photo itself where the plane has none. */
@Composable
private fun Thumb(app: AppModel, entry: PhotoEntry, modifier: Modifier) {
    val service = app.service
    RemoteImage(
        key = "thumb:${service?.account?.id}:${entry.path}@${entry.version}",
        load = {
            service ?: throw ApiError(0, "Signed out.")
            try {
                service.photoThumbnail(entry.path, entry.version)
            } catch (failure: ApiError) {
                if (failure.status != 404) throw failure
                service.photoFile(entry.path)
            }
        },
        modifier = modifier,
        contentScale = ContentScale.Crop,
    ) { Box(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.surfaceVariant)) }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun Sheet(dismiss: () -> Unit, content: @Composable ColumnScope.() -> Unit) {
    ModalBottomSheet(onDismissRequest = dismiss, sheetState = rememberBottomSheetState(SheetValue.Hidden, setOf(SheetValue.PartiallyExpanded))) {
        Column(
            Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 20.dp).padding(bottom = 16.dp).navigationBarsPadding(),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) { content() }
    }
}

/** Move a photo or an album into another album. */
@Composable
private fun MoveSheet(app: AppModel, entry: PhotoEntry, dismiss: () -> Unit, moved: () -> Unit) {
    var target by rememberSaveable { mutableStateOf("") }
    // Every album, two levels deep (enough for a phone's picker).
    val folders by produceState<List<String>>(emptyList(), entry.path) {
        val service = app.service ?: return@produceState
        val found = mutableListOf<String>()
        try {
            for (folder in service.photos("").filter { it.isFolder }) {
                found += folder.path
                found += service.photos(folder.path).filter { it.isFolder }.map { it.path }
            }
        } catch (_: ApiError) {
        }
        value = found.filter { it != entry.path && !it.startsWith(entry.path + "/") }
    }
    Sheet(dismiss) {
        Text("Move ${entry.name}", style = MaterialTheme.typography.titleLarge)
        for ((value, words) in listOf("" to "Photos (the top)") + folders.map { it to it }) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                RadioButton(selected = target == value, onClick = { target = value })
                Text(words)
            }
        }
        BusyButton("Move", Modifier.fillMaxWidth()) {
            val service = app.service ?: return@BusyButton
            app.perform("Move") {
                service.movePhotos(listOf(entry.path), target)
                ActionOutcome.done("Moved.")
            }
            moved()
            dismiss()
        }
    }
}

/** "Play on a frame": the album as a scene on a frame. */
@Composable
private fun PlayAlbumSheet(app: AppModel, path: String, dismiss: () -> Unit) {
    var frameId by rememberSaveable { mutableStateOf(app.frames.singleOrNull()?.id) }
    var activate by rememberSaveable { mutableStateOf(true) }
    var seconds by rememberSaveable { mutableStateOf(3600.0) }
    var order by rememberSaveable { mutableStateOf("random") }
    var fit by rememberSaveable { mutableStateOf("cover") }
    Sheet(dismiss) {
        Text("Play ${path.substringAfterLast('/')}", style = MaterialTheme.typography.titleLarge)
        // The frames list's order: Active, Inactive, Archived.
        val frames = listOf(Choice<String?>(null, "Choose a frame")) +
            FrameGroups.byStatus(app.frames).flatMap { group -> group.frames.map { Choice<String?>(it.id, it.displayName, group.label) } }
        ChoiceRow("Frame", frames, frameId) { frameId = it }
        SwitchRow("Show it now", activate) { activate = it }
        Section(footer = "The frame plays the album through its own share link and shows what the album holds at each change.") {
            ChoiceRow(
                "Each photo for",
                listOf(60.0 to "1 minute", 300.0 to "5 minutes", 900.0 to "15 minutes", 3600.0 to "1 hour", 21600.0 to "6 hours", 86400.0 to "1 day")
                    .map { Choice(it.first, it.second) },
                seconds,
            ) { seconds = it }
            ChoiceRow(
                "Order",
                listOf(Choice("random", "Random"), Choice("sequential", "In order"), Choice("newest", "Newest first"), Choice("oldest", "Oldest first")),
                order,
            ) { order = it }
            ChoiceRow("Fit", listOf(Choice("cover", "Fill the screen"), Choice("contain", "Whole photo")), fit) { fit = it }
        }
        BusyButton("Play on frame", Modifier.fillMaxWidth(), enabled = frameId != null) {
            val service = app.service ?: return@BusyButton
            val frame = frameId?.let { app.frame(it) } ?: return@BusyButton
            var played = false
            app.perform("Play album") {
                service.installAlbum(path, frame, AlbumOptions(seconds, order, fit), activate).also { played = true }
            }
            if (played) dismiss()
        }
    }
}

/** The album's share links: the URLs frames (and people) read it through. */
@Composable
private fun ShareLinksSheet(app: AppModel, path: String, dismiss: () -> Unit) {
    val context = LocalContext.current
    var shares by remember { mutableStateOf<List<PhotoShare>>(emptyList()) }
    var name by rememberSaveable { mutableStateOf("") }
    val scope = rememberCoroutineScope()
    suspend fun load() {
        shares = try {
            app.service?.photoShares().orEmpty().filter { it.path == path }
        } catch (_: ApiError) {
            emptyList()
        }
    }
    LaunchedEffect(path) { load() }
    Sheet(dismiss) {
        Text("Share links", style = MaterialTheme.typography.titleLarge)
        Section(footer = "Anyone with a link can see the album. Delete a link and frames using it stop showing the album.") {
            if (shares.isEmpty()) Text("No links yet.", color = MaterialTheme.colorScheme.onSurfaceVariant)
            for (share in shares) {
                val url = app.service?.shareUrl(share) ?: share.url
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        val frame = share.frameId?.let { app.frame(it) }
                        Text(
                            when {
                                frame != null -> "Frame: ${frame.displayName}"
                                !share.name.isNullOrEmpty() -> share.name.orEmpty()
                                else -> "Album link"
                            },
                            fontWeight = FontWeight.Medium,
                        )
                        Text(
                            url, style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                            color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.MiddleEllipsis,
                        )
                    }
                    IconButton(onClick = {
                        copy(context, url)
                        // Android 13 and later say so themselves.
                        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) app.show("Copied.")
                    }) { Icon(painterResource(R.drawable.ic_copy), "Copy") }
                    IconButton(onClick = {
                        scope.launch {
                            try {
                                app.service?.deleteShare(share)
                            } catch (failure: ApiError) {
                                app.show(failure.message, Notice.Tone.FAILURE)
                            }
                            load()
                        }
                    }) { Icon(painterResource(R.drawable.ic_delete), "Delete", tint = MaterialTheme.colorScheme.error) }
                }
            }
        }
        OutlinedTextField(name, { name = it }, Modifier.fillMaxWidth(), label = { Text("Name for a new link") }, singleLine = true)
        BusyButton("Create link", kind = ButtonKind.OUTLINED, icon = R.drawable.ic_link) {
            try {
                app.service?.createShare(path, name.ifBlank { "Shared from Android" })
            } catch (failure: ApiError) {
                app.show(failure.message, Notice.Tone.FAILURE)
            }
            name = ""
            load()
        }
    }
}

private fun copy(context: Context, text: String) {
    context.getSystemService(ClipboardManager::class.java)?.setPrimaryClip(ClipData.newPlainText("link", text))
}

/** One photo, large, with what the file says about itself. The iOS app's PhotoViewer. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PhotoScreen(app: AppModel, entryJson: String, back: () -> Unit) {
    val entry = remember(entryJson) { PhotoEntry(JsonValue.parseOrNull(entryJson).obj.orEmpty()) }
    var info by rememberSaveable { mutableStateOf(false) }
    val picture by produceState<android.graphics.Bitmap?>(null, entry.path) {
        val bytes = try {
            app.service?.photoFile(entry.path)
        } catch (_: ApiError) {
            null
        } ?: return@produceState
        value = withContext(Dispatchers.Default) { BitmapFactory.decodeByteArray(bytes, 0, bytes.size) }
    }
    Scaffold(
        containerColor = Color.Black,
        topBar = {
            TopAppBar(
                title = { Text(entry.name, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                navigationIcon = { IconButton(onClick = back) { Icon(painterResource(R.drawable.ic_arrow_back), "Back") } },
                actions = { IconButton(onClick = { info = true }) { Icon(painterResource(R.drawable.ic_info), "Info") } },
            )
        },
    ) { insets ->
        Box(Modifier.fillMaxSize().padding(insets), contentAlignment = Alignment.Center) {
            val shown = picture
            if (shown == null) CircularProgressIndicator() else Image(shown.asImageBitmap(), entry.name, Modifier.fillMaxSize(), contentScale = ContentScale.Fit)
        }
    }
    if (info) PhotoInfoSheet(app, entry) { info = false }
}

/** What the photo is, where it was taken, what its file says; and taking that out, when the owner asks. */
@Composable
private fun PhotoInfoSheet(app: AppModel, entry: PhotoEntry, dismiss: () -> Unit) {
    var metadata by remember { mutableStateOf<JsonValue?>(null) }
    suspend fun load() {
        metadata = try {
            app.service?.photoMetadata(entry.path)
        } catch (_: ApiError) {
            null
        }
    }
    LaunchedEffect(entry.path) { load() }
    suspend fun remove(everything: Boolean) {
        val service = app.service ?: return
        app.perform("Remove metadata") {
            service.removePhotoMetadata(listOf(entry.path), everything)
            ActionOutcome.done(if (everything) "Metadata removed." else "Location removed.")
        }
        load()
    }
    Sheet(dismiss) {
        Text("Info", style = MaterialTheme.typography.titleLarge)
        Section {
            Fact("Size", byteWords(entry.size.toLong()))
            val width = entry.width
            val height = entry.height
            if (width != null && height != null) Fact("Pixels", "$width × $height")
            entry.contentType?.let { Fact("Type", it) }
            if (entry.colors != null) Fact("Color profile", "set (edit it on the web)")
        }
        val location = metadata["location"]
        if (location != null && !location.isNull) {
            Section("Location") {
                Text(String.format(Locale.ROOT, "%.5f, %.5f", location["latitude"].double ?: 0.0, location["longitude"].double ?: 0.0))
                BusyButton("Remove the location", kind = ButtonKind.DESTRUCTIVE) { remove(everything = false) }
            }
        }
        val fields = metadata["fields"].items
        if (fields.isNotEmpty()) {
            Section("In the file", "The photo is kept exactly as uploaded. Removing metadata rewrites the file.") {
                for (field in fields.take(40)) Fact(field["name"].string.orEmpty(), field["value"].string.orEmpty())
                BusyButton("Remove all metadata", kind = ButtonKind.DESTRUCTIVE) { remove(everything = true) }
            }
        }
        TextButton(onClick = dismiss, Modifier.align(Alignment.End)) { Text("Done") }
    }
}
