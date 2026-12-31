package com.hmelj.app.data.storage

import android.content.Context
import com.hmelj.app.data.db.HmeljDatabase
import java.io.File
import kotlin.time.Duration.Companion.hours

/** Anhänge und eingebettete Bilder unter files/anhaenge/<Mail>/<Stelle>. */
class FileStore(context: Context) {
    private val root = File(context.filesDir, "anhaenge")
    private val volume = context.filesDir

    fun target(mailId: Long, position: Int) = File(File(root, "$mailId"), "$position")

    /** Wo eine Datei entsteht, bevor sie ganz da ist. */
    fun partial(mailId: Long, position: Int): File = File(File(root, "$mailId").apply { mkdirs() }, "$position.teil")

    fun freeBytes(): Long = volume.usableSpace

    /** Räumt Dateien weg, zu denen es keinen Anhang mehr gibt. Junge Ordner bleiben: Dort lädt vielleicht gerade etwas. */
    suspend fun deleteUnused(db: HmeljDatabase) {
        val old = System.currentTimeMillis() - 1.hours.inWholeMilliseconds
        val ids = root.listFiles().orEmpty().filter { it.lastModified() < old }.mapNotNull { it.name.toLongOrNull() }
        for (part in ids.chunked(500)) {
            val used = db.mails().withFiles(part).toSet()
            for (id in part) if (id !in used) File(root, "$id").deleteRecursively()
        }
    }
}
