package net.frameos.app

import android.content.Context
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedCard
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.edit
import kotlinx.coroutines.launch
import net.frameos.kit.contracts.FrameGroups
import net.frameos.kit.core.Account
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.models.Frame
import net.frameos.kit.services.Accounts

/** Large cards or a compact list, as the person left it. */
private fun layoutPrefs(context: Context) = context.getSharedPreferences("frameos.screens", Context.MODE_PRIVATE)

/**
 * The account's frames, in the website's order (Active, Inactive, Archived,
 * each by name: FrameGroups, pinned to the SPA by docs/frame-status-fixtures.json),
 * as cards or a compact list. The iOS app's FramesListView.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun FramesScreen(
    app: AppModel,
    accounts: Accounts,
    state: Accounts.State,
    openFrame: (String) -> Unit,
    open: (Screen) -> Unit,
    addFrame: () -> Unit,
    addAccount: (PlaneKind) -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    // Only a pull spins: the list is also loaded every 15 s or minute behind the scenes.
    var pulling by remember { mutableStateOf(false) }
    var list by remember { mutableStateOf(layoutPrefs(context).getString("frames.layout", "cards") == "list") }
    var searching by rememberSaveable { mutableStateOf(false) }
    var search by rememberSaveable { mutableStateOf("") }
    val plane = state.current?.kind ?: PlaneKind.CLOUD
    val matching = if (search.isBlank()) app.frames else app.frames.filter { it.displayName.contains(search.trim(), ignoreCase = true) }
    val groups = FrameGroups.byStatus(matching)
    val showsUpdates = search.isBlank() && (app.updatingAll || app.framesNeedingUpdate.isNotEmpty())
    // One shape for every card's picture, so a row of cards is one height:
    // the widest panel's, between 4:3 and 16:9. A narrower one sits in it.
    val cardAspect = (app.frames.maxOfOrNull { it.aspectRatio } ?: (4.0 / 3.0)).coerceIn(4.0 / 3.0, 16.0 / 9.0)

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("Frames") },
                actions = {
                    IconButton(onClick = addFrame) { Icon(painterResource(R.drawable.ic_add), "Add frame") }
                    IconButton(onClick = {
                        searching = !searching
                        if (!searching) search = ""
                    }) { Icon(painterResource(R.drawable.ic_search), "Search frames") }
                    IconButton(onClick = {
                        list = !list
                        layoutPrefs(context).edit { putString("frames.layout", if (list) "list" else "cards") }
                    }) {
                        Icon(
                            painterResource(if (list) R.drawable.ic_grid else R.drawable.ic_list),
                            if (list) "Show as cards" else "Show as a list",
                        )
                    }
                    AccountMenu(accounts, state, addAccount)
                },
            )
        },
    ) { insets ->
        PullToRefreshBox(
            isRefreshing = pulling,
            onRefresh = {
                pulling = true
                scope.launch {
                    app.refreshFrames()
                    pulling = false
                }
            },
            modifier = Modifier.fillMaxSize().padding(insets),
        ) {
            when {
                app.frames.isEmpty() && app.framesLoading -> Centered {
                    CircularProgressIndicator()
                    Text("Loading frames", color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                app.frames.isEmpty() -> Centered {
                    Text(
                        if (app.framesError == null) "No frames yet" else "Could not load frames",
                        style = MaterialTheme.typography.titleMedium,
                    )
                    Text(
                        app.framesError ?: emptyHint(plane),
                        textAlign = TextAlign.Center,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    if (app.framesError == null) Button(onClick = addFrame) { Text("Add frame") }
                    OutlinedButton(onClick = app::refresh) { Text("Try again") }
                }
                else -> LazyVerticalGrid(
                    columns = if (list) GridCells.Fixed(1) else GridCells.Adaptive(300.dp),
                    contentPadding = PaddingValues(16.dp),
                    horizontalArrangement = Arrangement.spacedBy(16.dp),
                    verticalArrangement = Arrangement.spacedBy(if (list) 4.dp else 16.dp),
                    modifier = Modifier.fillMaxSize(),
                ) {
                    if (searching) {
                        item(span = { GridItemSpan(maxLineSpan) }) {
                            OutlinedTextField(
                                value = search,
                                onValueChange = { search = it },
                                placeholder = { Text("Search frames") },
                                singleLine = true,
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }
                    }
                    if (showsUpdates) {
                        item(span = { GridItemSpan(maxLineSpan) }) {
                            OutlinedCard(shape = RoundedCornerShape(16.dp)) { UpdateAllRow(app) }
                        }
                    }
                    for (group in groups) {
                        item(span = { GridItemSpan(maxLineSpan) }, key = "group:${group.label}") {
                            Text(
                                group.label,
                                style = MaterialTheme.typography.titleSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.padding(top = 4.dp),
                            )
                        }
                        items(group.frames, key = { it.id }) { frame ->
                            if (list) {
                                FrameRow(app, frame, plane, open) { openFrame(frame.id) }
                            } else {
                                FrameCard(app, frame, plane, cardAspect, open) { openFrame(frame.id) }
                            }
                        }
                    }
                }
            }
        }
    }
}

private fun emptyHint(plane: PlaneKind) = if (plane == PlaneKind.CLOUD) {
    "Link one that already runs FrameOS, or make a virtual frame. A new board is set up on the web at cloud.frameos.net, and shows up here."
} else {
    "Adopt one that already runs FrameOS, or make a virtual frame. A new board is set up in the backend's web workspace, and shows up here."
}

@Composable
private fun Centered(content: @Composable () -> Unit) {
    // Scrollable, so a pull refreshes an empty list too.
    LazyVerticalGrid(GridCells.Fixed(1), Modifier.fillMaxSize()) {
        item {
            Column(
                Modifier.fillMaxWidth().padding(horizontal = 32.dp, vertical = 96.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) { content() }
        }
    }
}

/** One frame in the compact list: a small picture, its name, its status. */
@Composable
private fun FrameRow(app: AppModel, frame: Frame, plane: PlaneKind, navigate: (Screen) -> Unit, open: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().clickable(onClick = open).padding(vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        // One box for every row: a portrait panel's picture at the row's width was a row three times as tall.
        FramePicture(app, frame, Modifier.width(72.dp), boxAspect = 4.0 / 3.0, corner = 6.dp)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(frame.displayName, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                UpdateTag(app, frame)
            }
            FrameStatusLine(app, frame, plane, navigate)
        }
    }
}

/** One frame as a card: its picture, name and what it is doing. */
@Composable
private fun FrameCard(app: AppModel, frame: Frame, plane: PlaneKind, pictureAspect: Double, navigate: (Screen) -> Unit, open: () -> Unit) {
    OutlinedCard(onClick = open, shape = RoundedCornerShape(16.dp)) {
        Column(Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            FramePicture(app, frame, boxAspect = pictureAspect)
            Column(Modifier.padding(horizontal = 4.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        frame.displayName,
                        style = MaterialTheme.typography.titleMedium,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    UpdateTag(app, frame)
                }
                FrameStatusLine(app, frame, plane, navigate)
            }
        }
    }
}

/** Above the frames while active ones are behind: how many, and the web's "Update all", one frame at a time. */
@Composable
private fun UpdateAllRow(app: AppModel) {
    var confirming by remember { mutableStateOf(false) }
    val waiting = app.framesNeedingUpdate
    Row(
        Modifier.padding(14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Icon(painterResource(R.drawable.ic_download), null, tint = StatusColors.busy)
        Text(
            if (app.updatingAll) "Starting the updates, one frame at a time" else updateWords(app, waiting),
            style = MaterialTheme.typography.bodyMedium,
            fontWeight = FontWeight.Medium,
            modifier = Modifier.weight(1f),
        )
        if (app.updatingAll) {
            CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
        } else {
            OutlinedButton(onClick = { confirming = true }) { Text(if (waiting.size == 1) "Update" else "Update all") }
        }
    }
    if (confirming) {
        AlertDialog(
            onDismissRequest = { confirming = false },
            title = { Text(app.releases?.updateAllTitle(waiting).orEmpty()) },
            text = { Text("A frame restarts once it has the update. One that is asleep takes it when it wakes.") },
            confirmButton = {
                Button(onClick = {
                    confirming = false
                    app.updateAll()
                }) { Text(if (waiting.size == 1) "Update" else "Update all") }
            },
            dismissButton = { TextButton(onClick = { confirming = false }) { Text("Cancel") } },
        )
    }
}

private fun updateWords(app: AppModel, waiting: List<Frame>): String {
    val version = waiting.firstNotNullOfOrNull { app.releases?.offer(it)?.to }?.let { " to FrameOS $it" }.orEmpty()
    return if (waiting.size == 1) "${waiting[0].displayName} can update$version" else "${waiting.size} frames can update$version"
}

/** Which account is showing, a quick switch to another, adding one, and the accounts page. */
@Composable
private fun AccountMenu(accounts: Accounts, state: Accounts.State, addAccount: (PlaneKind) -> Unit) {
    var open by remember { mutableStateOf(false) }
    val current = state.current
    Box {
        IconButton(onClick = { open = true }) {
            Icon(
                painterResource(if (current?.kind == PlaneKind.BACKEND) R.drawable.ic_server else R.drawable.ic_cloud),
                "Account: ${current?.planeLabel.orEmpty()}",
            )
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            for (account in state.accounts) {
                DropdownMenuItem(
                    text = { AccountWords(account) },
                    leadingIcon = {
                        if (account.id == current?.id) Icon(painterResource(R.drawable.ic_check), null) else Box(Modifier.size(24.dp))
                    },
                    onClick = {
                        open = false
                        accounts.activate(account)
                    },
                )
            }
            HorizontalDivider()
            DropdownMenuItem(text = { Text("Add a FrameOS Cloud account") }, onClick = {
                open = false
                addAccount(PlaneKind.CLOUD)
            })
            DropdownMenuItem(text = { Text("Add a self-hosted backend") }, onClick = {
                open = false
                addAccount(PlaneKind.BACKEND)
            })
        }
    }
}

@Composable
private fun AccountWords(account: Account) {
    Column {
        Text(account.planeLabel)
        Text(account.email, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}
