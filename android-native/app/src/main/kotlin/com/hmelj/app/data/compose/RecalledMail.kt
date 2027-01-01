package com.hmelj.app.data.compose

import android.util.Base64
import android.util.Base64InputStream
import android.util.JsonReader
import android.util.JsonToken
import com.hmelj.app.data.storage.DraftFiles
import java.io.File
import java.io.IOException
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive

/**
 * Liest, was der Server beim Zurücknehmen einer geplanten Mail herausgibt. Die Anhänge stehen
 * mitten im JSON und können zusammen sehr groß sein, deshalb liegt immer nur einer im Speicher.
 */
class RecalledMail(val fields: Map<String, JsonElement>, val files: List<Pair<DraftFiles.Taken, String?>>) {
    companion object {
        @Throws(IOException::class)
        suspend fun read(answer: File, store: DraftFiles): RecalledMail {
            val fields = HashMap<String, JsonElement>()
            val files = ArrayList<Pair<DraftFiles.Taken, String?>>()
            JsonReader(answer.reader().buffered()).use { json ->
                json.beginObject()
                while (json.hasNext()) {
                    if (json.nextName() != "payload" || json.peek() != JsonToken.BEGIN_OBJECT) {
                        json.skipValue()
                        continue
                    }
                    json.beginObject()
                    while (json.hasNext()) {
                        val name = json.nextName()
                        if (name != "attachments" || json.peek() != JsonToken.BEGIN_ARRAY) {
                            fields[name] = value(json)
                            continue
                        }
                        json.beginArray()
                        while (json.hasNext()) attachment(json, store)?.let(files::add)
                        json.endArray()
                    }
                    json.endObject()
                }
            }
            return RecalledMail(fields, files)
        }

        private suspend fun attachment(json: JsonReader, store: DraftFiles): Pair<DraftFiles.Taken, String?>? {
            var name = ""
            var type = ""
            var cid: String? = null
            var content: String? = null
            json.beginObject()
            while (json.hasNext()) {
                val key = json.nextName()
                if (json.peek() != JsonToken.STRING) {
                    json.skipValue()
                    continue
                }
                when (key) {
                    "filename" -> name = json.nextString()
                    "contentType" -> type = json.nextString()
                    "cid" -> cid = json.nextString()
                    "contentBase64" -> content = json.nextString()
                    else -> json.skipValue()
                }
            }
            json.endObject()
            val bytes = Base64InputStream(content?.byteInputStream() ?: return null, Base64.DEFAULT)
            return when (val outcome = store.store(bytes, name, type)) {
                is DraftFiles.Outcome.Done -> outcome.file to cid
                else -> throw IOException("Anhang nicht gespeichert")
            }
        }

        private fun value(json: JsonReader): JsonElement = when (json.peek()) {
            JsonToken.STRING -> JsonPrimitive(json.nextString())
            JsonToken.NUMBER -> json.nextString().let { text -> text.toLongOrNull()?.let(::JsonPrimitive) ?: JsonPrimitive(text) }
            JsonToken.BOOLEAN -> JsonPrimitive(json.nextBoolean())
            JsonToken.BEGIN_OBJECT -> {
                json.beginObject()
                JsonObject(buildMap { while (json.hasNext()) put(json.nextName(), value(json)) }).also { json.endObject() }
            }
            JsonToken.BEGIN_ARRAY -> {
                json.beginArray()
                JsonArray(buildList { while (json.hasNext()) add(value(json)) }).also { json.endArray() }
            }
            else -> {
                json.skipValue()
                JsonNull
            }
        }
    }
}
