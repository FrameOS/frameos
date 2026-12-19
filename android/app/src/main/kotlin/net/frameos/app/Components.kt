package net.frameos.app

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SheetState
import androidx.compose.material3.SheetValue
import androidx.compose.material3.Slider
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.rememberSliderState
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.rememberBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewmodel.compose.viewModel
import kotlinx.coroutines.launch
import net.frameos.kit.contracts.FrameSound

/** A form's group: a heading, its fields, a line of help under them (the iOS app's Section). */
@Composable
fun Section(
    title: String? = null,
    footer: String? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    Column(modifier = Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (title != null) {
            Text(title, style = MaterialTheme.typography.titleSmall, color = MaterialTheme.colorScheme.primary)
        }
        content()
        if (footer != null) {
            Text(footer, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

/** Rows at most 540 dp wide, in the middle: a form on a tablet is a phone's width (the iOS app's readableWidth). */
fun Modifier.readableWidth(): Modifier = widthIn(max = 540.dp).padding(horizontal = 20.dp)

/** A [Section] as one item of a page's list. */
fun LazyListScope.section(key: String, title: String? = null, footer: String? = null, content: @Composable ColumnScope.() -> Unit) {
    item(key = key) {
        Box(Modifier.readableWidth().padding(top = 24.dp)) { Section(title, footer, content) }
    }
}

/** One row of a page's list, at the readable width. */
fun LazyListScope.row(key: Any, content: @Composable () -> Unit) {
    item(key = key) { Box(Modifier.readableWidth()) { content() } }
}

/**
 * A page of the app: its title, Back (none on a tab's first page), what the
 * bar holds, and a list of sections in the middle of the screen. [onRefresh]
 * pulls to refresh; the spinner turns only for a pull, never for a load the
 * page started itself.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun Page(
    title: String,
    back: (() -> Unit)?,
    actions: @Composable RowScope.() -> Unit = {},
    onRefresh: (suspend () -> Unit)? = null,
    listState: LazyListState = rememberLazyListState(),
    bottomBar: @Composable () -> Unit = {},
    content: LazyListScope.() -> Unit,
) {
    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text(title, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                navigationIcon = {
                    if (back != null) IconButton(onClick = back) { Icon(painterResource(R.drawable.ic_arrow_back), "Back") }
                },
                actions = actions,
            )
        },
        bottomBar = bottomBar,
    ) { insets ->
        val list: @Composable () -> Unit = {
            LazyColumn(
                Modifier.fillMaxSize(),
                state = listState,
                contentPadding = PaddingValues(bottom = 32.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                content = content,
            )
        }
        if (onRefresh == null) {
            Box(Modifier.fillMaxSize().padding(insets)) { list() }
        } else {
            val scope = rememberCoroutineScope()
            var pulling by remember { mutableStateOf(false) }
            PullToRefreshBox(
                isRefreshing = pulling,
                onRefresh = {
                    pulling = true
                    scope.launch {
                        try {
                            onRefresh()
                        } finally {
                            pulling = false
                        }
                    }
                },
                modifier = Modifier.fillMaxSize().padding(insets),
            ) { list() }
        }
    }
}

/** A page whose thing is not there: a spinner while it may still come, else why not. */
@Composable
fun Missing(title: String, loading: Boolean, words: String, back: () -> Unit) {
    Page(title, back) {
        row("missing") {
            Box(Modifier.fillMaxWidth().padding(top = 48.dp), contentAlignment = Alignment.Center) {
                if (loading) CircularProgressIndicator() else Text(words, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
}

enum class ButtonKind { FILLED, OUTLINED, TEXT, DESTRUCTIVE }

/**
 * A button whose action runs to its end with a spinner in it, and cannot be
 * pressed again meanwhile (the iOS app's AsyncButton). Leaving the page stops
 * the wait, not the action: actions run in the app's scope.
 */
@Composable
fun BusyButton(
    text: String,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    kind: ButtonKind = ButtonKind.FILLED,
    icon: Int? = null,
    action: suspend () -> Unit,
) {
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf(false) }
    val onClick: () -> Unit = {
        busy = true
        scope.launch {
            try {
                action()
            } finally {
                busy = false
            }
        }
    }
    val label: @Composable RowScope.() -> Unit = {
        if (busy) {
            CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp, color = LocalContentColor.current)
        } else if (icon != null) {
            Icon(painterResource(icon), null, Modifier.size(18.dp))
        }
        if (busy || icon != null) Box(Modifier.size(8.dp))
        Text(text, fontWeight = if (kind == ButtonKind.FILLED) FontWeight.SemiBold else null)
    }
    val on = enabled && !busy
    when (kind) {
        ButtonKind.FILLED -> Button(onClick, modifier, enabled = on, content = label)
        ButtonKind.OUTLINED -> OutlinedButton(onClick, modifier, enabled = on, content = label)
        ButtonKind.TEXT -> TextButton(onClick, modifier, enabled = on, content = label)
        ButtonKind.DESTRUCTIVE -> TextButton(
            onClick, modifier, enabled = on,
            colors = ButtonDefaults.textButtonColors(contentColor = MaterialTheme.colorScheme.error),
            content = label,
        )
    }
}

/** A row that opens a page: an icon, a title, what it stands at, and a chevron. */
@Composable
fun LinkRow(title: String, icon: Int? = null, detail: String? = null, enabled: Boolean = true, onClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable(enabled = enabled, onClick = onClick).padding(vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        val tint = if (enabled) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant
        if (icon != null) Icon(painterResource(icon), null, tint = tint)
        Column(Modifier.weight(1f)) {
            Text(title, color = if (enabled) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.onSurfaceVariant)
            if (detail != null) {
                Text(detail, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        Icon(painterResource(R.drawable.ic_chevron_right), null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

/** An on/off setting: the whole row toggles it. */
@Composable
fun SwitchRow(label: String, checked: Boolean, enabled: Boolean = true, onChange: (Boolean) -> Unit) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp)
            .toggleable(value = checked, enabled = enabled, role = Role.Switch, onValueChange = onChange),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(label, Modifier.weight(1f).padding(end = 12.dp))
        Switch(checked = checked, onCheckedChange = null, enabled = enabled)
    }
}

/**
 * A volume, 0 to 100 in steps of 5 (the frame's sound, a Set volume press):
 * the label, a slider, and the number.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun VolumeRow(label: String, volume: Int, enabled: Boolean = true, onChange: (Int) -> Unit) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text(label)
        val state = rememberSliderState(volume.toFloat(), 19, 0f..100f)
        LaunchedEffect(volume) { if (Math.round(state.value) != volume) state.value = volume.toFloat() }
        Slider(state, onValueChange = { value: Float ->
            state.value = value
            onChange(Math.round(value))
        }, modifier = Modifier.weight(1f), enabled = enabled)
        Text("$volume%", Modifier.widthIn(min = 44.dp), textAlign = TextAlign.End)
    }
}

/**
 * The microphone's gain, -12 to 24 dB in steps of 1: the label, a slider,
 * and the number with its sign.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun GainRow(label: String, gain: Int, enabled: Boolean = true, onChange: (Int) -> Unit) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text(label)
        val state = rememberSliderState(gain.toFloat(), 35, -12f..24f)
        LaunchedEffect(gain) { if (Math.round(state.value) != gain) state.value = gain.toFloat() }
        Slider(state, onValueChange = { value: Float ->
            state.value = value
            onChange(Math.round(value))
        }, modifier = Modifier.weight(1f), enabled = enabled)
        Text(FrameSound.gainLabel(gain), Modifier.widthIn(min = 56.dp), textAlign = TextAlign.End)
    }
}

/** A label and its value on one line (the iOS app's LabeledContent). */
@Composable
fun Fact(label: String, value: String) {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Text(label, Modifier.weight(1f))
        Text(value, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

/** Something to heed, in the warning's color. */
@Composable
fun Warning(text: String) {
    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        Icon(painterResource(R.drawable.ic_warning), null, tint = StatusColors.warn, modifier = Modifier.size(20.dp))
        Text(text, color = StatusColors.warn)
    }
}

/** One choice of a [ChoiceRow]: under [group]'s heading when the choices have them. */
data class Choice<T>(val value: T, val label: String, val group: String? = null)

/**
 * A setting picked from a list (the iOS app's Picker in a form): the label,
 * the choice, and a menu of the rest. A long list (the time zones) is a
 * dialog that scrolls, with a search over it.
 */
@Composable
fun <T> ChoiceRow(label: String, choices: List<Choice<T>>, selected: T, enabled: Boolean = true, onSelect: (T) -> Unit) {
    var open by remember { mutableStateOf(false) }
    val current = choices.firstOrNull { it.value == selected }?.label ?: selected?.toString().orEmpty()
    Box {
        Row(
            Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable(enabled = enabled, onClickLabel = label) { open = true },
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(label, Modifier.weight(1f))
            Text(
                current, Modifier.widthIn(max = 220.dp), maxLines = 1, overflow = TextOverflow.Ellipsis,
                color = if (enabled) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Icon(painterResource(R.drawable.ic_arrow_drop_down), null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        if (choices.size > LONG_LIST) {
            if (open) LongChoiceDialog(label, choices, selected, { open = false }) { onSelect(it) }
        } else {
            DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
                var group: String? = null
                for (choice in choices) {
                    if (choice.group != null && choice.group != group) {
                        group = choice.group
                        Text(
                            choice.group, Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                            style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    DropdownMenuItem(
                        text = { Text(choice.label, fontWeight = if (choice.value == selected) FontWeight.SemiBold else null) },
                        onClick = {
                            open = false
                            onSelect(choice.value)
                        },
                    )
                }
            }
        }
    }
}

private const val LONG_LIST = 12

@Composable
private fun <T> LongChoiceDialog(label: String, choices: List<Choice<T>>, selected: T, close: () -> Unit, onSelect: (T) -> Unit) {
    var search by rememberSaveable { mutableStateOf("") }
    val shown = choices.filter { search.isBlank() || it.label.contains(search.trim(), ignoreCase = true) }
    AlertDialog(
        onDismissRequest = close,
        title = { Text(label) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(search, { search = it }, Modifier.fillMaxWidth(), placeholder = { Text("Search") }, singleLine = true)
                LazyColumn(Modifier.heightIn(max = 420.dp)) {
                    items(shown, key = { it.value.toString() }) { choice ->
                        Text(
                            choice.label,
                            Modifier.fillMaxWidth().clickable {
                                close()
                                onSelect(choice.value)
                            }.padding(vertical = 12.dp),
                            fontWeight = if (choice.value == selected) FontWeight.SemiBold else null,
                            color = if (choice.value == selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface,
                        )
                    }
                }
            }
        },
        confirmButton = { TextButton(onClick = close) { Text("Close") } },
    )
}

/** The question before what cannot be undone. */
@Composable
fun ConfirmDialog(title: String, text: String?, button: String, dismiss: () -> Unit, confirm: () -> Unit) {
    AlertDialog(
        onDismissRequest = dismiss,
        title = { Text(title) },
        text = text?.let { { Text(it) } },
        confirmButton = {
            TextButton(onClick = {
                dismiss()
                confirm()
            }) { Text(button, color = MaterialTheme.colorScheme.error, fontWeight = FontWeight.SemiBold) }
        },
        dismissButton = { TextButton(onClick = dismiss) { Text("Cancel") } },
    )
}

/** A name asked for (a new folder, a rename): [done] gets it trimmed, never empty. */
@Composable
fun NameDialog(title: String, initial: String, button: String, dismiss: () -> Unit, done: (String) -> Unit) {
    var name by rememberSaveable { mutableStateOf(initial) }
    AlertDialog(
        onDismissRequest = dismiss,
        title = { Text(title) },
        text = { OutlinedTextField(name, { name = it }, label = { Text("Name") }, singleLine = true) },
        confirmButton = {
            TextButton(onClick = {
                dismiss()
                done(name.trim())
            }, enabled = name.isNotBlank()) { Text(button) }
        },
        dismissButton = { TextButton(onClick = dismiss) { Text("Cancel") } },
    )
}

/** What a page holds while it is open (a form's edits): kept through a turn of the phone, gone with the page. */
class PageState : ViewModel() {
    private val values = HashMap<String, MutableState<*>>()

    @Suppress("UNCHECKED_CAST")
    fun <T> state(key: String, init: () -> T): MutableState<T> = values.getOrPut(key) { mutableStateOf(init()) } as MutableState<T>
}

/** [init] once for the page, then the same state for as long as the page is on the stack. */
@Composable
fun <T> rememberPageState(key: String, init: () -> T): MutableState<T> {
    val page: PageState = viewModel { PageState() }
    return remember(page, key) { page.state(key, init) }
}

/**
 * A sheet that opens whole and closes, never half open (the iOS app's
 * sheets). Material's second argument is the values a sheet may take: a
 * sheet without Expanded among them crashes as it opens.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun rememberWholeSheetState(): SheetState =
    rememberBottomSheetState(initialValue = SheetValue.Hidden, enabledValues = setOf(SheetValue.Hidden, SheetValue.Expanded))
