package net.frameos.kit.services

import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.channels.trySendBlocking
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.flow
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.get
import net.frameos.kit.core.obj
import net.frameos.kit.core.string
import net.frameos.kit.models.LogLine
import net.frameos.kit.models.MetricSample
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener

/**
 * A message from the plane's live socket (the SPA's socketLogic.tsx):
 * `{"event": name, "data": {...}}` on both planes.
 */
sealed interface LiveEvent {
    /** A frame row changed. A backend often sends only the keys that did: merge by id. */
    data class UpdateFrame(val patch: Map<String, JsonValue>) : LiveEvent
    data class NewFrame(val frame: Map<String, JsonValue>) : LiveEvent
    data class DeleteFrame(val id: String) : LiveEvent
    data class NewLog(val line: LogLine) : LiveEvent
    data class NewMetrics(val frameId: String, val sample: MetricSample) : LiveEvent

    /** A new picture (backend `frame_rendered` / `new_scene_image`). */
    data class Rendered(val frameId: String) : LiveEvent

    /** The socket (re)connected: refetch what is on screen (`socketReconnected`). */
    data object Connected : LiveEvent

    /** It closed, and is tried again: poll meanwhile. */
    data object Disconnected : LiveEvent

    companion object {
        internal fun of(message: JsonValue): LiveEvent? {
            val data = message["data"] ?: message["payload"]
            return when (message["event"].string) {
                "update_frame" -> data.obj?.let(::UpdateFrame)
                "new_frame" -> data.obj?.let(::NewFrame)
                "delete_frame" -> data["id"].string?.let(::DeleteFrame)
                "new_log" -> data.obj?.let { NewLog(LogLine(it)) }
                "new_metrics" -> data.obj?.let { NewMetrics(it["frame_id"].string.orEmpty(), MetricSample(it)) }
                "frame_rendered", "new_scene_image" -> (data["frameId"].string ?: data["frame_id"].string)?.let(::Rendered)
                else -> null
            }
        }
    }
}

/**
 * The plane's live socket for as long as it is collected (while the app is in
 * front), reconnecting with a backoff. Both planes authenticate the socket
 * with the session cookie alone; when that is gone (a backend signed in with a
 * token whose login cookie expired) it stays disconnected, and the app polls.
 */
fun FrameOsService.liveUpdates(): Flow<LiveEvent> = flow {
    var wait = 1
    while (true) {
        var opened = false
        connection().collect {
            if (it is LiveEvent.Connected) opened = true
            emit(it)
        }
        if (opened) emit(LiveEvent.Disconnected)
        wait = if (opened) 1 else minOf(wait * 2, 60)
        delay(wait.seconds)
    }
}

/** One connection, until it closes. */
private fun FrameOsService.connection(): Flow<LiveEvent> = callbackFlow {
    var connected = false
    val socket = client.socketClient().newWebSocket(
        client.socketRequest(),
        object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                // Both planes answer "ping" with a pong: the first one says the
                // socket is taken (a backend sends nothing else until something
                // happens, and closes one it does not know the cookie of).
                webSocket.send("ping")
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (!connected) {
                    connected = true
                    trySendBlocking(LiveEvent.Connected)
                }
                JsonValue.parseOrNull(text)?.let(LiveEvent::of)?.let { trySendBlocking(it) }
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(code, null)
                close()
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                close()
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                close()
            }
        },
    )
    awaitClose { socket.cancel() }
}
