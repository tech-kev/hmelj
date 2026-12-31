package com.hmelj.app.ui.login

import android.app.Activity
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

data class LoginState(
    val server: FoundServer? = null,
    val searching: Boolean = false,
    /** Unter der Adresse antwortet kein hmelj. */
    val notFound: Boolean = false,
    val busy: Boolean = false,
    val error: SignInError? = null,
    /** Der zweite Faktor fehlt noch. */
    val codeNeeded: Boolean = false,
)

class LoginViewModel(private val app: HmeljApplication, private val saved: SavedStateHandle) : ViewModel() {
    private val local = MutableStateFlow(LoginState())
    private var attempt: CodeAttempt? = null

    /** Beim erneuten Anmelden stehen Adresse und Name schon da. */
    val address: StateFlow<String> = saved.getStateFlow(ADDRESS, app.sessions.session.value?.server?.removePrefix("https://")?.trimEnd('/').orEmpty())
    val username: StateFlow<String> = saved.getStateFlow(USERNAME, app.sessions.session.value?.username.orEmpty())
    val password = MutableStateFlow("")
    val code = MutableStateFlow("")

    val state: StateFlow<LoginState> = combine(local, app.ssoState) { state, sso ->
        state.copy(busy = state.busy || sso == SsoState.Working, error = (sso as? SsoState.Failed)?.reason ?: state.error)
    }.stateIn(viewModelScope, SharingStarted.Eagerly, LoginState())

    init {
        viewModelScope.launch { address.collectLatest(::search) }
    }

    fun setAddress(value: String) {
        saved[ADDRESS] = value
    }

    fun setUsername(value: String) {
        saved[USERNAME] = value
    }

    /** Sucht den Server, sobald kurz nicht getippt wurde. */
    private suspend fun search(address: String) {
        local.update { it.copy(server = null, notFound = false, error = null, searching = false) }
        if (address.isBlank()) return
        delay(TYPING_PAUSE_MS)
        local.update { it.copy(searching = true) }
        val found = app.signIn.find(address)
        local.update { it.copy(server = found, notFound = found == null, searching = false) }
    }

    fun searchAgain() {
        if (local.value.server == null) viewModelScope.launch { search(address.value) }
    }

    fun signIn() {
        val server = local.value.server ?: return
        if (username.value.isBlank() || password.value.isEmpty()) return
        run { app.signIn.withPassword(server.base, username.value.trim(), password.value) }
    }

    fun signInWithSso(activity: Activity) {
        val server = local.value.server ?: return
        app.clearSsoError()
        local.update { it.copy(error = if (app.sso.start(activity, server.base)) null else SignInError.NO_BROWSER) }
    }

    fun setCode(value: String) {
        code.value = value
        // Sechs Ziffern sind vollständig. Ein Wiederherstellungscode ist länger und braucht den Knopf.
        if (value.length == 6 && value.all(Char::isDigit)) sendCode()
    }

    fun sendCode() {
        val current = attempt ?: return
        if (code.value.isBlank()) return
        run {
            val (result, next) = app.signIn.withCode(current, code.value.trim())
            attempt = next
            if (result is SignInResult.Failed) code.value = ""
            result
        }
    }

    fun leaveCode() {
        attempt = null
        code.value = ""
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
        private const val TYPING_PAUSE_MS = 600L

        val Factory = viewModelFactory {
            initializer { LoginViewModel(this[APPLICATION_KEY] as HmeljApplication, createSavedStateHandle()) }
        }
    }
}
