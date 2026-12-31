package com.hmelj.app.data.storage

import android.content.Context
import java.io.File

/**
 * Löscht alles, was die App auf dem Handy abgelegt hat. Der Wunsch steht vorher als Datei da:
 * Wird die App mittendrin beendet, holt der nächste Start den Rest nach, bevor irgendetwas
 * die Daten öffnet.
 */
object LocalData {
    fun requestDeletion(context: Context) {
        marker(context).writeText("")
    }

    fun finishDeletion(context: Context) {
        if (marker(context).exists()) delete(context)
    }

    fun delete(context: Context) {
        for (file in context.dataDir.listFiles().orEmpty()) if (file.name !in KEPT) file.deleteRecursively()
        context.externalCacheDir?.deleteRecursively()
        marker(context).delete()
    }

    private fun marker(context: Context) = File(context.noBackupFilesDir, "abmelden")

    /** Nichts davon enthält Mails oder Zugangsdaten: Aufträge von WorkManager, übersetzter Programmcode, Bibliotheken. */
    private val KEPT = setOf("no_backup", "code_cache", "lib")
}
