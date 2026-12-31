package com.hmelj.app.data.db

import androidx.sqlite.SQLiteException

/** Kein Platz mehr zum Schreiben. Android meldet das je nach Stelle als Code 13 (voll) oder 10 (Schreibfehler). */
fun SQLiteException.isFull(): Boolean = message.orEmpty().let { "code: 13" in it || "disk is full" in it || "code: 10," in it }

/**
 * Führt [block] aus und macht aus einem Datenbankfehler ein Ergebnis. Ein volles Handy ist
 * ein gewöhnlicher Zustand: Abgeglichen wird später, lesbar bleibt alles.
 */
suspend fun <T> withDatabaseErrors(onError: (full: Boolean) -> T, block: suspend () -> T): T = try {
    block()
} catch (e: SQLiteException) {
    onError(e.isFull())
}
