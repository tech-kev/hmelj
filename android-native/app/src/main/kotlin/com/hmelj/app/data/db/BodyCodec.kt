package com.hmelj.app.data.db

import java.io.ByteArrayOutputStream
import java.util.zip.Deflater
import java.util.zip.Inflater
import java.util.zip.InflaterInputStream

/** Mailtexte gepackt speichern: HTML-Mails bestehen zum größten Teil aus Wiederholungen. */
object BodyCodec {
    fun pack(html: String): ByteArray {
        val deflater = Deflater(Deflater.DEFAULT_COMPRESSION, true)
        try {
            deflater.setInput(html.toByteArray())
            deflater.finish()
            val out = ByteArrayOutputStream(html.length / 4 + 64)
            val buffer = ByteArray(8192)
            while (!deflater.finished()) out.write(buffer, 0, deflater.deflate(buffer))
            return out.toByteArray()
        } finally {
            deflater.end()
        }
    }

    fun unpack(packed: ByteArray): String {
        val inflater = Inflater(true)
        try {
            return InflaterInputStream(packed.inputStream(), inflater).readBytes().decodeToString()
        } finally {
            inflater.end()
        }
    }
}
