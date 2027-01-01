package com.hmelj.app.data.storage

import android.content.Context
import com.hmelj.app.data.session.ThemeChoice
import com.hmelj.app.push.Notifier
import java.io.File
import kotlin.concurrent.thread

/**
 * Löscht alles, was die App auf dem Handy abgelegt hat, und zwar immer in einem neuen Prozess,
 * bevor dort irgendetwas läuft: Im alten schreiben Abgleich und Ladevorgänge noch, eine Antwort
 * könnte Sitzung oder Anhänge gleich wieder anlegen. Der Wunsch steht als Datei da und übersteht
 * deshalb auch einen Abbruch.
 */
object LocalData {
    fun requestDeletion(context: Context) {
        marker(context).writeText("")
    }

    /** Beim Start der App, vor allem anderen. Schnell, weil es erst nur umbenennt. */
    fun finishDeletion(context: Context) {
        if (marker(context).exists()) {
            for (file in context.dataDir.listFiles().orEmpty()) {
                if (file.name in KEPT) continue
                if (!file.renameTo(File(context.noBackupFilesDir, "$DISCARDED${file.name}-${System.nanoTime()}"))) file.deleteRecursively()
            }
            context.externalCacheDir?.deleteRecursively()
            // Im alten Prozess kann nach dem Aufräumen noch eine Meldung angekommen sein.
            Notifier.forgetEverything(context)
            // Das Farbschema merkt sich Android, nicht die App.
            ThemeChoice.SYSTEM.apply(context)
            marker(context).delete()
        }
        val discarded = context.noBackupFilesDir.listFiles { file -> file.name.startsWith(DISCARDED) }.orEmpty()
        // Zehntausende Anhänge zu löschen, dauert. Bricht es ab, macht der nächste Start weiter.
        if (discarded.isNotEmpty()) thread(name = "aufräumen") { discarded.forEach { it.deleteRecursively() } }
    }

    private fun marker(context: Context) = File(context.noBackupFilesDir, "abmelden")

    internal const val DISCARDED = "weg-"

    /** Nichts davon enthält Mails oder Zugangsdaten: Aufträge von WorkManager, übersetzter Programmcode, Bibliotheken. */
    private val KEPT = setOf("no_backup", "code_cache", "lib")
}
