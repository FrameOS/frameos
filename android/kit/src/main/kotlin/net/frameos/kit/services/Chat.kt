package net.frameos.kit.services

import java.time.ZoneId
import java.util.UUID
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.mapNotNull
import net.frameos.kit.core.ApiClient
import net.frameos.kit.core.ApiError
import net.frameos.kit.core.ApiPaths
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.get
import net.frameos.kit.core.int
import net.frameos.kit.core.items
import net.frameos.kit.core.jsonObject
import net.frameos.kit.core.nonNull
import net.frameos.kit.core.string
import net.frameos.kit.models.ActionOutcome
import net.frameos.kit.models.Frame

/**
 * The AI chat (docs/ai-chat.md): one agent loop with the same NDJSON events on
 * both planes (`chat`, `delta`, `tool`, `scenes`, `proposal`, `done`, `error`,
 * `ping`). The app has no scene editor, so it sends `editor: false` and the
 * model acts through the plane's tools itself; an install the cloud proposes
 * arrives as a `proposal` the person approves here.
 */
sealed interface ChatEvent {
    data class Started(val chatId: String, val turnId: String?) : ChatEvent
    data class Delta(val text: String) : ChatEvent
    data class Tool(val name: String, val label: String, val status: String, val detail: String?) : ChatEvent
    data class Proposal(val proposal: JsonValue) : ChatEvent
    /** [messageId]: the stored reply's, what a report of it names. */
    data class Done(val reply: String?, val messageId: String? = null) : ChatEvent
    data class Failed(val message: String) : ChatEvent

    companion object {
        /** null for what the app does not draw: a ping, scenes (no editor here), a listing. */
        internal fun of(event: JsonValue): ChatEvent? = when (event["type"].string) {
            "chat" -> Started(event["chatId"].string.orEmpty(), event["turnId"].string)
            "delta" -> Delta(event["text"].string.orEmpty())
            "tool" -> {
                val name = event["name"].string.orEmpty()
                Tool(name, event["label"].string ?: name, event["status"].string.orEmpty(), event["detail"].string)
            }
            "proposal" -> Proposal(event)
            "done" -> Done(event["reply"].string, event["messageId"].string)
            "error" -> Failed(event["detail"].string ?: "The AI could not answer.")
            else -> null
        }
    }
}

data class ChatSummary(val id: String, val title: String, val updatedAt: String?, val messageCount: Int)

data class ChatMessage(
    val role: String,
    val content: String,
    val tool: String? = null,
    val proposals: List<JsonValue> = emptyList(),
    val id: String = UUID.randomUUID().toString(),
    /** The id the server stored it under, once it did. */
    val serverId: String? = null,
) {
    /**
     * Whether this is something the AI wrote that the server can find: what
     * Report is for (docs/ai-chat.md "Reporting a reply"; the SPA's
     * `isReportableReply`).
     */
    val reportable: Boolean get() = role == "assistant" && serverId != null && tool != "error" && tool != "log"
}

/**
 * Send a prompt; events stream in as the turn runs. [frame] puts the frame in
 * the model's context (the frame page's chat box).
 */
fun FrameOsService.chat(prompt: String, chatId: String? = null, frame: Frame? = null): Flow<ChatEvent> {
    val body = buildMap {
        put("prompt", JsonValue.Str(prompt))
        put("editor", JsonValue.Bool(false))
        put("timeZone", JsonValue.Str(ZoneId.systemDefault().id))
        chatId?.let { put("chatId", JsonValue.Str(it)) }
        frame?.let {
            put("frameId", if (kind == PlaneKind.BACKEND) JsonValue.Num(it.id.toDoubleOrNull() ?: 0.0) else JsonValue.Str(it.id))
        }
    }
    return client.lines("POST", "/api/ai/chat", body = ApiClient.Body.Json(jsonObject(body))).mapNotNull(ChatEvent::of)
}

suspend fun FrameOsService.chats(frame: Frame? = null): List<ChatSummary> {
    val query = mapOf("limit" to "50", if (frame != null) "frameId" to frame.id else "frameless" to "1")
    return client.get("/api/ai/chats", query)["chats"].items.mapNotNull { chat ->
        ChatSummary(
            id = chat["id"].string ?: return@mapNotNull null,
            title = chat["title"].string.orEmpty().ifEmpty { "Chat" },
            updatedAt = chat["updatedAt"].string,
            messageCount = chat["messageCount"].int ?: 0,
        )
    }
}

suspend fun FrameOsService.chatMessages(chatId: String): List<ChatMessage> =
    client.get("/api/ai/chats/${ApiPaths.segment(chatId)}")["messages"].items.map { message ->
        ChatMessage(
            role = message["role"].string ?: "assistant",
            content = message["content"].string.orEmpty(),
            tool = message["tool"].string,
            proposals = message["payload"]["proposals"].items,
            id = message["id"].string ?: UUID.randomUUID().toString(),
            serverId = message["id"].string,
        )
    }

/**
 * Report a reply of the AI to the FrameOS team, FrameOS Cloud's alone: the
 * server reports its own copy of the message.
 */
suspend fun FrameOsService.reportReply(chatId: String, messageId: String, reason: String) {
    client.post(
        "/api/ai/chats/${ApiPaths.segment(chatId)}/messages/${ApiPaths.segment(messageId)}/report",
        jsonObject("reason" to reason),
    )
}

suspend fun FrameOsService.deleteChat(chatId: String) {
    client.call("DELETE", "/api/ai/chats/${ApiPaths.segment(chatId)}")
}

/**
 * Approve the cloud chat's "install this scene" card: the install route, as
 * the SPA's addCloudFrameStoreScene does.
 */
suspend fun FrameOsService.approveProposal(proposal: JsonValue): ActionOutcome {
    val frameId = proposal["frame"]["id"].string
    val sceneId = proposal["scene"]["id"].string
    if (frameId == null || sceneId == null) throw ApiError(0, "This proposal names no frame or scene.")
    val body = buildMap {
        put("scene_id", JsonValue.Str(sceneId))
        proposal["scene"]["version"].nonNull?.let { put("scene_version", it) }
        proposal["declared_settings_groups"].nonNull?.let { put("settings_groups", it) }
    }
    client.post(framePath(frameId, "/scenes/add"), jsonObject(body))
    return ActionOutcome.queued("Installed; the push lands when the frame reconnects.")
}
