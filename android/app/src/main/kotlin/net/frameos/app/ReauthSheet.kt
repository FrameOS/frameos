package net.frameos.app

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedSecureTextField
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.autofill.ContentType
import androidx.compose.ui.semantics.contentType
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import net.frameos.kit.services.CloudWebSignIn

/**
 * The cloud wants a recent sign-in for this (deleting a frame, confirming
 * one): the code of the second factor or the password, or the web's sign-in
 * for an account with neither. The action runs again after. The iOS app's
 * ReauthSheet.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ReauthSheet(app: AppModel, request: ReauthRequest, openWebSignIn: (CloudWebSignIn) -> Boolean) {
    ModalBottomSheet(onDismissRequest = app::cancelReauth) {
        Column(
            Modifier.fillMaxWidth().padding(horizontal = 24.dp).padding(bottom = 32.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            Text("Confirm it is you", style = MaterialTheme.typography.titleLarge)
            if (request.typesSecret) {
                if (request.acceptsCode) {
                    // With two-factor sign-in on, the cloud takes the code (or a recovery code), never the password.
                    var code by rememberSaveable { mutableStateOf("") }
                    OutlinedTextField(
                        value = code,
                        onValueChange = { code = it },
                        label = { Text("Code from your authenticator") },
                        supportingText = { Text("A recovery code works too.") },
                        singleLine = true,
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Ascii, autoCorrectEnabled = false),
                        modifier = Modifier.fillMaxWidth().semantics { contentType = ContentType.SmsOtpCode },
                    )
                    Buttons(app, enabled = code.isNotBlank()) { app.confirmReauth(code) }
                } else {
                    val password = rememberTextFieldState()
                    OutlinedSecureTextField(
                        state = password,
                        label = { Text("Password") },
                        modifier = Modifier.fillMaxWidth().semantics { contentType = ContentType.Password },
                    )
                    Buttons(app, enabled = password.text.isNotEmpty()) { app.confirmReauth(password.text.toString()) }
                }
            }
            if (request.acceptsSignIn || request.acceptsPasskey || !request.typesSecret) {
                OutlinedButton(
                    onClick = {
                        val signIn = app.startWebReauth()
                        if (signIn != null && !openWebSignIn(signIn)) app.noBrowser()
                    },
                    modifier = Modifier.fillMaxWidth(),
                ) { Text(if (request.acceptsSignIn) "Continue with Google" else "Use a passkey or another way") }
                Text(
                    "Opens the FrameOS Cloud sign-in page to check it is you.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            app.reauthError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        }
    }
}

@Composable
private fun Buttons(app: AppModel, enabled: Boolean, confirm: () -> Unit) {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp, androidx.compose.ui.Alignment.End)) {
        TextButton(onClick = app::cancelReauth) { Text("Cancel") }
        Button(onClick = confirm, enabled = enabled) { Text("Confirm") }
    }
}
