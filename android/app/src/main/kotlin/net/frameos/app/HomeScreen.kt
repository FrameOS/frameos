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
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import net.frameos.kit.core.Account
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.services.Accounts

/**
 * Signed in: which account is shown, the others, adding and signing out (the
 * iOS app's Settings → Accounts). The frames are the next step
 * (docs/android-app.md "Where it stands").
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun HomeScreen(accounts: Accounts, state: Accounts.State, addAccount: (PlaneKind) -> Unit) {
    val current = state.current ?: return
    var leaving by remember { mutableStateOf<Account?>(null) }
    val scope = rememberCoroutineScope()
    val notices = remember { SnackbarHostState() }
    // Another account's sign-in ran out: said once, here.
    LaunchedEffect(state.signedOut) {
        val gone = state.signedOut ?: return@LaunchedEffect
        accounts.clearSignedOut()
        notices.showSnackbar("Signed out of ${gone.planeLabel}. Sign in again.")
    }
    Scaffold(topBar = { TopAppBar(title = { Text("FrameOS") }) }, snackbarHost = { SnackbarHost(notices) }) { insets ->
        Box(Modifier.fillMaxSize().padding(insets), contentAlignment = Alignment.TopCenter) {
            Column(
                Modifier.readableWidth().verticalScroll(rememberScrollState()).padding(vertical = 16.dp),
                verticalArrangement = Arrangement.spacedBy(24.dp),
            ) {
                Section {
                    Text("Signed in to ${current.planeLabel} as ${current.email}.", style = MaterialTheme.typography.bodyLarge)
                    Text(
                        "Your frames, scenes and photos come to this app next.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                Section("Accounts") {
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
