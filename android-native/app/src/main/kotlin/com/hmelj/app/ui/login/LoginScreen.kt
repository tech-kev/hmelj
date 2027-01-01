package com.hmelj.app.ui.login

import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.KeyboardActionHandler
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.TextObfuscationMode
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedSecureTextField
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.autofill.ContentType
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.scale
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.colorResource
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentType
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.hmelj.app.R
import com.hmelj.app.ui.components.ActionButton
import com.hmelj.app.ui.components.IconAction
import com.hmelj.app.ui.components.NoticeBlock
import com.hmelj.app.ui.components.TextAction
import com.hmelj.app.ui.theme.HmeljTheme
import kotlinx.coroutines.flow.collectLatest

/** [onBack] nur, wenn schon Mails auf dem Handy liegen und die Sitzung bloß abgelaufen ist. */
@Composable
fun LoginScreen(viewModel: LoginViewModel, onBack: (() -> Unit)? = null) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    val keyboard = LocalSoftwareKeyboardController.current
    DisposableEffect(Unit) { onDispose { keyboard?.hide() } }
    Box(
        Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background).windowInsetsPadding(WindowInsets.safeDrawing),
        contentAlignment = Alignment.TopCenter,
    ) {
        if (state.codeNeeded) CodePage(viewModel, state) else ServerPage(viewModel, state, onBack)
    }
}

@Composable
private fun ServerPage(viewModel: LoginViewModel, state: LoginState, onBack: (() -> Unit)?) {
    val colors = MaterialTheme.colorScheme
    val activity = LocalActivity.current
    var showPassword by rememberSaveable { mutableStateOf(false) }
    val ready = state.server != null && !state.busy && !state.ssoBusy
    val sso = state.server?.info?.oidc != null
    val passwordAllowed = state.server?.info?.passwordLogin != false
    val scroll = rememberScrollState()
    // Über der Tastatur soll nicht nur das Passwort stehen, sondern auch der Knopf darunter.
    var typingPassword by remember { mutableStateOf(false) }
    LaunchedEffect(typingPassword) { if (typingPassword) snapshotFlow { scroll.maxValue }.collectLatest { scroll.animateScrollTo(it) } }

    Column(
        Modifier.widthIn(max = 520.dp).fillMaxWidth().verticalScroll(scroll).padding(horizontal = 24.dp, vertical = 24.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        if (onBack != null) IconAction(R.drawable.ic_arrow_left, "Zurück", onBack, Modifier.offset(x = (-12).dp))
        // Vom App-Symbol ist nur die Mitte sichtbar, der Rand gehört dem Launcher.
        Box(Modifier.size(76.dp).clip(RoundedCornerShape(22.dp)).background(colorResource(R.color.ic_launcher_background))) {
            Image(painterResource(R.drawable.ic_launcher_foreground), contentDescription = null, Modifier.fillMaxSize().scale(1.5f))
        }
        Text(
            "Mit deinem Server verbinden", Modifier.padding(top = 12.dp).semantics { heading() },
            style = MaterialTheme.typography.headlineMedium, color = colors.onSurface,
        )
        Text("Deine Mails kommen direkt von dort auf das Handy.", Modifier.padding(bottom = 8.dp), style = MaterialTheme.typography.bodyLarge, color = colors.onSurfaceVariant)

        Field(
            "Serveradresse", viewModel.address, error = state.notFound,
            keyboard = KeyboardOptions(KeyboardCapitalization.None, autoCorrectEnabled = false, keyboardType = KeyboardType.Uri, imeAction = ImeAction.Next),
            onAction = { next ->
                viewModel.searchAgain()
                next()
            },
            trailing = when {
                state.searching -> ({ CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp) })
                state.server != null -> ({ Icon(painterResource(R.drawable.ic_check), contentDescription = null, Modifier.size(24.dp), tint = HmeljTheme.colors.ok) })
                else -> null
            },
        )
        when {
            state.server != null -> Text(
                "hmelj gefunden", Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.SemiBold, color = HmeljTheme.colors.ok,
            )
            state.unencrypted != null -> NoticeBlock(
                R.drawable.ic_alert, "Verbindung ist nicht verschlüsselt",
                "hmelj antwortet dort nur über http. Wer im selben Netz ist, kann dein Passwort und deine Mails mitlesen.", urgent = true,
            ) { TextAction("Trotzdem verbinden", viewModel::useUnencrypted) }
            state.notFound -> ErrorText("Unter dieser Adresse antwortet kein hmelj. Prüfe die Schreibweise.")
        }

        if (state.server == null || sso) {
            ActionButton("Mit SSO anmelden", { activity?.let(viewModel::signInWithSso) }, Modifier.padding(top = 8.dp).fillMaxWidth(), enabled = ready && sso, busy = state.ssoBusy)
        }
        if (state.server == null || (sso && passwordAllowed)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                HorizontalDivider(Modifier.weight(1f), color = colors.outlineVariant)
                Text("oder", style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
                HorizontalDivider(Modifier.weight(1f), color = colors.outlineVariant)
            }
        }
        if (passwordAllowed) {
            Field(
                "Benutzername", viewModel.username, contentType = ContentType.Username,
                keyboard = KeyboardOptions(KeyboardCapitalization.None, autoCorrectEnabled = false, imeAction = ImeAction.Next),
            )
            Field(
                "Passwort", viewModel.password, Modifier.onFocusChanged { typingPassword = it.isFocused }, contentType = ContentType.Password,
                keyboard = KeyboardOptions(KeyboardCapitalization.None, autoCorrectEnabled = false, keyboardType = KeyboardType.Password, imeAction = ImeAction.Done),
                onAction = { viewModel.signIn() },
                secret = true, hidden = !showPassword,
                trailing = {
                    IconAction(
                        R.drawable.ic_eye, if (showPassword) "Passwort verbergen" else "Passwort zeigen", { showPassword = !showPassword },
                        tint = if (showPassword) colors.primary else colors.onSurfaceVariant,
                    )
                },
            )
        }
        state.error?.let { ErrorText(it.text) }
        if (passwordAllowed) {
            ActionButton(
                "Mit Passwort anmelden", viewModel::signIn, Modifier.fillMaxWidth(), filled = state.server != null && !sso,
                enabled = ready && viewModel.username.text.isNotBlank() && viewModel.password.text.isNotEmpty(), busy = state.busy,
            )
        }
    }
}

@Composable
private fun CodePage(viewModel: LoginViewModel, state: LoginState) {
    val colors = MaterialTheme.colorScheme
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { focus.requestFocus() }
    BackHandler { viewModel.leaveCode() }
    Column(Modifier.widthIn(max = 520.dp).fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 24.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        IconAction(R.drawable.ic_arrow_left, "Zurück", viewModel::leaveCode, Modifier.offset(x = (-12).dp))
        Text("Code eingeben", Modifier.semantics { heading() }, style = MaterialTheme.typography.headlineMedium, color = colors.onSurface)
        Text("Er steht in deiner Authenticator-App und wechselt alle 30 Sekunden.", style = MaterialTheme.typography.bodyLarge, color = colors.onSurfaceVariant)
        Spacer(Modifier.height(4.dp))
        Field(
            "Sechsstelliger Code", viewModel.code, Modifier.focusRequester(focus), error = state.error != null, contentType = ContentType.SmsOtpCode,
            keyboard = KeyboardOptions(keyboardType = KeyboardType.Number, imeAction = ImeAction.Done), onAction = { viewModel.sendCode() },
        )
        state.error?.let { ErrorText(it.text) }
        ActionButton("Anmelden", viewModel::sendCode, Modifier.fillMaxWidth(), enabled = viewModel.code.text.length >= 6, busy = state.busy)
    }
}

@Composable
private fun ErrorText(text: String) = Text(
    text, Modifier.semantics { liveRegion = LiveRegionMode.Polite }, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.error,
)

@Composable
private fun Field(
    label: String, state: TextFieldState, modifier: Modifier = Modifier, error: Boolean = false, contentType: ContentType? = null,
    keyboard: KeyboardOptions = KeyboardOptions.Default, onAction: KeyboardActionHandler? = null, secret: Boolean = false, hidden: Boolean = false,
    trailing: (@Composable () -> Unit)? = null,
) {
    val colors = MaterialTheme.colorScheme
    val outline = OutlinedTextFieldDefaults.colors(
        focusedContainerColor = colors.surfaceContainerLow, unfocusedContainerColor = colors.surfaceContainerLow, errorContainerColor = colors.surfaceContainerLow,
        unfocusedBorderColor = colors.outline,
    )
    val whole = modifier.fillMaxWidth().then(if (contentType == null) Modifier else Modifier.semantics { this.contentType = contentType })
    if (secret) OutlinedSecureTextField(
        state, whole, label = { Text(label) }, isError = error, shape = MaterialTheme.shapes.medium, textStyle = MaterialTheme.typography.bodyLarge, keyboardOptions = keyboard,
        onKeyboardAction = onAction, trailingIcon = trailing, textObfuscationMode = if (hidden) TextObfuscationMode.Hidden else TextObfuscationMode.Visible, colors = outline,
    ) else OutlinedTextField(
        state, whole, label = { Text(label) }, isError = error, shape = MaterialTheme.shapes.medium, textStyle = MaterialTheme.typography.bodyLarge, keyboardOptions = keyboard,
        onKeyboardAction = onAction, trailingIcon = trailing, lineLimits = TextFieldLineLimits.SingleLine, colors = outline,
    )
}
