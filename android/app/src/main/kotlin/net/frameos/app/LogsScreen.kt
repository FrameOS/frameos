package net.frameos.app

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.IconToggleButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlinx.coroutines.launch
import net.frameos.kit.contracts.FrameTime
import net.frameos.kit.core.ApiError
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.obj
import net.frameos.kit.core.string
import net.frameos.kit.models.LogLine
import net.frameos.kit.models.MetricSample
import net.frameos.kit.services.LiveEvent
import net.frameos.kit.services.freshMetricsNote
import net.frameos.kit.services.logs
import net.frameos.kit.services.metrics
import net.frameos.kit.services.offersFreshMetrics
import net.frameos.kit.services.requestMetrics

private const val KEPT_LINES = 2000

/** The frame's log: the last 500 lines, then every one the socket brings while the page is open. */
class LogsModel(private val app: AppModel, private val frameId: String) : ViewModel() {
    var lines by mutableStateOf<List<LogLine>>(emptyList())
        private set
    var loading by mutableStateOf(false)
        private set
    var error by mutableStateOf<String?>(null)
        private set

    init {
        viewModelScope.launch { load() }
        viewModelScope.launch {
            app.liveEvents.collect { event ->
                if (event !is LiveEvent.NewLog || event.line.frameId != frameId || lines.any { it.id == event.line.id }) return@collect
                lines = (lines + event.line).takeLast(KEPT_LINES)
            }
        }
    }

    suspend fun load() {
        val service = app.service ?: return
        val frame = app.frame(frameId) ?: return
        loading = true
        try {
            lines = service.logs(frame, limit = 500).sortedBy { it.id }
            error = null
        } catch (failure: ApiError) {
            error = failure.message
        } finally {
            loading = false
        }
    }
}

/** The frame's log, newest at the bottom, live while it is open. The iOS app's LogsView. */
@Composable
fun LogsScreen(app: AppModel, frameId: String, back: () -> Unit) {
    val model: LogsModel = viewModel { LogsModel(app, frameId) }
    var filter by rememberSaveable { mutableStateOf("") }
    var onlyProblems by rememberSaveable { mutableStateOf(false) }
    val shown = model.lines.filter { line ->
        (!onlyProblems || line.isError) && (filter.isBlank() || line.line.contains(filter.trim(), ignoreCase = true))
    }
    val list = rememberLazyListState()
    // The newest line in view as lines come, unless the person scrolled up to
    // read: decided when a scroll ends, by whether it ended at the bottom.
    var follow by remember { mutableStateOf(true) }
    LaunchedEffect(list) {
        snapshotFlow { list.isScrollInProgress }.collect { scrolling -> if (!scrolling) follow = !list.canScrollForward }
    }
    LaunchedEffect(shown.lastOrNull()?.id) {
        // Past the end is the end: the list stops at its last line.
        if (follow && shown.isNotEmpty()) list.scrollToItem(shown.size + 8)
    }
    Page(
        "Logs", back,
        actions = {
            IconToggleButton(checked = onlyProblems, onCheckedChange = { onlyProblems = it }) {
                Icon(
                    painterResource(R.drawable.ic_warning), "Only problems",
                    tint = if (onlyProblems) StatusColors.warn else MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        },
        onRefresh = { model.load() },
        listState = list,
    ) {
        row("filter") {
            OutlinedTextField(
                filter, { filter = it }, Modifier.fillMaxWidth().padding(top = 8.dp, bottom = 8.dp),
                placeholder = { Text("Filter") }, singleLine = true,
                leadingIcon = { Icon(painterResource(R.drawable.ic_search), null) },
            )
        }
        model.error?.let { row("error") { Warning(it) } }
        if (model.loading && model.lines.isEmpty()) {
            row("loading") { Box(Modifier.fillMaxWidth().padding(top = 32.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator() } }
        }
        for (line in shown) row("line:${line.id}") { LogRow(line) }
    }
}

@Composable
private fun LogRow(line: LogLine) {
    val small = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace)
    val error = MaterialTheme.colorScheme.error
    Column(Modifier.fillMaxWidth().padding(vertical = 4.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(timeWords(line.timestamp), style = small, color = MaterialTheme.colorScheme.onSurfaceVariant)
            val event = line.event
            if (event != null) {
                Text(event, style = small, fontWeight = FontWeight.SemiBold, color = if (line.isError) error else MaterialTheme.colorScheme.primary)
            } else if (line.type != "webhook") {
                Text(line.type, style = small, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        SelectionContainer {
            Text(body(line), style = small, color = if (line.isError) error else MaterialTheme.colorScheme.onSurface, maxLines = 8, overflow = TextOverflow.Ellipsis)
        }
    }
}

private fun timeWords(timestamp: String): String {
    val ms = FrameTime.parse(timestamp) ?: return timestamp
    return SimpleDateFormat("HH:mm:ss", Locale.ROOT).format(Date(ms.toLong()))
}

/** A JSON line's fields but its event, sorted, as `key: value`; any other line as it is. */
private fun body(line: LogLine): String {
    val payload = line.payload.obj ?: return line.line
    return (payload - "event").toSortedMap().entries.joinToString("  ") { (key, value) -> "$key: ${value.string ?: value.encode()}" }
}

/** The frame's metrics, then every sample the socket brings while the page is open. */
class MetricsModel(private val app: AppModel, private val frameId: String) : ViewModel() {
    var samples by mutableStateOf<List<MetricSample>>(emptyList())
        private set
    var loading by mutableStateOf(false)
        private set
    var error by mutableStateOf<String?>(null)
        private set

    init {
        viewModelScope.launch { load() }
        viewModelScope.launch {
            app.liveEvents.collect { event ->
                if (event is LiveEvent.NewMetrics && event.frameId == frameId) samples = samples + event.sample
            }
        }
    }

    suspend fun load() {
        val service = app.service ?: return
        val frame = app.frame(frameId) ?: return
        loading = true
        try {
            samples = service.metrics(frame)
            error = null
        } catch (failure: ApiError) {
            error = failure.message
        } finally {
            loading = false
        }
    }

    /** Every numeric reading the frame reports, by name, its points in time order. */
    val series: List<Pair<String, List<Pair<Double, Double>>>>
        get() {
            val keys = samples.flatMap { sample -> sample.metrics.filterValues { it is JsonValue.Num }.keys }.toSortedSet()
            return keys.map { key ->
                key to samples.mapNotNull { sample ->
                    val at = FrameTime.parse(sample.timestamp) ?: return@mapNotNull null
                    val value = (sample.metrics[key] as? JsonValue.Num)?.value ?: return@mapNotNull null
                    at to value
                }
            }
        }
}

/** The frame's metrics over time, one chart per reading. The iOS app's MetricsView. */
@Composable
fun MetricsScreen(app: AppModel, frameId: String, back: () -> Unit) {
    val model: MetricsModel = viewModel { MetricsModel(app, frameId) }
    Page(
        "Metrics", back,
        actions = {
            // A Pico on the cloud sends its metrics as it checks in: nothing to ask.
            if (app.frame(frameId)?.let { app.service?.offersFreshMetrics(it) } != false) {
                IconButton(onClick = {
                    val service = app.service
                    val frame = app.frame(frameId)
                    if (service != null && frame != null) {
                        app.quietly("Metrics") {
                            service.requestMetrics(frame)
                            app.show("Asked the frame for fresh metrics.")
                        }
                    }
                }) { Icon(painterResource(R.drawable.ic_refresh), "Ask the frame for fresh metrics") }
            }
        },
        onRefresh = { model.load() },
    ) {
        model.error?.let { row("error") { Box(Modifier.padding(top = 12.dp)) { Warning(it) } } }
        if (model.samples.isEmpty()) {
            row("empty") {
                Box(Modifier.fillMaxWidth().padding(top = 32.dp), contentAlignment = Alignment.Center) {
                    if (model.loading) CircularProgressIndicator() else Text("No metrics yet.", color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
        }
        app.frame(frameId)?.let { app.service?.freshMetricsNote(it) }?.let { note ->
            row("note") {
                Text(
                    note, Modifier.padding(top = 12.dp),
                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
        for ((key, points) in model.series) {
            section("metric:$key", metricTitle(key)) {
                points.lastOrNull()?.let { (_, value) ->
                    Text(numberWords(value), style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.SemiBold)
                }
                LineChart(points, Modifier.fillMaxWidth().height(120.dp))
            }
        }
    }
}

private fun numberWords(value: Double): String =
    if (value == Math.floor(value) && kotlin.math.abs(value) < 1e15) value.toLong().toString() else String.format(Locale.ROOT, "%.2f", value).trimEnd('0').trimEnd('.')

/** A reading's line over time, the axes its own span. */
@Composable
private fun LineChart(points: List<Pair<Double, Double>>, modifier: Modifier) {
    val color = MaterialTheme.colorScheme.primary
    val grid = MaterialTheme.colorScheme.outlineVariant
    Canvas(modifier) {
        drawLine(grid, Offset(0f, size.height), Offset(size.width, size.height))
        if (points.size < 2) return@Canvas
        val (minX, maxX) = points.minOf { it.first } to points.maxOf { it.first }
        val (minY, maxY) = points.minOf { it.second } to points.maxOf { it.second }
        val spanX = (maxX - minX).takeIf { it > 0 } ?: 1.0
        val spanY = (maxY - minY).takeIf { it > 0 } ?: 1.0
        val path = Path()
        points.forEachIndexed { index, (x, y) ->
            val px = ((x - minX) / spanX * size.width).toFloat()
            val py = (size.height - (y - minY) / spanY * (size.height - 8f) - 4f).toFloat()
            if (index == 0) path.moveTo(px, py) else path.lineTo(px, py)
        }
        drawPath(path, color, style = Stroke(width = 2.dp.toPx()))
    }
}

/** A reading's name: the known ones in words, the rest from camelCase. */
fun metricTitle(key: String): String {
    val known = mapOf(
        "cpuTemperature" to "CPU temperature (°C)", "load" to "Load", "memoryUsage" to "Memory used (%)",
        "batteryPercent" to "Battery (%)", "batteryMillivolts" to "Battery (mV)", "freeHeap" to "Free memory",
        "rssi" to "Wi-Fi signal (dBm)", "uptime" to "Uptime (s)",
    )
    known[key]?.let { return it }
    val words = buildString {
        for (char in key) {
            if (char.isUpperCase() && isNotEmpty()) append(' ')
            append(char)
        }
    }
    return words.take(1).uppercase() + words.drop(1).lowercase()
}
