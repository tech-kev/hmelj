package com.hmelj.app

import android.net.Uri
import androidx.test.core.app.ApplicationProvider
import com.hmelj.app.data.storage.DraftFiles
import java.io.File
import java.io.InputStream
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class DraftFilesTest {
    private val context: android.content.Context = ApplicationProvider.getApplicationContext()
    private val files = DraftFiles(context)
    private val kept get() = File(context.filesDir, "entwuerfe").listFiles().orEmpty().toList()

    /** Behauptet nichts über seine Größe und hört nie auf. */
    private class Endless : InputStream() {
        var given = 0L
        override fun read(): Int = 1.also { given++ }
        override fun read(b: ByteArray, off: Int, len: Int): Int = len.also { given += len }
    }

    @Test
    fun `Was zu groß wird, bricht ab und lässt nichts liegen`() = runBlocking {
        val source = Endless()
        assertEquals(DraftFiles.Outcome.TooBig, files.store(source, "riesig.bin", "", room = 1_000_000))
        assertTrue("Gelesen wird kaum mehr als erlaubt: ${source.given}", source.given < 1_200_000)
        assertTrue(kept.isEmpty())
    }

    @Test
    fun `Eigene Dateien der App sind nie ein Anhang`() = runBlocking {
        val secret = File(File(context.cacheDir, "anhaenge").apply { mkdirs() }, "sitzung.txt").apply { writeText("geheim") }
        val own = listOf(
            Uri.fromFile(secret), Uri.parse(secret.path), Uri.parse("content://${context.packageName}.dateien/anhaenge/sitzung.txt"),
            Uri.parse("content://0@${context.packageName}.dateien/anhaenge/sitzung.txt"), Uri.parse("content:///sitzung.txt"),
        )
        for (uri in own) assertEquals(uri.toString(), DraftFiles.Outcome.Refused, files.take(uri, DraftFiles.LIMIT))
        assertTrue(kept.isEmpty())
    }

    @Test
    fun `Aus dem Namen wird kein Pfad`() = runBlocking {
        val done = files.store("x".byteInputStream(), "../../databases/hmelj.db", "text/plain") as DraftFiles.Outcome.Done
        assertTrue(done.file.name, '/' !in done.file.name)
        assertEquals(File(context.filesDir, "entwuerfe"), File(done.file.path).parentFile)
    }
}
