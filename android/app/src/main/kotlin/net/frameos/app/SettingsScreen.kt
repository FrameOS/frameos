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
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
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
import net.frameos.kit.contracts.ServiceField
import net.frameos.kit.contracts.Services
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

    /** Services added here that have no key saved yet. */
    private var added by mutableStateOf<List<String>>(emptyList())

    /** The name typed for a service FrameOS does not know, null while none is asked for. */
    var newName by mutableStateOf<String?>(null)

    val shown: List<String> get() = (Services.withKeys(settings) + added).distinct()

    fun fields(service: String): List<ServiceField> {
        val saved = Services.fields(service, settings)
        val typed = if (Services.isOwnService(service)) edits[service].orEmpty().keys.sorted() else emptyList()
        return saved + typed.filter { name -> saved.none { it.name == name } }.map { ServiceField(it, "$service.$it") }
    }

    fun value(group: String, field: String): String = edits[group]?.get(field) ?: settings[group][field].string.orEmpty()

    fun edit(group: String, field: String, value: String) {
        edits = edits + (group to edits[group].orEmpty() + (field to value))
    }

    fun add(service: String) {
        added = added + service
        newName = null
    }

    fun addOwn() {
        val (service, field) = Services.ownKeyName(newName.orEmpty().trim()) ?: return
        edit(service, field, "")
        add(service)
    }

    suspend fun save(group: String) =
        post(group, settings[group].obj.orEmpty() + edits[group].orEmpty().mapValues { JsonValue.Str(it.value) }, "Saved.")

    /** The keys go; what the control plane keeps in the group for itself stays. */
    suspend fun remove(service: String) {
        val names = fields(service).map { it.name }
        added = added - service
        if (service in settings) {
            post(service, settings[service].obj.orEmpty() - names.toSet(), "Removed.")
        } else {
            edits = edits - service
        }
    }

    private suspend fun post(group: String, values: Map<String, JsonValue>, message: String) {
        val service = app.service ?: return
        app.perform("Save keys") {
            service.saveServiceSettings(group, values)
            ActionOutcome.done(message)
        }
        edits = edits - group
        load()
    }
}

/** The account's keys that scenes may be granted, a section a service. The iOS app's ServiceKeysView. */
@Composable
fun ServiceKeysScreen(app: AppModel, back: () -> Unit) {
    val model: ServiceKeysModel = viewModel { ServiceKeysModel(app) }
    var picking by rememberSaveable { mutableStateOf(false) }
    Page("Service keys", back, onRefresh = { model.load() }) {
        for (service in model.shown) {
            section(
                "group:$service", Services.title(service),
                footer = Services.known.firstOrNull { it.id == service }?.about ?: "A service of your own.",
            ) {
                for (field in model.fields(service)) KeyField(model, service, field)
                if (model.edits[service] != null) {
                    BusyButton("Save ${Services.title(service)}", kind = ButtonKind.OUTLINED) { model.save(service) }
                }
                BusyButton("Remove", kind = ButtonKind.DESTRUCTIVE) { model.remove(service) }
            }
        }
        section(
            "add",
            footer = if (model.newName == null) {
                null
            } else {
                "Name the key as the scenes that use it do: the service, a dot and the key, like todoist.token."
            },
        ) {
            Box {
                TextButton(onClick = { picking = true }) { Text("Add service key") }
                DropdownMenu(expanded = picking, onDismissRequest = { picking = false }) {
                    for (service in Services.known.filter { it.id !in model.shown }) {
                        DropdownMenuItem(text = { Text(service.title) }, onClick = { picking = false; model.add(service.id) })
                    }
                    DropdownMenuItem(text = { Text("Something else") }, onClick = { picking = false; model.newName = "" })
                }
            }
            model.newName?.let { name ->
                OutlinedTextField(
                    name, { model.newName = it }, Modifier.fillMaxWidth(), label = { Text("todoist.token") }, singleLine = true,
                )
                TextButton(onClick = { model.addOwn() }, enabled = Services.ownKeyName(name.trim()) != null) { Text("Add") }
            }
        }
        section("aiChat", "AI chat", footer = "The key the AI that writes scenes uses. It is never sent to a frame.") {
            KeyField(model, "openAI", ServiceField("backendApiKey", "OpenAI API key"))
            if (model.edits["openAI"]?.containsKey("backendApiKey") == true) {
                BusyButton("Save AI chat", kind = ButtonKind.OUTLINED) { model.save("openAI") }
            }
        }
    }
}

@Composable
private fun KeyField(model: ServiceKeysModel, service: String, field: ServiceField) {
    OutlinedTextField(
        model.value(service, field.name), { model.edit(service, field.name, it) }, Modifier.fillMaxWidth(),
        label = { Text(field.label) }, singleLine = true,
    )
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
