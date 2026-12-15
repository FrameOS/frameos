package net.frameos.app

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import net.frameos.kit.core.Account
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.services.Accounts

/**
 * Which account is shown, the others, adding and signing out (the iOS app's
 * Settings → Accounts, until the app has its Settings: docs/android-app.md
 * "Where it stands").
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AccountsScreen(accounts: Accounts, state: Accounts.State, back: () -> Unit, addAccount: (PlaneKind) -> Unit) {
    val current = state.current ?: return
    var leaving by remember { mutableStateOf<Account?>(null) }
    val scope = rememberCoroutineScope()
    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("Accounts") },
                navigationIcon = { IconButton(onClick = back) { Icon(painterResource(R.drawable.ic_arrow_back), "Back") } },
            )
        },
    ) { insets ->
        Box(Modifier.fillMaxSize().padding(insets), contentAlignment = Alignment.TopCenter) {
            Column(
                Modifier.readableWidth().verticalScroll(rememberScrollState()).padding(vertical = 16.dp),
                verticalArrangement = Arrangement.spacedBy(24.dp),
            ) {
                Section(footer = "Signed in to ${current.planeLabel} as ${current.email}.") {
                    for (account in state.accounts) {
                        Row(
                            Modifier.fillMaxWidth().clickable { accounts.activate(account) },
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            RadioButton(selected = account.id == current.id, onClick = { accounts.activate(account) })
                            Column(Modifier.weight(1f)) {
                                Text(account.planeLabel, style = MaterialTheme.typography.bodyLarge)
                                Text(account.email, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                            TextButton(onClick = { leaving = account }) { Text("Sign out") }
                        }
                    }
                    TextButton(onClick = { addAccount(PlaneKind.CLOUD) }) { Text("Add a FrameOS Cloud account") }
                    TextButton(onClick = { addAccount(PlaneKind.BACKEND) }) { Text("Add a self-hosted backend") }
                }
            }
        }
    }
    leaving?.let { account ->
        AlertDialog(
            onDismissRequest = { leaving = null },
            title = { Text("Sign out of ${account.planeLabel}?") },
            text = {
                Text(
                    if (account.kind == PlaneKind.BACKEND) {
                        "The app's API token for this backend is revoked."
                    } else {
                        "The app's session ends; your frames keep running."
                    },
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    leaving = null
                    scope.launch { accounts.signOut(account) }
                }) { Text("Sign out") }
            },
            dismissButton = { TextButton(onClick = { leaving = null }) { Text("Cancel") } },
        )
    }
}
