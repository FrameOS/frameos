package net.frameos.app

import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedSecureTextField
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.autofill.ContentType
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.contentType
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import net.frameos.kit.core.Account
import net.frameos.kit.services.CloudWebSignIn
import okhttp3.HttpUrl

/**
 * FrameOS Cloud first, a self-hosted backend below: the first screen, and
 * Settings' "Add account" ([onClose] given). The words are the iOS app's.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SignInScreen(
    model: SignInModel,
    openWebSignIn: (CloudWebSignIn) -> Boolean,
    openPage: (HttpUrl) -> Unit,
    signedOut: Account? = null,
    onClose: (() -> Unit)? = null,
) {
    Scaffold(
        topBar = {
            if (onClose != null) {
                TopAppBar(
                    title = { Text("Add account") },
                    navigationIcon = { IconButton(onClick = onClose) { Icon(painterResource(R.drawable.ic_close), "Cancel") } },
                )
            }
        },
    ) { insets ->
        Box(Modifier.fillMaxSize().padding(insets).imePadding(), contentAlignment = Alignment.TopCenter) {
            Column(
                modifier = Modifier.readableWidth().verticalScroll(rememberScrollState()).padding(vertical = 24.dp),
                verticalArrangement = Arrangement.spacedBy(24.dp),
            ) {
                Header(model.step == SignInModel.Step.BACKEND)
                if (signedOut != null) {
                    Text(
                        "Signed out of ${signedOut.planeLabel}. Sign in again.",
                        color = MaterialTheme.colorScheme.error,
                        style = MaterialTheme.typography.bodyMedium,
                    )
                }
                when (model.step) {
                    SignInModel.Step.CLOUD -> CloudFields(model)
                    SignInModel.Step.CLOUD_CODE -> CodeFields(model)
                    SignInModel.Step.BACKEND -> BackendFields(model)
                }
                model.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
                Button(onClick = model::submit, enabled = model.canSubmit && !model.busy, modifier = Modifier.fillMaxWidth()) {
                    if (model.busy) CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp) else Text(model.submitTitle)
                }
                if (model.step == SignInModel.Step.CLOUD) WebSignInButtons(model, openWebSignIn)
                Alternatives(model, openPage)
            }
        }
    }
}

@Composable
private fun Header(backend: Boolean) {
    Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Image(painterResource(R.drawable.logo), contentDescription = null, modifier = Modifier.size(64.dp))
        Text(
            if (backend) "Self-hosted backend" else "FrameOS",
            style = MaterialTheme.typography.headlineMedium,
            fontWeight = FontWeight.Bold,
        )
        Text(
            if (backend) "Sign in to the FrameOS backend you run yourself." else "Control your frames, scenes and photos.",
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = TextAlign.Center,
        )
    }
}

@Composable
private fun CloudFields(model: SignInModel) {
    Section("FrameOS Cloud") {
        EmailField(model)
        PasswordField(model, new = false)
        if (model.showCloudAddress) {
            OutlinedTextField(
                value = model.cloudAddress,
                onValueChange = { model.cloudAddress = it },
                label = { Text("Cloud address") },
                singleLine = true,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, autoCorrectEnabled = false),
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}

@Composable
private fun CodeFields(model: SignInModel) {
    Section("Two-factor sign-in", "Type the code from your authenticator app, or one of your recovery codes.") {
        OutlinedTextField(
            value = model.code,
            onValueChange = { model.code = it },
            label = { Text("Code") },
            placeholder = { Text("123456") },
            singleLine = true,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Ascii, autoCorrectEnabled = false, imeAction = ImeAction.Done),
            keyboardActions = KeyboardActions(onDone = { model.submit() }),
            modifier = Modifier.fillMaxWidth().semantics { contentType = ContentType.SmsOtpCode },
        )
    }
}

@Composable
private fun BackendFields(model: SignInModel) {
    Section("Backend address") {
        OutlinedTextField(
            value = model.backendAddress,
            onValueChange = model::changeBackendAddress,
            label = { Text("Address") },
            placeholder = { Text("frameos.local:8989") },
            singleLine = true,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, autoCorrectEnabled = false),
            modifier = Modifier.fillMaxWidth(),
        )
        Text(
            "The address you open the backend at in a browser. Without a port it is 8989.",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        model.backendAddressWarning?.let {
            Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
        }
    }
    Section(
        footer = if (model.backendNeedsSignUp) {
            "This backend has no account yet: this creates the first one."
        } else {
            "The app keeps a year-long API token for this backend, listed in its Settings → API tokens and revoked when " +
                "you sign out here."
        },
    ) {
        EmailField(model)
        PasswordField(model, new = model.backendNeedsSignUp)
    }
}

@Composable
private fun EmailField(model: SignInModel) {
    OutlinedTextField(
        value = model.email,
        onValueChange = { model.email = it },
        label = { Text("Email") },
        singleLine = true,
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email, autoCorrectEnabled = false, imeAction = ImeAction.Next),
        modifier = Modifier.fillMaxWidth().semantics { contentType = ContentType.Username + ContentType.EmailAddress },
    )
}

@Composable
private fun PasswordField(model: SignInModel, new: Boolean) {
    OutlinedSecureTextField(
        state = model.password,
        label = { Text(if (new) "Password (8 characters or more)" else "Password") },
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, imeAction = ImeAction.Done),
        onKeyboardAction = { model.submit() },
        modifier = Modifier.fillMaxWidth().semantics { contentType = if (new) ContentType.NewPassword else ContentType.Password },
    )
}

/**
 * Google, Apple and the rest of the web's sign-in (passkeys) through the
 * browser's sign-in tab (WebSignIn), where this cloud can send it back.
 */
@Composable
private fun WebSignInButtons(model: SignInModel, openWebSignIn: (CloudWebSignIn) -> Boolean) {
    if (!model.webSignInOffered) {
        Text(
            "Google, Apple and passkeys sign in to ${BuildConfig.APP_LINK_HOST}. Sign in to this cloud with your password.",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        return
    }
    fun open(provider: CloudWebSignIn.Provider?) {
        val request = model.startWebSignIn(provider) ?: return
        if (!openWebSignIn(request)) model.noBrowser()
    }
    Section(
        footer = "Opens the FrameOS Cloud sign-in page. The app gets a sign-in of its own; your password never passes through it.",
    ) {
        for ((title, provider) in listOf(
            "Continue with Google" to CloudWebSignIn.Provider.GOOGLE,
            "Continue with Apple" to CloudWebSignIn.Provider.APPLE,
            "Use a passkey or another way" to null,
        )) {
            OutlinedButton(onClick = { open(provider) }, enabled = !model.busy, modifier = Modifier.fillMaxWidth()) { Text(title) }
        }
    }
}

@Composable
private fun Alternatives(model: SignInModel, openPage: (HttpUrl) -> Unit) {
    Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.Start) {
        when (model.step) {
            SignInModel.Step.CLOUD -> {
                val cloud = model.cloudUrl
                TextButton(onClick = { cloud?.resolve("/signup")?.let(openPage) }) { Text("Create a FrameOS Cloud account") }
                TextButton(onClick = { cloud?.resolve("/recovery")?.let(openPage) }) { Text("Forgot your password?") }
                TextButton(onClick = model::toggleCloudAddress) {
                    Text(if (model.showCloudAddress) "Use ${Account.defaultCloudUrl.host}" else "Use another cloud address")
                }
                TextButton(onClick = model::useBackend) { Text("Sign in to a self-hosted backend") }
            }
            SignInModel.Step.CLOUD_CODE -> TextButton(onClick = model::useCloud) { Text("Start again") }
            SignInModel.Step.BACKEND -> TextButton(onClick = model::useCloud) { Text("Sign in to FrameOS Cloud instead") }
        }
    }
}
