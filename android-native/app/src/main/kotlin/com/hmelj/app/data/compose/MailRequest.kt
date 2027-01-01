package com.hmelj.app.data.compose

import com.hmelj.app.data.db.DraftAttachmentEntity
import com.hmelj.app.data.net.ServerJson
import java.io.File
import java.io.IOException
import java.util.Base64
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody
import okio.BufferedSink

/**
 * Der Inhalt von `POST /api/send` und `POST /api/drafts`. Eigene Dateien liest er beim Senden
 * in Stücken von der Platte, im Speicher liegt nie eine ganze.
 */
class MailRequest(fields: JsonObject, private val files: List<Part>) : RequestBody() {
    sealed interface Part {
        data class Reference(val ref: AttachmentRef, val name: String, val type: String, val contentId: String?) : Part
        data class Own(val file: File, val name: String, val type: String, val contentId: String?) : Part
    }

    private val head = JsonObject(fields - "attachments").toString().removeSuffix("}")

    /** Etwas davon ging auf die Leitung. Sonst kann der Server nichts davon wissen. */
    @Volatile
    var started = false
        private set

    /** Name des Anhangs, der sich beim Senden nicht mehr lesen ließ. An der Verbindung lag es dann nicht. */
    @Volatile
    var unreadable: String? = null
        private set

    override fun contentType() = TYPE

    override fun contentLength(): Long {
        var length = head.encodeToByteArray().size + START.length + END.length + (files.size - 1).coerceAtLeast(0).toLong()
        for (part in files) {
            length += before(part).encodeToByteArray().size
            if (part is Part.Own) length += (part.file.length() + 2) / 3 * 4 + QUOTE.length
        }
        return length
    }

    override fun writeTo(sink: BufferedSink) {
        started = true
        sink.writeUtf8(head).writeUtf8(START)
        files.forEachIndexed { i, part ->
            if (i > 0) sink.writeUtf8(",")
            sink.writeUtf8(before(part))
            if (part is Part.Own) {
                write(part, sink)
                sink.writeUtf8(QUOTE)
            }
        }
        sink.writeUtf8(END)
    }

    private fun write(part: Part.Own, sink: BufferedSink) {
        val encoder = Base64.getEncoder()
        // Durch drei teilbar, damit kein Stück ein Füllzeichen braucht.
        val buffer = ByteArray(48 * 1024)
        fun <T> read(source: () -> T): T = try {
            source()
        } catch (e: IOException) {
            unreadable = part.name
            throw e
        }
        read(part.file::inputStream).use { source ->
            while (true) {
                val count = read { source.readNBytes(buffer, 0, buffer.size) }
                if (count == 0) break
                sink.write(encoder.encode(if (count == buffer.size) buffer else buffer.copyOf(count)))
            }
        }
    }

    /** Alles bis zum Inhalt der Datei. */
    private fun before(part: Part): String = when (part) {
        is Part.Reference -> JsonObject(
            mapOf("ref" to ServerJson.encodeToJsonElement(AttachmentRef.serializer(), part.ref)) + describe(part.name, part.type, part.contentId),
        ).toString()
        is Part.Own -> JsonObject(describe(part.name, part.type, part.contentId)).toString().removeSuffix("}") + ",\"contentBase64\":\""
    }

    private fun describe(name: String, type: String, contentId: String?) =
        listOfNotNull("filename" to JsonPrimitive(name), "contentType" to JsonPrimitive(type), contentId?.let { "cid" to JsonPrimitive(it) }).toMap()

    companion object {
        private val TYPE = "application/json".toMediaType()
        private const val START = ",\"attachments\":["
        private const val END = "]}"
        private const val QUOTE = "\"}"

        /** Felder ohne Wert fehlen in der Anfrage. */
        fun fields(vararg pairs: Pair<String, Any?>): JsonObject = JsonObject(
            buildMap {
                for ((name, value) in pairs) when (value) {
                    null -> Unit
                    is String -> put(name, JsonPrimitive(value))
                    is Boolean -> put(name, JsonPrimitive(value))
                    is Number -> put(name, JsonPrimitive(value))
                    is JsonObject -> put(name, value)
                    is JsonArray -> put(name, value)
                    is JsonPrimitive -> put(name, value)
                    else -> error("Unbekannter Wert für $name")
                }
            },
        )
    }
}

/** Ein Anhang, zu dem es weder eine Datei noch einen Verweis gibt. Null: Von ihm ist nur noch bekannt, dass er dazugehört. */
class MissingFile(val attachment: DraftAttachmentEntity?) : Exception()
