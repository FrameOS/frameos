package net.frameos.app

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedSecureTextField
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import kotlinx.coroutines.launch
import net.frameos.kit.core.Account
import net.frameos.kit.core.ApiError
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.double
import net.frameos.kit.core.get
import net.frameos.kit.core.int
import net.frameos.kit.core.obj
import net.frameos.kit.core.string
import net.frameos.kit.models.ActionOutcome
import net.frameos.kit.services.Accounts
import net.frameos.kit.services.accountSummary
import net.frameos.kit.services.cloudAccountHasPassword
import net.frameos.kit.services.saveServiceSettings
import net.frameos.kit.services.serviceSettings

/** The app's own legal pages: FrameOS Cloud's (also for a self-hosted backend, whose data never reaches FrameOS). */
object Legal {
    const val PRIVACY = "https://cloud.frameos.net/legal/privacy"
    const val TERMS = "https://cloud.frameos.net/legal/terms"
}

/** The Settings tab: the accounts, this account's plan, keys and deletion, and about. The iOS app's SettingsView. */
@Composable
fun SettingsScreen(app: AppModel, accounts: Accounts, state: Accounts.State, open: (Screen) -> Unit, addAccount: (PlaneKind) -> Unit) {
    val current = state.current ?: return
    val uri = LocalUriHandler.current
    val scope = rememberCoroutineScope()
    var leaving by rememberSaveable { mutableStateOf<String?>(null) }
    val summary by produceState<JsonValue?>(null, current.id) {
        value = try {
            app.service?.accountSummary()
        } catch (_: ApiError) {
            null
        }
    }
    Page("Settings", back = null) {
        section("accounts", "Accounts") {
            for (account in state.accounts) {
                AccountRow(account, account.id == current.id, select = { accounts.activate(account) }, signOut = { leaving = account.id })
            }
            LinkRow("Add a FrameOS Cloud account", R.drawable.ic_add) { addAccount(PlaneKind.CLOUD) }
            LinkRow("Add a self-hosted backend", R.drawable.ic_server) { addAccount(PlaneKind.BACKEND) }
        }

        section("account", "This account") {
            Fact("Signed in as", current.email)
            val usage = summary["usage"]
            if (current.kind == PlaneKind.CLOUD) usage["plan"]["name"].string?.let { Fact("Plan", it) }
            usage["frames"]?.let { frames -> Fact("Frames", "${frames["count"].int ?: 0} of ${frames["max_count"].int ?: 0}") }
            usage["photos"]?.let { photos ->
                val max = photos["max_bytes"].double ?: 0.0
                if (max > 0) Fact("Photos", "${byteWords((photos["bytes"].double ?: 0.0).toLong())} of ${byteWords(max.toLong())}")
            }
            LinkRow("API keys for scenes", R.drawable.ic_key) { open(Screen.ServiceKeys) }
            LinkRow("Open the web workspace", R.drawable.ic_open_in_new) {
                val workspace = if (current.kind == PlaneKind.CLOUD) current.baseUrl.newBuilder().addPathSegment("frames").build() else current.baseUrl
                uri.openUri(workspace.toString())
            }
            // No plan or billing link: a free companion to a paid web service shows no calls to buy.
            if (current.kind == PlaneKind.CLOUD) {
                BusyButton("Delete account", kind = ButtonKind.DESTRUCTIVE, icon = R.drawable.ic_delete) { open(Screen.DeleteAccount(current.id)) }
            }
        }

        section("about", "About") {
            Fact("App version", BuildConfig.VERSION_NAME)
            LinkRow("frameos.net", R.drawable.ic_open_in_new) { uri.openUri("https://frameos.net") }
            LinkRow("Source code", R.drawable.ic_open_in_new) { uri.openUri("https://github.com/FrameOS/frameos") }
            LinkRow("Privacy policy", R.drawable.ic_open_in_new) { uri.openUri(Legal.PRIVACY) }
            LinkRow("Terms", R.drawable.ic_open_in_new) { uri.openUri(Legal.TERMS) }
        }
    }

    state.accounts.firstOrNull { it.id == leaving }?.let { account ->
        ConfirmDialog(
            "Sign out of ${account.planeLabel}?",
            if (account.kind == PlaneKind.BACKEND) "The app's API token for this backend is revoked." else "The app's session ends; your frames keep running.",
            "Sign out",
            dismiss = { leaving = null },
        ) { scope.launch { accounts.signOut(account) } }
    }
}

@Composable
private fun AccountRow(account: Account, shown: Boolean, select: () -> Unit, signOut: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 56.dp).clickable(onClickLabel = "Show ${account.planeLabel}", onClick = select),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Icon(
            painterResource(if (account.kind == PlaneKind.CLOUD) R.drawable.ic_cloud else R.drawable.ic_server), null,
            tint = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Column(Modifier.weight(1f)) {
            Text(account.planeLabel)
            Text(account.email, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        if (shown) Icon(painterResource(R.drawable.ic_check), "Shown", tint = MaterialTheme.colorScheme.primary) else Box(Modifier.size(24.dp))
        TextButton(onClick = signOut) { Text("Sign out") }
    }
}

/** The account's API keys, by group (masked as they come; a masked value saved back keeps the stored key). */
class ServiceKeysModel(private val app: AppModel) : ViewModel() {
    var settings by mutableStateOf<Map<String, JsonValue>>(emptyMap())
        private set
    var loading by mutableStateOf(false)
        private set

    /** What was typed, by group and field. */
    var edits by mutableStateOf<Map<String, Map<String, String>>>(emptyMap())

    init {
        viewModelScope.launch { load() }
    }

    suspend fun load() {
        val service = app.service ?: return
        loading = true
        try {
            settings = service.serviceSettings()
        } catch (_: ApiError) {
        } finally {
            loading = false
        }
    }

    fun value(group: String, field: String): String = edits[group]?.get(field) ?: settings[group][field].string.orEmpty()

    fun edit(group: String, field: String, value: String) {
        edits = edits + (group to edits[group].orEmpty() + (field to value))
    }

    suspend fun save(group: String) {
        val service = app.service ?: return
        val values = settings[group].obj.orEmpty() + edits[group].orEmpty().mapValues { JsonValue.Str(it.value) }
        app.perform("Save keys") {
            service.saveServiceSettings(group, values)
            ActionOutcome.done("Saved.")
        }
        edits = edits - group
        load()
    }
}

/** The settings groups that are the planes' own, never a service (docs/service-keys.md). */
private val planeGroups = setOf(
    "defaults", "posthog", "repositories", "personal", "ssh_keys",
    "buildEnvironment", "buildHost", "modalSandbox", "serviceCredentials",
)

/**
 * The services the app has titles for, then any other the settings hold (a
 * service is any name: repo/services.json and the apps' own), its fields named
 * as they are stored. Named keys beyond a service's default
 * (`serviceCredentials`) are edited in the web app and kept as they are.
 */
private fun keyGroups(plane: PlaneKind, settings: Map<String, JsonValue>): List<Triple<String, String, List<Pair<String, String>>>> {
    val known = knownKeyGroups(plane)
    val others = (settings.keys - known.map { it.first }.toSet() - "frameOS" - planeGroups).sorted().mapNotNull { key ->
        val fields = settings[key].obj.orEmpty().filterValues { it.string != null }.keys.sorted()
        if (fields.isEmpty()) null else Triple(key, key, fields.map { it to it })
    }
    return known + others
}

/** The SPA's ServicesSettingsForm groups; a backend's AI chat has a key of its own. */
private fun knownKeyGroups(plane: PlaneKind): List<Triple<String, String, List<Pair<String, String>>>> = listOf(
    Triple(
        "openAI", "OpenAI",
        if (plane == PlaneKind.BACKEND) {
            listOf("apiKey" to "API key for frames", "backendApiKey" to "API key for AI chat")
        } else {
            listOf("apiKey" to "API key for frames")
        },
    ),
    Triple("unsplash", "Unsplash", listOf("accessKey" to "Access key")),
    Triple("homeAssistant", "Home Assistant", listOf("url" to "URL", "accessToken" to "Access token")),
    Triple("immich", "Immich", listOf("url" to "URL", "apiKey" to "API key")),
    Triple("github", "GitHub", listOf("api_key" to "API key")),
)

/** The account's API keys that scenes may be granted. The iOS app's ServiceKeysView. */
@Composable
fun ServiceKeysScreen(app: AppModel, plane: PlaneKind, back: () -> Unit) {
    val model: ServiceKeysModel = viewModel { ServiceKeysModel(app) }
    Page("API keys", back, onRefresh = { model.load() }) {
        for ((group, title, fields) in keyGroups(plane, model.settings)) {
            section("group:$group", title) {
                for ((field, label) in fields) {
                    OutlinedTextField(
                        model.value(group, field), { model.edit(group, field, it) }, Modifier.fillMaxWidth(),
                        label = { Text(label) }, singleLine = true,
                    )
                }
                if (model.edits[group] != null) BusyButton("Save $title", kind = ButtonKind.OUTLINED) { model.save(group) }
            }
        }
    }
}

/**
 * Deleting the FrameOS Cloud account (both stores ask for it in the app): the
 * cloud's own route, with the password or, for an account without one, a
 * fresh check of who you are, and the typed email. The iOS app's
 * DeleteAccountView.
 */
@Composable
fun DeleteAccountScreen(app: AppModel, state: Accounts.State, accountId: String, back: () -> Unit) {
    val account = state.accounts.firstOrNull { it.id == accountId }
    if (account == null) {
        Missing("Delete account", false, "This account is no longer here.", back)
        return
    }
    var email by rememberSaveable { mutableStateOf("") }
    val password = rememberTextFieldState()
    val hasPassword by produceState<Boolean?>(null, account.id) {
        value = try {
            app.service?.cloudAccountHasPassword() ?: true
        } catch (_: ApiError) {
            true
        }
    }
    val typed = email.trim().equals(account.email, ignoreCase = true)
    Page("Delete account", back) {
        section("what") {
            Text(
                "This deletes your FrameOS Cloud account for good: your frames' link to the cloud, your scenes, photos, " +
                    "share links and API keys. Frames stop taking orders from FrameOS Cloud. A paid plan is cancelled first.",
            )
        }
        section(
            "confirm",
            footer = if (hasPassword == false) {
                "Your account has no password: you confirm it is you with Google or a passkey next."
            } else {
                "Type your email to confirm."
            },
        ) {
            OutlinedTextField(
                email, { email = it }, Modifier.fillMaxWidth(), label = { Text("Your email: ${account.email}") }, singleLine = true,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email),
            )
            if (hasPassword == true) OutlinedSecureTextField(password, Modifier.fillMaxWidth(), label = { Text("Password") })
        }
        section("delete") {
            BusyButton(
                "Delete my account", Modifier.fillMaxWidth(), kind = ButtonKind.DESTRUCTIVE,
                enabled = typed && hasPassword != null && (hasPassword == false || password.text.isNotEmpty()),
            ) {
                val secret = if (hasPassword == true) password.text.toString() else null
                app.deleteAccount(account, secret, email.trim()).join()
            }
        }
    }
}
