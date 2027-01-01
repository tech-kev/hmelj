package com.hmelj.app.sync

import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/**
 * Je Konto geht immer nur eins: eine Seite holen und eintragen, oder eine Aktion schicken und
 * ihr Ergebnis eintragen. Sonst trüge der Abgleich eine Seite ein, die der Server vor der
 * Aktion geschrieben hat, und die Mail spränge für einen Moment zurück.
 */
class AccountGate {
    private val locks = ConcurrentHashMap<String, Mutex>()

    suspend fun <T> hold(accountId: String, block: suspend () -> T): T = locks.getOrPut(accountId) { Mutex() }.withLock { block() }
}
