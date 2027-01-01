package com.hmelj.app.sync

import com.hmelj.app.data.net.ServerResult
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.transformLatest
import kotlinx.coroutines.flow.update

/**
 * Konten, deren Mailserver die Anmeldung ablehnt, etwa nach geändertem Passwort. Jeder weitere
 * Versuch könnte das Postfach sperren, deshalb nennt hmelj eine Wartezeit. Solange fragt die
 * App für dieses Konto nach nichts, was erst der Mailserver beantworten müsste. Alle übrigen
 * Konten merken davon nichts.
 */
class LoginPauses(private val now: () -> Long = System::currentTimeMillis) {
    private val until = MutableStateFlow<Map<String, Long>>(emptyMap())

    /** Wann es für dieses Konto weitergeht, null wenn nichts dagegen spricht. */
    fun of(accountId: String): Long? = until.value[accountId]?.takeIf { it > now() }

    /** Der Nutzer will es sofort noch einmal versuchen, etwa nach geändertem Passwort. Solange hmelj selbst wartet, kostet das keine Anmeldung. */
    fun clear() = until.update { emptyMap() }

    /** Wahr, wenn [result] diese Ablehnung war. */
    fun note(accountId: String, result: ServerResult<*>): Boolean {
        if (result !is ServerResult.Rejected || result.code != CODE) return false
        pause(accountId, result.retryAfter)
        return true
    }

    fun pause(accountId: String, seconds: Long?) = until.update { it + (accountId to now() + (seconds ?: DEFAULT_SECONDS).coerceIn(1, LONGEST_SECONDS) * 1000) }

    /** Alle Konten, für die das gerade gilt. */
    @OptIn(ExperimentalCoroutinesApi::class)
    fun observe(): Flow<Set<String>> = until.transformLatest { all ->
        while (true) {
            val open = all.filterValues { it > now() }
            emit(open.keys.toSet())
            delay((open.values.minOrNull() ?: return@transformLatest) - now() + 1)
        }
    }.distinctUntilChanged()

    companion object {
        /** Als `code` und als Grund bei einer einzelnen Mail. */
        const val CODE = "login-rejected"
        private const val DEFAULT_SECONDS = 600L
        private const val LONGEST_SECONDS = 86_400L
    }
}
