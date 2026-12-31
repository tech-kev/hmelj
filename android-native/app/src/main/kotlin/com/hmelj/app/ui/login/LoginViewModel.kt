package com.hmelj.app.ui.login

import android.app.Activity
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider.AndroidViewModelFactory.Companion.APPLICATION_KEY
import androidx.lifecycle.createSavedStateHandle
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import com.hmelj.app.HmeljApplication
import com.hmelj.app.HmeljApplication.SsoState
import com.hmelj.app.login.CodeAttempt
import com.hmelj.app.login.FoundServer
import com.hmelj.app.login.SignInError
import com.hmelj.app.login.SignInResult
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

data class LoginState(
    val server: FoundServer? = null,
    /** Gefunden, aber ohne Verschlüsselung. Erst mit Zustimmung wird er zu [server]. */
    val unencrypted: FoundServer? = null,
    val searching: Boolean = false,
    /** Unter der Adresse antwortet kein hmelj. */
    val notFound: Boolean = false,
    val busy: Boolean = false,
    /** Der Browser ist zurück, die Anmeldung wird abgeschlossen. */
    val ssoBusy: Boolean = false,
    val error: SignInError? = null,
    /** Der zweite Faktor fehlt noch. */
    val codeNeeded: Boolean = false,
)

class LoginViewModel(private val app: HmeljApplication, private val saved: SavedStateHandle) : ViewModel() {
    private val local = MutableStateFlow(LoginState())
    private var attempt: CodeAttempt? = null

    /** Beim erneuten Anmelden stehen Adresse und Name schon da. */
    var address by mutableStateOf(saved[ADDRESS] ?: app.sessions.session.value?.server?.trimEnd('/').orEmpty())
        private set
    var username by mutableStateOf(saved[USERNAME] ?: app.sessions.session.value?.username.orEmpty())
        private set

    // Eingaben stehen im Zustand der Oberfläche selbst: Über einen Flow gehen bei schnellem Tippen Zeichen verloren.
    var password by mutableStateOf("")
    var code by mutableStateOf("")
        private set

    val state: StateFlow<LoginState> = combine(local, app.ssoState) { state, sso ->
        state.copy(ssoBusy = sso == SsoState.Working, error = (sso as? SsoState.Failed)?.reason ?: state.error)
    }.stateIn(viewModelScope, SharingStarted.Eagerly, LoginState())

    init {
        viewModelScope.launch { snapshotFlow { address }.collectLatest(::search) }
    }

    fun enterAddress(value: String) {
        address = value
        saved[ADDRESS] = value
    }

    fun enterUsername(value: String) {
        username = value
        saved[USERNAME] = value
    }

    /** Sucht den Server, sobald kurz nicht getippt wurde. */
    private suspend fun search(address: String) {
        local.update { it.copy(server = null, unencrypted = null, notFound = false, error = null, searching = false) }
        if (address.isBlank()) return
        delay(TYPING_PAUSE_MS)
        local.update { it.copy(searching = true) }
        val session = app.sessions.session.value?.server?.toHttpUrlOrNull()
        val found = app.signIn.find(address, known = session)
        // Wer schon zugestimmt hat, wird bei derselben Adresse nicht noch einmal gefragt.
        val agreed = found == null || !found.unencrypted || found.base == session || found.base.toString() == saved.get<String>(AGREED)
        local.update { it.copy(server = found.takeIf { agreed }, unencrypted = found.takeIf { !agreed }, notFound = found == null, searching = false) }
    }

    fun useUnencrypted() {
        val found = local.value.unencrypted ?: return
        saved[AGREED] = found.base.toString()
        local.update { it.copy(server = found, unencrypted = null) }
    }

    fun searchAgain() {
        if (local.value.notFound) viewModelScope.launch { search(address) }
    }

    fun signIn() {
        val server = local.value.server ?: return
        if (username.isBlank() || password.isEmpty()) return
        run { app.signIn.withPassword(server.base, username.trim(), password) }
    }

    fun signInWithSso(activity: Activity) {
        val server = local.value.server ?: return
        app.clearSsoError()
        local.update { it.copy(error = if (app.sso.start(activity, server.base)) null else SignInError.NO_BROWSER) }
    }

    fun enterCode(value: String) {
        code = value
        // Sechs Ziffern sind vollständig. Ein Wiederherstellungscode ist länger und braucht den Knopf.
        if (value.length == 6 && value.all(Char::isDigit)) sendCode()
    }

    fun sendCode() {
        val current = attempt ?: return
        if (code.isBlank()) return
        run {
            val (result, next) = app.signIn.withCode(current, code.trim())
            attempt = next
            if (result is SignInResult.Failed) code = ""
            result
        }
    }

    fun leaveCode() {
        attempt = null
        code = ""
        local.update { it.copy(codeNeeded = false, error = null) }
    }

    private fun run(action: suspend () -> SignInResult) {
        if (local.value.busy) return
        app.clearSsoError()
        local.update { it.copy(busy = true, error = null) }
        viewModelScope.launch {
            when (val result = action()) {
                is SignInResult.Done -> app.signedIn(result.session)
                is SignInResult.Failed -> local.update { it.copy(error = result.reason) }
                is SignInResult.CodeNeeded -> {
                    attempt = result.attempt
                    local.update { it.copy(codeNeeded = true) }
                }
            }
            local.update { it.copy(busy = false) }
        }
    }

    companion object {
        private const val ADDRESS = "address"
        private const val USERNAME = "username"
        private const val AGREED = "agreed"
        private const val TYPING_PAUSE_MS = 600L

        val Factory = viewModelFactory {
            initializer { LoginViewModel(this[APPLICATION_KEY] as HmeljApplication, createSavedStateHandle()) }
        }
    }
}
