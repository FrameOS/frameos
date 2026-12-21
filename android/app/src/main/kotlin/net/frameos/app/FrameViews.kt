package net.frameos.app

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.util.LruCache
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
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
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import net.frameos.kit.contracts.DeployProgress
import net.frameos.kit.contracts.DeployProgressView
import net.frameos.kit.contracts.FrameStatus
import net.frameos.kit.contracts.FrameTime
import net.frameos.kit.core.ApiError
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.bool
import net.frameos.kit.core.double
import net.frameos.kit.models.Frame
import net.frameos.kit.services.frameImage

/** Pictures by key, decoded, up to 48 MB of them: what a list scrolls back to shows at once. */
private object ImageCache : LruCache<String, Bitmap>(48 * 1024 * 1024) {
    override fun sizeOf(key: String, value: Bitmap): Int = value.allocationByteCount
}

/**
 * A picture from the plane. While a newer one loads ([key] moved) the one
 * before stays; a picture that does not come leaves [placeholder].
 */
@Composable
fun RemoteImage(
    key: String,
    load: suspend () -> ByteArray,
    modifier: Modifier = Modifier,
    contentScale: ContentScale = ContentScale.Fit,
    onAspect: (Double) -> Unit = {},
    placeholder: @Composable () -> Unit,
) {
    var picture by remember { mutableStateOf<Bitmap?>(null) }
    LaunchedEffect(key) {
        ImageCache.get(key)?.let { picture = it }
        val decoded = try {
            val bytes = load()
            withContext(Dispatchers.Default) { BitmapFactory.decodeByteArray(bytes, 0, bytes.size) }
        } catch (_: ApiError) {
            null
        }
        if (decoded != null) {
            ImageCache.put(key, decoded)
            picture = decoded
        }
    }
    val shown = picture
    if (shown == null) {
        Box(modifier) { placeholder() }
    } else {
        LaunchedEffect(shown) { if (shown.height > 0) onAspect(shown.width.toDouble() / shown.height) }
        Image(shown.asImageBitmap(), contentDescription = null, modifier = modifier, contentScale = contentScale)
    }
}

/**
 * The frame's picture at the panel's shape, inside a box of [boxAspect] when
 * it is given (every card of a grid has one), never taller than [maxHeight].
 */
@Composable
fun FramePicture(
    app: AppModel,
    frame: Frame,
    modifier: Modifier = Modifier,
    fresh: Int = 0,
    boxAspect: Double? = null,
    maxHeight: Dp = Dp.Infinity,
    corner: Dp = 10.dp,
) {
    // A frame that does not say its size (a new virtual frame) is drawn at
    // the picture's own shape rather than at 4:3.
    var pictureAspect by remember(frame.id) { mutableStateOf<Double?>(null) }
    val aspect = if (frame.width != null && frame.height != null) frame.aspectRatio else pictureAspect ?: frame.aspectRatio
    val version = app.imageVersions[frame.id] ?: 0
    val service = app.service
    Box(modifier.fillMaxWidth().heightIn(max = maxHeight), contentAlignment = Alignment.Center) {
        val box = Modifier.aspectRatio((boxAspect ?: aspect).toFloat())
        Box(box, contentAlignment = Alignment.Center) {
            val shape = RoundedCornerShape(corner)
            RemoteImage(
                key = "frame:${service?.client?.account?.id}:${frame.id}#$version${if (fresh > 0) "!$fresh" else ""}",
                load = { service?.frameImage(frame, fresh = fresh > 0) ?: throw ApiError(0, "Signed out.") },
                modifier = Modifier.aspectRatio(aspect.toFloat()).clip(shape)
                    .border(1.dp, MaterialTheme.colorScheme.outlineVariant, shape),
                onAspect = { pictureAspect = it },
            ) {
                Box(
                    Modifier.fillMaxSize().background(MaterialTheme.colorScheme.surfaceVariant),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(painterResource(R.drawable.ic_image), null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
        }
    }
}

/** Now, again every 30 seconds: "last seen 2 minutes ago" keeps true while it shows. */
@Composable
fun rememberNow(): Double {
    val now by produceState(FrameTime.nowMs()) {
        while (true) {
            delay(30.seconds)
            value = FrameTime.nowMs()
        }
    }
    return now
}

/** The healthy / busy / trouble dot next to a frame's name. */
@Composable
fun StatusDot(tone: FrameStatus.Tone) {
    val color = when (tone) {
        FrameStatus.Tone.GOOD -> StatusColors.good
        FrameStatus.Tone.BUSY -> StatusColors.busy
        FrameStatus.Tone.WARN -> StatusColors.warn
        FrameStatus.Tone.BAD -> StatusColors.bad
        FrameStatus.Tone.IDLE -> StatusColors.idle
    }
    Box(Modifier.size(9.dp).clip(CircleShape).background(color).clearAndSetSemantics {})
}

/** The deploy bar (the SPA's DeployProgressBar), read from the contract. */
@Composable
fun DeployProgressBar(view: DeployProgressView) {
    val color = when (view.status) {
        DeployProgressView.Status.ERROR -> StatusColors.bad
        DeployProgressView.Status.DONE -> StatusColors.good
        DeployProgressView.Status.RUNNING -> MaterialTheme.colorScheme.primary
    }
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        LinearProgressIndicator(progress = { view.percent / 100f }, color = color, modifier = Modifier.fillMaxWidth())
        Text(
            view.caption,
            style = MaterialTheme.typography.bodySmall,
            color = if (view.status == DeployProgressView.Status.ERROR) StatusColors.bad else MaterialTheme.colorScheme.onSurfaceVariant,
            maxLines = 2,
        )
    }
}

/** The battery as the device reports it in its metrics (`last_metrics`, or a backend's newest reading: [AppModel.batteryMetrics]). */
data class BatteryReading(val percent: Int, val charging: Boolean) {
    companion object {
        fun of(metrics: Map<String, JsonValue>): BatteryReading? {
            val value = metrics["batteryPercent"].double ?: return null
            val charging = metrics["charging"].bool == true
            if (metrics["onBattery"].bool == false && !charging && value <= 0) return null
            return BatteryReading(Math.round(value).toInt().coerceIn(0, 100), charging)
        }
    }
}

/**
 * The lines under a frame's name: what it is doing, its deploy bar, when it
 * was last seen. The charge opens the battery sheet (the SPA's popover);
 * [scenes] and [activeSceneId] are for it, where the page has them.
 */
@Composable
fun FrameStatusLine(
    app: AppModel,
    frame: Frame,
    plane: PlaneKind,
    open: (Screen) -> Unit,
    scenes: List<JsonValue>? = null,
    activeSceneId: String? = null,
) {
    val now = rememberNow()
    val deploy = DeployProgress.view(frame, now = now)
    var showingBattery by rememberSaveable { mutableStateOf(false) }
    LaunchedEffect(frame.id) { app.loadNewestMetrics(frame) }
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            StatusDot(FrameStatus.tone(frame, now))
            Text(FrameStatus.headline(frame, now), style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium)
            BatteryReading.of(app.batteryMetrics(frame))?.let { battery ->
                Text(
                    "${battery.percent}%${if (battery.charging) " charging" else ""}",
                    style = MaterialTheme.typography.bodySmall,
                    color = if (battery.percent <= 15) StatusColors.bad else MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.clip(RoundedCornerShape(4.dp))
                        .clickable(onClickLabel = "Show the battery's history and forecast") { showingBattery = true }
                        .padding(horizontal = 2.dp, vertical = 2.dp),
                )
            }
        }
        if (deploy != null) {
            DeployProgressBar(deploy)
        } else {
            FrameStatus.firmwareUpdate(frame, now)?.percent?.let { percent ->
                LinearProgressIndicator(progress = { percent / 100f }, modifier = Modifier.fillMaxWidth())
            }
        }
        if (deploy?.status != DeployProgressView.Status.RUNNING) {
            Text(
                FrameStatus.activity(frame, plane, now),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
    if (showingBattery) {
        BatterySheet(app, frame.id, plane, scenes, activeSceneId, open) { showingBattery = false }
    }
}

/** A word beside a name: "update", "showing", "on boot". */
@Composable
fun Tag(text: String, color: Color) {
    Text(
        text,
        style = MaterialTheme.typography.labelSmall,
        fontWeight = FontWeight.SemiBold,
        color = color,
        modifier = Modifier.clip(CircleShape).background(color.copy(alpha = 0.12f)).padding(horizontal = 6.dp, vertical = 2.dp),
    )
}

/** "update" beside a frame's name on the list. */
@Composable
fun UpdateTag(app: AppModel, frame: Frame) {
    if (app.waitingUpdate(frame) != null) Tag("update", StatusColors.busy)
}

/** One of the frame page's buttons (Render, Restart, …): it spins until its action is done. */
@Composable
fun ActionTile(title: String, icon: Int, modifier: Modifier = Modifier, action: suspend () -> Unit) {
    var running by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    Surface(
        onClick = {
            if (running) return@Surface
            running = true
            scope.launch {
                try {
                    action()
                } finally {
                    running = false
                }
            }
        },
        enabled = !running,
        shape = RoundedCornerShape(10.dp),
        color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.6f),
        modifier = modifier,
    ) {
        Column(Modifier.padding(vertical = 8.dp), horizontalAlignment = Alignment.CenterHorizontally) {
            Box(Modifier.size(24.dp), contentAlignment = Alignment.Center) {
                if (running) CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp) else Icon(painterResource(icon), null)
            }
            Text(title, style = MaterialTheme.typography.labelMedium)
        }
    }
}
