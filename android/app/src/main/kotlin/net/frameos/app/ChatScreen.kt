package net.frameos.app

import android.content.Context
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.core.content.edit
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import net.frameos.kit.contracts.FrameTime
import net.frameos.kit.core.ApiError
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.get
import net.frameos.kit.core.items
import net.frameos.kit.core.string
import net.frameos.kit.models.ActionOutcome
import net.frameos.kit.services.ChatEvent
import net.frameos.kit.services.ChatMessage
import net.frameos.kit.services.ChatSummary
import net.frameos.kit.services.approveProposal
import net.frameos.kit.services.chat
import net.frameos.kit.services.chatMessages
import net.frameos.kit.services.chats
import net.frameos.kit.services.deleteChat
import net.frameos.kit.services.reportReply

/** One tool the turn ran: its label and how it went (`running`, `done`, `error`). */
data class ChatTool(val label: String, val status: String)

/**
 * One conversation with the AI (docs/ai-chat.md): the same agent loop the
 * web's chat boxes run, on either plane. A turn runs in the app's scope, so
 * it finishes when the page is left. The iOS app's ChatModel.
 */
class ChatModel(private val app: AppModel, chatId: String?, val frameId: String?) : ViewModel() {
    var chatId by mutableStateOf(chatId)
        private set
    var messages by mutableStateOf<List<ChatMessage>>(emptyList())
        private set
    var draft by mutableStateOf("")
    var running by mutableStateOf(false)
        private set
    var tools by mutableStateOf<List<ChatTool>>(emptyList())
        private set
    var error by mutableStateOf<String?>(null)
        private set

    /** Replies reported from here, by their stored id. */
    var reported by mutableStateOf<Set<String>>(emptySet())
        private set
    private var turn: Job? = null

    init {
        val earlier = chatId
        if (earlier != null) {
            viewModelScope.launch {
                val service = app.service ?: return@launch
                messages = try {
                    service.chatMessages(earlier)
                } catch (_: ApiError) {
                    emptyList()
                }
            }
        }
    }

    fun send() {
        val prompt = draft.trim()
        val service = app.service
        if (prompt.isEmpty() || running || service == null) return
        draft = ""
        error = null
        running = true
        tools = emptyList()
        var reply = ChatMessage("assistant", "")
        messages = messages + ChatMessage("user", prompt) + reply
        val frame = frameId?.let { app.frame(it) }
        fun put(changed: ChatMessage) {
            reply = changed
            messages = messages.map { if (it.id == changed.id) changed else it }
        }
        turn = app.background {
            try {
                service.chat(prompt, chatId, frame).collect { event ->
                    when (event) {
                        is ChatEvent.Started -> chatId = event.chatId
                        is ChatEvent.Delta -> put(reply.copy(content = reply.content + event.text))
                        is ChatEvent.Tool -> tools = if (tools.any { it.label == event.label }) {
                            tools.map { if (it.label == event.label) it.copy(status = event.status) else it }
                        } else {
                            tools + ChatTool(event.label, event.status)
                        }
                        is ChatEvent.Proposal -> put(reply.copy(proposals = reply.proposals + event.proposal))
                        is ChatEvent.Done -> put(reply.copy(content = reply.content.ifEmpty { event.reply.orEmpty() }, serverId = event.messageId))
                        is ChatEvent.Failed -> error = event.message
                    }
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                error = failure.message ?: failure.javaClass.simpleName
            } finally {
                if (reply.content.isEmpty() && reply.proposals.isEmpty()) messages = messages.filterNot { it.id == reply.id }
                running = false
            }
            frameId?.let { app.reloadFrame(it) }
        }
    }

    fun stop() {
        turn?.cancel()
        running = false
    }

    /** Report a reply to the FrameOS team (docs/ai-chat.md "Reporting a reply"). */
    fun report(message: ChatMessage, reason: String) {
        val service = app.service ?: return
        val chat = chatId ?: return
        val stored = message.serverId ?: return
        app.launch("Report", {
            service.reportReply(chat, stored, reason.ifBlank { "Reported from the Android app." })
            reported = reported + stored
            ActionOutcome.done("Reported. Thank you.")
        })
    }
}

private const val CONSENT_KEY = "ai.sharing.allowed"

private fun screenPrefs(context: Context) = context.getSharedPreferences("frameos.screens", Context.MODE_PRIVATE)

/** A conversation, or a new one: the messages, what the turn is doing, and the field. The iOS app's ChatView. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ChatScreen(app: AppModel, plane: PlaneKind, screen: Screen.Chat, back: () -> Unit) {
    val model: ChatModel = viewModel { ChatModel(app, screen.chatId, screen.frameId) }
    val context = LocalContext.current
    // Asked once before the first message: the chat's words go to OpenAI.
    var allowed by remember { mutableStateOf(screenPrefs(context).getBoolean(CONSENT_KEY, false)) }
    val focus = remember { FocusRequester() }
    val title = when {
        screen.generating -> "Generate scene"
        screen.frameId != null -> app.frame(screen.frameId)?.displayName ?: "AI"
        else -> "AI"
    }
    val intro = when {
        screen.generating -> "Describe the scene you want, and the AI makes it for this frame."
        screen.frameId == null -> "Ask about your frames, or have a scene made."
        else -> "Ask about this frame, change what it shows, or have a scene made for it."
    }
    val list = rememberLazyListState()
    LaunchedEffect(model.messages.size, model.messages.lastOrNull()?.content, model.running) {
        if (model.messages.isNotEmpty()) list.animateScrollToItem(list.layoutInfo.totalItemsCount.coerceAtLeast(1) - 1)
    }
    LaunchedEffect(allowed) { if (screen.generating && allowed) focus.requestFocus() }
    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text(title, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                navigationIcon = { IconButton(onClick = back) { Icon(painterResource(R.drawable.ic_arrow_back), "Back") } },
            )
        },
    ) { insets ->
        Column(Modifier.fillMaxSize().padding(insets).imePadding(), horizontalAlignment = Alignment.CenterHorizontally) {
            LazyColumn(
                Modifier.weight(1f).fillMaxWidth(),
                state = list,
                contentPadding = PaddingValues(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                if (model.messages.isEmpty()) {
                    item("intro") {
                        Column(Modifier.padding(top = 60.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            Icon(painterResource(R.drawable.ic_sparkles), null, Modifier.size(40.dp), tint = MaterialTheme.colorScheme.primary)
                            Text(intro, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                    }
                }
                // One column of messages on a tablet, not lines across the screen.
                items(model.messages, key = { it.id }) { message -> Box(Modifier.widthIn(max = 720.dp)) { MessageBubble(app, model, plane, message) } }
                if (model.running) {
                    item("running") {
                        Column(Modifier.widthIn(max = 720.dp).fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            for (tool in model.tools) {
                                val mark = when (tool.status) {
                                    "done" -> "✓"
                                    "error" -> "✕"
                                    else -> "…"
                                }
                                Text("$mark ${tool.label}", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                            CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                        }
                    }
                }
                model.error?.let { error -> item("error") { Box(Modifier.widthIn(max = 720.dp).fillMaxWidth()) { Warning(error) } } }
            }
            HorizontalDivider()
            Box(Modifier.widthIn(max = 720.dp)) {
                if (!allowed) {
                    Consent(plane) {
                        screenPrefs(context).edit { putBoolean(CONSENT_KEY, true) }
                        allowed = true
                    }
                } else {
                    Row(Modifier.fillMaxWidth().padding(10.dp), verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedTextField(
                            model.draft, { model.draft = it }, Modifier.weight(1f).focusRequester(focus),
                            placeholder = { Text(if (screen.generating) "Describe a scene" else "Message") },
                            maxLines = 6,
                        )
                        if (model.running) {
                            IconButton(onClick = { model.stop() }) { Icon(painterResource(R.drawable.ic_stop), "Stop") }
                        } else {
                            IconButton(onClick = { model.send() }, enabled = model.draft.isNotBlank()) {
                                Icon(painterResource(R.drawable.ic_send), "Send", tint = MaterialTheme.colorScheme.primary)
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun MessageBubble(app: AppModel, model: ChatModel, plane: PlaneKind, message: ChatMessage) {
    val mine = message.role == "user"
    Column(Modifier.fillMaxWidth(), horizontalAlignment = if (mine) Alignment.End else Alignment.Start, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (message.content.isNotEmpty()) {
            val color = if (mine) MaterialTheme.colorScheme.primary.copy(alpha = 0.15f) else MaterialTheme.colorScheme.surfaceVariant
            SelectionContainer {
                Text(inlineMarkdown(message.content), Modifier.background(color, RoundedCornerShape(14.dp)).padding(10.dp))
            }
        }
        for (proposal in message.proposals) ProposalCard(app, proposal)
        // To the FrameOS team: a backend's AI runs on its owner's own key.
        if (plane == PlaneKind.CLOUD && message.reportable) ReportReply(message.serverId in model.reported) { model.report(message, it) }
    }
}

/** Report under a reply of the AI, in the web's words. */
@Composable
private fun ReportReply(reported: Boolean, report: (String) -> Unit) {
    var asking by rememberSaveable { mutableStateOf(false) }
    if (reported) {
        Text("Reported. Thank you.", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        return
    }
    TextButton(onClick = { asking = true }, contentPadding = PaddingValues(horizontal = 8.dp)) {
        val muted = MaterialTheme.colorScheme.onSurfaceVariant
        Icon(painterResource(R.drawable.ic_flag), null, Modifier.size(16.dp), tint = muted)
        Text("Report", Modifier.padding(start = 6.dp), style = MaterialTheme.typography.bodySmall, color = muted)
    }
    if (asking) {
        ReportDialog("Report this reply", "The FrameOS team gets this reply and your reason.", dismiss = { asking = false }, report = report)
    }
}

/** The cloud chat's "install this scene" card: the AI never installs on its own. */
@Composable
private fun ProposalCard(app: AppModel, proposal: JsonValue) {
    var done by rememberSaveable { mutableStateOf(false) }
    val shape = RoundedCornerShape(12.dp)
    Column(
        Modifier.fillMaxWidth().border(1.dp, MaterialTheme.colorScheme.outlineVariant, shape).padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text(proposal["scene"]["name"].string ?: "A scene", style = MaterialTheme.typography.titleMedium)
        Text("Install on ${proposal["frame"]["name"].string ?: "the frame"}", color = MaterialTheme.colorScheme.onSurfaceVariant)
        val groups = proposal["declared_settings_groups"].items.mapNotNull { it.string }
        if (groups.isNotEmpty()) {
            Text("It uses your API keys for: ${groups.joinToString(", ")}.", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        BusyButton(if (done) "Installed" else "Approve and install", enabled = !done) {
            val service = app.service ?: return@BusyButton
            app.perform("Install") { service.approveProposal(proposal).also { done = true } }
        }
    }
}

/** What the AI chat shares, asked before its first message. */
@Composable
private fun Consent(plane: PlaneKind, allow: () -> Unit) {
    val uri = LocalUriHandler.current
    Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Text("Before you chat", style = MaterialTheme.typography.titleMedium)
        Text(
            if (plane == PlaneKind.CLOUD) {
                "To answer, FrameOS Cloud sends your messages and the details of the frames and scenes you ask about to " +
                    "OpenAI. OpenAI processes them to write the answer."
            } else {
                "To answer, your backend sends your messages and the details of the frames and scenes you ask about to " +
                    "OpenAI, with the OpenAI key set on the backend."
            },
            style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            BusyButton("Allow and chat") { allow() }
            OutlinedButton(onClick = { uri.openUri(Legal.PRIVACY) }) { Text("Privacy policy") }
        }
    }
}

/**
 * The Markdown a reply writes inline, as the iOS app's Text draws it:
 * **bold**, *italic*, `code` and [links](https://…); the rest as written.
 */
fun inlineMarkdown(text: String): AnnotatedString = buildAnnotatedString {
    var at = 0
    while (at < text.length) {
        val match = inlineToken.find(text, at)
        if (match == null) {
            append(text.substring(at))
            break
        }
        append(text.substring(at, match.range.first))
        val (bold, italic, code, words, url) = match.destructured
        when {
            bold.isNotEmpty() -> withStyle(SpanStyle(fontWeight = FontWeight.Bold)) { append(bold) }
            italic.isNotEmpty() -> withStyle(SpanStyle(fontStyle = FontStyle.Italic)) { append(italic) }
            code.isNotEmpty() -> withStyle(SpanStyle(fontFamily = FontFamily.Monospace)) { append(code) }
            else -> withLink(LinkAnnotation.Url(url, TextLinkStyles(SpanStyle(textDecoration = TextDecoration.Underline)))) { append(words) }
        }
        at = match.range.last + 1
    }
}

private val inlineToken = Regex("""\*\*(.+?)\*\*|(?<![*\w])\*(?!\s)(.+?)(?<!\s)\*(?![*\w])|`([^`]+)`|\[([^\]]+)]\((https?://[^)\s]+)\)""")

/** The AI tab: a new conversation, and the earlier ones. */
class ChatsModel(private val app: AppModel) : ViewModel() {
    var chats by mutableStateOf<List<ChatSummary>>(emptyList())
        private set
    var loading by mutableStateOf(false)
        private set

    suspend fun load() {
        val service = app.service ?: return
        loading = true
        try {
            chats = service.chats()
        } catch (_: ApiError) {
        } finally {
            loading = false
        }
    }

    fun delete(chat: ChatSummary) {
        chats = chats.filterNot { it.id == chat.id }
        app.quietly("Could not delete") {
            app.service?.deleteChat(chat.id)
            load()
        }
    }
}

/** The AI tab: earlier conversations and a new one. The iOS app's ChatListView. */
@Composable
fun ChatsScreen(app: AppModel, open: (Screen) -> Unit) {
    val model: ChatsModel = viewModel { ChatsModel(app) }
    // Read again each time the tab shows: a conversation just had may be new.
    LaunchedEffect(Unit) { model.load() }
    Page("AI", back = null, onRefresh = { model.load() }) {
        section("new") { LinkRow("New chat", R.drawable.ic_edit) { open(Screen.Chat(null)) } }
        section("earlier", "Earlier") {
            if (model.chats.isEmpty() && !model.loading) Text("No conversations yet.", color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        for (chat in model.chats) row("chat:${chat.id}") { ChatRow(chat, open = { open(Screen.Chat(chat.id)) }, delete = { model.delete(chat) }) }
    }
}

@Composable
private fun ChatRow(chat: ChatSummary, open: () -> Unit, delete: () -> Unit) {
    var menu by remember { mutableStateOf(false) }
    Row(verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.weight(1f)) { LinkRow(chat.title, detail = FrameTime.relative(chat.updatedAt), onClick = open) }
        Box {
            IconButton(onClick = { menu = true }) { Icon(painterResource(R.drawable.ic_more_vert), "More for ${chat.title}") }
            DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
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
