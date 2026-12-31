package com.hmelj.app.data.storage

import android.content.Context
import android.net.Uri
import android.webkit.MimeTypeMap
import androidx.core.content.FileProvider
import com.hmelj.app.data.db.AttachmentEntity
import java.io.File
import java.io.IOException
import kotlin.time.Duration.Companion.days

/**
 * Kopien von Anhängen für andere Apps, unter cache/geoeffnet/<Mail>-<Stelle>/<Name>. Der
 * Bestand selbst bleibt für sie unerreichbar.
 */
class SharedFiles(private val context: Context) {
    private val root = File(context.cacheDir, "geoeffnet")

    @Throws(IOException::class)
    fun share(file: AttachmentEntity): Uri {
        val source = File(file.storedPath ?: throw IOException("Nicht auf dem Handy"))
        val folder = File(root, "${file.mailId}-${file.position}").apply { mkdirs() }
        val copy = File(folder, SafeFileName.of(file.name))
        if (copy.length() != source.length()) source.copyTo(copy, overwrite = true)
        folder.setLastModified(System.currentTimeMillis())
        return FileProvider.getUriForFile(context, "${context.packageName}.dateien", copy)
    }

    /** Kopien vom Vortag braucht niemand mehr. */
    fun deleteOld() {
        val before = System.currentTimeMillis() - 1.days.inWholeMilliseconds
        root.listFiles().orEmpty().filter { it.lastModified() < before }.forEach { it.deleteRecursively() }
    }

    companion object {
        /** Der Typ aus der Mail, wenn er etwas sagt, sonst der zur Endung. */
        fun typeOf(file: AttachmentEntity): String {
            val named = file.mimeType.substringBefore(';').trim().lowercase()
            if (TYPE.matches(named) && named != UNKNOWN) return named
            return MimeTypeMap.getSingleton().getMimeTypeFromExtension(SafeFileName.of(file.name).substringAfterLast('.', "").lowercase()) ?: UNKNOWN
        }

        private const val UNKNOWN = "application/octet-stream"
        private val TYPE = Regex("[a-z]+/[a-z0-9.+-]+")
    }
}
