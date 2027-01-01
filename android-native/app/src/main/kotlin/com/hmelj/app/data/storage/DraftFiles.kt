package com.hmelj.app.data.storage

import android.content.ContentResolver
import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import com.hmelj.app.data.db.HmeljDatabase
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.util.UUID
import kotlin.time.Duration.Companion.hours
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlin.coroutines.coroutineContext

/** Eigene Kopien der Anhänge einer Mail, die noch nicht verschickt ist, unter files/entwuerfe. */
class DraftFiles(private val context: Context) {
    private val root = File(context.filesDir, "entwuerfe")

    data class Taken(val name: String, val mimeType: String, val size: Long, val path: String)

    sealed interface Outcome {
        data class Done(val file: Taken) : Outcome

        /** Nicht lesbar, oder eine Datei, die diese App nicht herausgibt. */
        data object Refused : Outcome
        data object TooBig : Outcome
        data object Full : Outcome
    }

    /**
     * Kopiert, was eine andere App anbietet, Stück für Stück. Die Adresse ist fremde Eingabe:
     * Eine auf Dateien dieser App würde sonst Mails oder die Sitzung verschicken.
     */
    suspend fun take(uri: Uri, room: Long): Outcome = withContext(Dispatchers.IO) {
        if (!foreign(uri)) return@withContext Outcome.Refused
        val resolver = context.contentResolver
        try {
            val (name, size) = describe(resolver, uri)
            if (size != null && size > room) return@withContext Outcome.TooBig
            val type = resolver.getType(uri).orEmpty()
            resolver.openInputStream(uri)?.use { store(it, name, type, room) } ?: Outcome.Refused
        } catch (_: IOException) {
            if (root.usableSpace < SPARE_BYTES) Outcome.Full else Outcome.Refused
        } catch (_: SecurityException) {
            Outcome.Refused
        } catch (_: RuntimeException) {
            // Fremde Apps werfen hier alles Mögliche.
            Outcome.Refused
        }
    }

    suspend fun store(source: InputStream, name: String, mimeType: String, room: Long = Long.MAX_VALUE): Outcome = withContext(Dispatchers.IO) {
        val target = File(root.apply { mkdirs() }, UUID.randomUUID().toString())
        var done = false
        try {
            var total = 0L
            target.outputStream().use { out ->
                val buffer = ByteArray(64 * 1024)
                while (true) {
                    coroutineContext.ensureActive()
                    val count = source.read(buffer)
                    if (count < 0) break
                    total += count
                    if (total > room) return@withContext Outcome.TooBig
                    out.write(buffer, 0, count)
                }
            }
            done = true
            Outcome.Done(Taken(SafeFileName.of(name), mimeType.ifBlank { UNKNOWN }, total, target.path))
        } finally {
            if (!done) target.delete()
        }
    }

    /** Nur `content:` einer anderen App. Pfade könnten in den eigenen Ordner zeigen, auch über einen Umweg. */
    private fun foreign(uri: Uri): Boolean {
        if (uri.scheme != ContentResolver.SCHEME_CONTENT) return false
        // Vor einem @ steht dort, für welchen Benutzer des Handys.
        val authority = uri.authority?.substringAfterLast('@')?.ifEmpty { null } ?: return false
        val provider = context.packageManager.resolveContentProvider(authority, 0)
        return provider?.packageName != context.packageName && !authority.startsWith(context.packageName)
    }

    private fun describe(resolver: ContentResolver, uri: Uri): Pair<String, Long?> {
        resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { row ->
            if (row.moveToFirst()) {
                fun column(name: String) = row.getColumnIndex(name).takeIf { it >= 0 && !row.isNull(it) }
                return (column(OpenableColumns.DISPLAY_NAME)?.let(row::getString) ?: "Anhang") to column(OpenableColumns.SIZE)?.let(row::getLong)
            }
        }
        return (uri.lastPathSegment ?: "Anhang") to null
    }

    /** Ein Ziel für die Kamera, das sie über den FileProvider beschreibt. */
    fun photoTarget(): File = File(File(context.cacheDir, "kamera").apply { mkdirs() }, "${UUID.randomUUID()}.jpg")

    /** Für eine Antwort des Servers, die zu groß für den Speicher ist. Wer sie anlegt, löscht sie auch. */
    fun scratch(name: String) = File(context.noBackupFilesDir, name)

    /** Räumt Kopien weg, zu denen es keinen Entwurf mehr gibt. Junge bleiben: Ihre Zeile entsteht vielleicht gerade. */
    suspend fun deleteUnused(db: HmeljDatabase) {
        val old = System.currentTimeMillis() - 1.hours.inWholeMilliseconds
        val used = db.drafts().storedPaths().toSet()
        root.listFiles().orEmpty().filter { it.lastModified() < old && it.path !in used }.forEach { it.delete() }
        File(context.cacheDir, "kamera").listFiles().orEmpty().filter { it.lastModified() < old }.forEach { it.delete() }
    }

    fun deleteAll() {
        root.deleteRecursively()
    }

    companion object {
        /** So viel nimmt der Server höchstens an: 50 MB, als Text verpackt. */
        const val LIMIT = 50L * 1024 * 1024 / 4 * 3
        private const val SPARE_BYTES = 5L * 1024 * 1024
        private const val UNKNOWN = "application/octet-stream"
    }
}
