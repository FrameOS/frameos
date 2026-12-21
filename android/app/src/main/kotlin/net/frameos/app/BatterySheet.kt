package net.frameos.app

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberSliderState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.drawText
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale
import kotlin.math.ceil
import kotlin.math.roundToInt
import net.frameos.kit.contracts.BatteryAnalysis
import net.frameos.kit.contracts.BatteryForecastResult
import net.frameos.kit.contracts.BatteryMetric
import net.frameos.kit.contracts.BatteryModel
import net.frameos.kit.contracts.BatteryPoint
import net.frameos.kit.contracts.BatteryTone
import net.frameos.kit.contracts.FrameTime
import net.frameos.kit.contracts.RenderOnServer
import net.frameos.kit.contracts.couldRenderOnServer
import net.frameos.kit.core.ApiError
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.models.Frame
import net.frameos.kit.services.activeSceneId
import net.frameos.kit.services.batteryHistory

/*
 * What the battery has been doing and how long it will last: the SPA's
 * battery popover (FrameBatteryPopover.tsx), opened from the charge on a
 * frame's status line; the iOS app's BatterySheet. The model and its words
 * are the kit's (BatteryModel, replaying docs/battery-fixtures.json); this is
 * the page.
 */

/** The charge band's color, the SPA's (`toneFill`). */
val BatteryTone.color: Color
    get() = when (this) {
        BatteryTone.FULL, BatteryTone.OK -> Color(0xFF10B981)
        BatteryTone.LOW -> Color(0xFFF59E0B)
        BatteryTone.CRITICAL -> Color(0xFFEF4444)
    }

/** The slider's pick and rendering on the server, in the SPA's blue. */
private val PickedColor = Color(0xFF3B82F6)

/** "Dec 21": a day as the SPA's popover writes it. */
private fun day(ms: Double): String = SimpleDateFormat("MMM d", Locale.getDefault()).format(Date(ms.toLong()))

/**
 * The battery sheet of a frame. [scenes] and [activeSceneId] are the frame's
 * scenes and the one showing, when the page that opens it has them (a
 * frame's page): its re-render interval comes from them.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun BatterySheet(
    app: AppModel,
    frameId: String,
    plane: PlaneKind,
    scenes: List<JsonValue>?,
    activeSceneId: String?,
    open: (Screen) -> Unit,
    dismiss: () -> Unit,
) {
    var metrics by remember { mutableStateOf<List<BatteryMetric>>(emptyList()) }
    var loaded by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    // The slider's pick; null is the cadence measured.
    var selectedCycle by remember { mutableStateOf<Double?>(null) }
    LaunchedEffect(frameId) {
        val service = app.service
        val frame = app.frame(frameId)
        if (service != null && frame != null) {
            try {
                metrics = service.batteryHistory(frame)
                error = null
            } catch (failure: ApiError) {
                error = failure.message
            }
        }
        loaded = true
    }
    val frame = app.frame(frameId) ?: return
    val now = rememberNow()
    val analysis = remember(metrics, frame) { BatteryModel.analyze(metrics, frame.raw) }
    val options = BatteryModel.cycleOptions(analysis.cadence.cycleSeconds)
    val observed = BatteryModel.nearestCycleOption(options, analysis.cadence.cycleSeconds)
    val selected = selectedCycle?.takeIf { it in options } ?: observed
    val current = BatteryModel.forecast(analysis, observed, now)
    val picked = if (selected == observed) current else BatteryModel.forecast(analysis, selected, now)
    val percent = analysis.latest?.percent ?: BatteryReading.of(app.batteryMetrics(frame))?.percent?.toDouble() ?: 0.0
    val tone = BatteryTone.of(percent)
    val go = { screen: Screen ->
        dismiss()
        open(screen)
    }

    ModalBottomSheet(onDismissRequest = dismiss) {
        Column(
            Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 20.dp).padding(bottom = 16.dp).navigationBarsPadding(),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            error?.let { Warning(it) }
            Header(analysis, percent, tone, now)
            Facts(app, frame, analysis, loading = !loaded, scenes = scenes, activeSceneId = activeSceneId)
            BatteryChart(analysis, current, if (selected == observed) null else picked, tone, now)
            ForecastControls(analysis, !loaded, options, observed, selected, current, picked) { cycle ->
                selectedCycle = if (cycle == observed) null else cycle
            }
            ServerRenderOffer(frame, analysis, plane, selected, now) { go(Screen.FramePart(frameId, Screen.Part.SETTINGS)) }
            HorizontalDivider()
            Row(horizontalArrangement = Arrangement.SpaceBetween, modifier = Modifier.fillMaxWidth()) {
                TextButton(onClick = { go(Screen.FramePart(frameId, Screen.Part.METRICS)) }) { Text("Open metrics") }
                TextButton(onClick = { go(Screen.FramePart(frameId, Screen.Part.SETTINGS)) }) { Text("Power settings") }
            }
        }
    }
}

@Composable
private fun Header(analysis: BatteryAnalysis, percent: Double, tone: BatteryTone, now: Double) {
    val status = BatteryModel.powerStatus(analysis.latest)
    val latest = analysis.latest
    val volts = latest?.millivolts?.let { BatteryModel.voltsText(it) + " · " }.orEmpty()
    val read = latest?.let { "read ${FrameTime.relative(it.t, now) ?: "just now"}" } ?: "from the last check-in"
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(14.dp)) {
        BatteryGlyph(percent, tone.color, pluggedIn = status != null)
        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("${BatteryModel.jsNumberText(percent)}%", style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.SemiBold)
                Text(
                    BatteryModel.statusWord(status, tone),
                    style = MaterialTheme.typography.labelLarge,
                    fontWeight = FontWeight.SemiBold,
                    color = tone.color,
                    modifier = Modifier.padding(bottom = 3.dp),
                )
            }
            Text(
                volts + read,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

/** A large battery, filled to its charge in the band's color, with a bolt on external power. */
@Composable
private fun BatteryGlyph(percent: Double, color: Color, pluggedIn: Boolean) {
    val outline = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.55f)
    val boltEdge = MaterialTheme.colorScheme.scrim
    // The SPA's 64 × 32 drawing: body 56 × 28 at (1, 2), cap 4 × 12, fill inset by 4.
    Canvas(Modifier.size(72.dp, 36.dp)) {
        val unit = size.width / 64f
        drawRoundRect(outline, Offset(1 * unit, 2 * unit), Size(56 * unit, 28 * unit), CornerRadius(5 * unit), style = Stroke(2 * unit))
        drawRoundRect(outline, Offset(59 * unit, 10 * unit), Size(4 * unit, 12 * unit), CornerRadius(1.5f * unit))
        val fill = (48 * percent.coerceIn(0.0, 100.0) / 100).toFloat()
        drawRoundRect(color, Offset(5 * unit, 6 * unit), Size(fill * unit, 20 * unit), CornerRadius(2.5f * unit))
        if (pluggedIn) {
            val bolt = Path().apply {
                val points = listOf(33f to 4f, 23f to 18f, 30f to 18f, 27f to 28f, 38f to 13f, 31f to 13f)
                points.forEachIndexed { index, (x, y) -> if (index == 0) moveTo(x * unit, y * unit) else lineTo(x * unit, y * unit) }
                close()
            }
            drawPath(bolt, Color.White)
            drawPath(bolt, boltEdge, style = Stroke(1 * unit, join = StrokeJoin.Round))
        }
    }
}

/** What was measured, beside what the owner set. */
@Composable
private fun Facts(
    app: AppModel,
    frame: Frame,
    analysis: BatteryAnalysis,
    loading: Boolean,
    scenes: List<JsonValue>?,
    activeSceneId: String?,
) {
    // An empty list is one still loading: the frame's own row stands in.
    val settings = BatteryModel.wakeSettings(
        frame.raw, scenes?.takeIf { it.isNotEmpty() }, activeSceneId ?: app.service?.activeSceneId(frame),
    )
    // The check-ins only happen while the frame sleeps between renders.
    val checkIn = if (analysis.deepSleep) settings.checkInSeconds else null
    val placeholder = if (loading) "…" else "—"
    val cadence = analysis.cadence
    val wakeCause = analysis.latest?.wakeCause?.let { " · woke by $it" }.orEmpty()
    val segment = analysis.segment
    val facts = buildList {
        add("Wakes up" to (cadence.cycleSeconds?.let { "every ${BatteryModel.formatCycle(it)}" } ?: placeholder))
        add("Awake per wake" to (cadence.awakeSeconds?.let { "${it.roundToInt()} s$wakeCause" } ?: placeholder))
        settings.renderSeconds?.let { add("Re-renders" to "every ${BatteryModel.formatCycle(it)}") }
        checkIn?.let { add("Checks in" to "every ${BatteryModel.formatCycle(it)}") }
        add("Drain" to (analysis.drainPerDay?.let { BatteryModel.formatDrain(it) } ?: placeholder))
        val count = analysis.samples.size
        add(
            "Since last charge" to when {
                segment != null -> "${day(segment.start)} · ${BatteryModel.jsNumberText(segment.startPercent)}% → " +
                    "${BatteryModel.jsNumberText(segment.endPercent)}%"
                count > 0 -> "$count reading${if (count == 1) "" else "s"}"
                else -> placeholder
            },
        )
    }
    Column(
        Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.5f), RoundedCornerShape(10.dp))
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        for (pair in facts.chunked(2)) {
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                for ((label, value) in pair) {
                    Column(Modifier.weight(1f)) {
                        Text(
                            label.uppercase(),
                            style = MaterialTheme.typography.labelSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        Text(value, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                }
                if (pair.size == 1) Spacer(Modifier.weight(1f))
            }
        }
        if (segment != null) {
            val misreads = analysis.misreadCount
            Text(
                "${segment.samples.size} readings on battery" +
                    (if (misreads > 0) ", $misreads misread${if (misreads == 1) "" else "s"} ignored" else "") + ".",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

/**
 * Charge over time, the history drawn solid and the forecasts dashed from
 * the newest reading down to empty: the cadence measured in the band's
 * color, the slider's pick in blue. A day past the further forecast (or a
 * day of nothing) is the right edge, so the axis always has room.
 */
@Composable
private fun BatteryChart(
    analysis: BatteryAnalysis,
    current: BatteryForecastResult?,
    picked: BatteryForecastResult?,
    tone: BatteryTone,
    now: Double,
) {
    val measurer = rememberTextMeasurer()
    val ink = MaterialTheme.colorScheme.onSurface
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    val labelStyle = TextStyle(fontSize = 10.sp, color = muted)
    val points = remember(analysis) { BatteryModel.chartPoints(analysis.samples) }
    val (start, end) = BatteryModel.chartWindow(analysis, listOf(current, picked), now)
    val latest = analysis.latest
    Canvas(
        Modifier.fillMaxWidth().height(150.dp).semantics { contentDescription = "Battery charge history and forecast" },
    ) {
        val left = 34.dp.toPx()
        val right = 6.dp.toPx()
        val top = 8.dp.toPx()
        val bottom = 20.dp.toPx()
        val width = size.width - left - right
        val height = size.height - top - bottom
        fun x(t: Double) = (left + (t - start) / (end - start) * width).toFloat()
        fun y(p: Double) = (top + (1 - p / 100) * height).toFloat()

        for (level in listOf(0, 50, 100)) {
            drawLine(ink.copy(alpha = if (level == 0) 0.3f else 0.12f), Offset(left, y(level.toDouble())), Offset(size.width - right, y(level.toDouble())))
            val label = measurer.measure("$level%", labelStyle)
            drawText(label, topLeft = Offset(left - 5.dp.toPx() - label.size.width, y(level.toDouble()) - label.size.height / 2f))
        }
        // Date ticks: one every whole day that fits, thinned to at most six.
        val dayMs = 24 * 3_600_000.0
        val tickEvery = maxOf(1, ceil((end - start) / dayMs / 6).toInt())
        val firstDay = Calendar.getInstance().apply {
            timeInMillis = start.toLong()
            set(Calendar.HOUR_OF_DAY, 0)
            set(Calendar.MINUTE, 0)
            set(Calendar.SECOND, 0)
            set(Calendar.MILLISECOND, 0)
        }
        while (firstDay.timeInMillis <= end) {
            val t = firstDay.timeInMillis.toDouble()
            if (t >= start) {
                val label = measurer.measure(day(t), labelStyle)
                drawText(label, topLeft = Offset(x(t) - label.size.width / 2f, size.height - label.size.height))
            }
            firstDay.add(Calendar.DAY_OF_MONTH, tickEvery)
        }
        val dashes = PathEffect.dashPathEffect(floatArrayOf(2.dp.toPx(), 3.dp.toPx()))
        drawLine(ink.copy(alpha = 0.35f), Offset(x(now), top), Offset(x(now), top + height), pathEffect = dashes)
        drawText(measurer.measure("now", labelStyle.copy(fontSize = 9.sp)), topLeft = Offset(x(now) + 3.dp.toPx(), top))

        if (points.isEmpty()) {
            val label = measurer.measure("No readings yet", labelStyle.copy(fontSize = 11.sp))
            drawText(label, topLeft = Offset(left + (width - label.size.width) / 2f, top + (height - label.size.height) / 2f))
        } else {
            val history = Path()
            points.forEachIndexed { index, sample ->
                if (index == 0) history.moveTo(x(sample.t), y(sample.percent)) else history.lineTo(x(sample.t), y(sample.percent))
            }
            drawPath(history, tone.color, style = Stroke(1.75.dp.toPx(), join = StrokeJoin.Round))
        }
        forecastLine(BatteryModel.forecastLine(current, latest, end), tone.color.copy(alpha = 0.8f), ::x, ::y)
        forecastLine(BatteryModel.forecastLine(picked, latest, end), PickedColor, ::x, ::y)
        latest?.let { drawCircle(tone.color, 2.5.dp.toPx(), Offset(x(it.t), y(it.percent))) }
    }
}

private fun DrawScope.forecastLine(
    line: Pair<BatteryPoint, BatteryPoint>?,
    color: Color,
    x: (Double) -> Float,
    y: (Double) -> Float,
) {
    if (line == null) return
    drawLine(
        color, Offset(x(line.first.t), y(line.first.percent)), Offset(x(line.second.t), y(line.second.percent)),
        strokeWidth = 1.5.dp.toPx(), pathEffect = PathEffect.dashPathEffect(floatArrayOf(4.dp.toPx(), 3.dp.toPx())),
    )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ForecastControls(
    analysis: BatteryAnalysis,
    loading: Boolean,
    options: List<Double>,
    observed: Double,
    selected: Double,
    current: BatteryForecastResult?,
    picked: BatteryForecastResult?,
    select: (Double) -> Unit,
) {
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    if (current == null) {
        Text(BatteryModel.reasonText(analysis.reason, loading), style = MaterialTheme.typography.bodyMedium, color = muted)
        return
    }
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(
                buildAnnotatedString {
                    withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) {
                        append("At this pace: ${BatteryModel.formatRemaining(current.hoursRemaining)} left")
                    }
                    if (current.hoursRemaining < BatteryModel.MAX_FORECAST_HOURS) {
                        withStyle(SpanStyle(color = muted)) { append(" · empty around ${day(current.emptyAt)}") }
                    }
                },
                style = MaterialTheme.typography.bodyMedium,
            )
            Text(BatteryModel.basis(analysis), style = MaterialTheme.typography.bodySmall, color = muted)
        }
        if (!analysis.deepSleep) {
            Text(
                "Deep sleep is off, so the frame stays awake between renders and the refresh interval barely changes the drain. " +
                    "Turn on deep sleep in Power settings to trade refreshes for battery life.",
                style = MaterialTheme.typography.bodySmall,
                color = muted,
            )
            return@Column
        }
        val isCurrent = selected == observed
        val ratio = (picked?.hoursRemaining ?: 0.0) / maxOf(1.0, current.hoursRemaining)
        Column(
            Modifier.fillMaxWidth().border(1.dp, MaterialTheme.colorScheme.outlineVariant, RoundedCornerShape(10.dp))
                .padding(horizontal = 12.dp, vertical = 8.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    buildAnnotatedString {
                        append("If it woke ")
                        withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) { append("every ${BatteryModel.formatCycle(selected)}") }
                        if (isCurrent) withStyle(SpanStyle(color = muted)) { append(" (as now)") }
                    },
                    style = MaterialTheme.typography.bodyMedium,
                    modifier = Modifier.weight(1f),
                )
                Text(
                    buildAnnotatedString {
                        withStyle(SpanStyle(fontWeight = FontWeight.SemiBold, color = if (isCurrent) Color.Unspecified else PickedColor)) {
                            append(picked?.let { BatteryModel.formatRemaining(it.hoursRemaining) } ?: "—")
                        }
                        if (!isCurrent && picked != null) withStyle(SpanStyle(color = muted)) { append(" · ${BatteryModel.ratioText(ratio)}") }
                    },
                    style = MaterialTheme.typography.bodyMedium,
                )
            }
            val index = options.indexOf(selected).coerceAtLeast(0).toFloat()
            // A new state when the stops change (the measured cadence comes in with the history).
            key(options) {
                val state = rememberSliderState(index, (options.size - 2).coerceAtLeast(0), 0f..(options.size - 1).coerceAtLeast(1).toFloat())
                LaunchedEffect(index) { if (state.value.roundToInt().toFloat() != index) state.value = index }
                Slider(
                    state,
                    onValueChange = { value: Float ->
                        state.value = value
                        select(options[value.roundToInt().coerceIn(0, options.size - 1)])
                    },
                    colors = SliderDefaults.colors(thumbColor = PickedColor, activeTrackColor = PickedColor),
                    modifier = Modifier.semantics { contentDescription = "Wake interval for the forecast" },
                )
            }
            Row {
                Text(BatteryModel.formatCycle(options.first()), style = MaterialTheme.typography.labelSmall, color = muted, modifier = Modifier.weight(1f))
                Text(BatteryModel.formatCycle(options.last()), style = MaterialTheme.typography.labelSmall, color = muted)
            }
            if (!isCurrent && picked != null) {
                Text(
                    "${BatteryModel.formatDrain(picked.drainPerDay)} · empty around ${day(picked.emptyAt)}. " +
                        "Set the scene's refresh interval to make it so.",
                    style = MaterialTheme.typography.bodySmall,
                    color = muted,
                    modifier = Modifier.padding(top = 4.dp),
                )
            }
        }
    }
}

/**
 * How long the battery would last if the frame's plane drew its pictures,
 * shown when the frame renders its scenes itself, deep-sleeps and would gain
 * at least SERVER_RENDER_MIN_GAIN. The link opens the settings, where
 * "Render scenes" is.
 */
@Composable
private fun ServerRenderOffer(frame: Frame, analysis: BatteryAnalysis, plane: PlaneKind, cycleSeconds: Double, now: Double, openSettings: () -> Unit) {
    if (!RenderOnServer.couldRenderOnServer(frame.raw, plane)) return
    val offer = BatteryModel.serverRenderForecast(analysis, cycleSeconds, now) ?: return
    if (offer.gain < BatteryModel.SERVER_RENDER_MIN_GAIN) return
    val serverName = if (plane == PlaneKind.CLOUD) "FrameOS Cloud" else "the backend"
    val extra = offer.server.hoursRemaining - offer.current.hoursRemaining
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    Column(
        Modifier.fillMaxWidth().background(PickedColor.copy(alpha = 0.05f), RoundedCornerShape(10.dp))
            .border(1.dp, PickedColor.copy(alpha = 0.3f), RoundedCornerShape(10.dp)).padding(horizontal = 12.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                buildAnnotatedString {
                    append("Rendered on ")
                    withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) { append(serverName) }
                },
                style = MaterialTheme.typography.bodyMedium,
                modifier = Modifier.weight(1f),
            )
            Text(
                buildAnnotatedString {
                    withStyle(SpanStyle(fontWeight = FontWeight.SemiBold, color = PickedColor)) {
                        append(BatteryModel.formatRemaining(offer.server.hoursRemaining))
                    }
                    if (extra >= 1) withStyle(SpanStyle(color = muted)) { append(" · ${BatteryModel.formatExtra(extra)} more") }
                },
                style = MaterialTheme.typography.bodyMedium,
            )
        }
        Text(
            BatteryModel.serverRenderText(offer, serverName, cloud = plane == PlaneKind.CLOUD),
            style = MaterialTheme.typography.bodySmall,
            color = muted,
        )
        TextButton(onClick = openSettings, contentPadding = PaddingValues(0.dp)) {
            Text("Render on the server", color = PickedColor, fontWeight = FontWeight.SemiBold)
        }
    }
}
