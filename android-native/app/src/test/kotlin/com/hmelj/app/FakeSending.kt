package com.hmelj.app

import com.hmelj.app.data.net.ServerJson
import java.util.UUID
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import mockwebserver3.MockResponse
import mockwebserver3.RecordedRequest
import mockwebserver3.SocketEffect

/** Senden, Geplantes und Entwürfe wie server/scheduledSend.js, aus dem Speicher. */
class FakeSending(private val server: FakeServer, private val now: () -> Long) {
    class Send(val key: String, val id: String, val body: JsonObject, var sendAt: Long, val scheduled: Boolean) {
        var state = "accepted"
        var error: String? = null
        var rejected = emptyList<String>()
        var keptIn: String? = null
        var draft: JsonObject? = null
        val subject get() = body.text("subject")
    }

    class Draft(val uid: Int, val body: JsonObject)

    val sends = LinkedHashMap<String, Send>()

    /** Betreff jeder Mail, die den Mailserver erreicht hat. */
    val delivered = ArrayList<String>()
    val drafts = LinkedHashMap<Int, Draft>()
    private val fates = HashMap<String, String>()
    val goneFiles = HashSet<String>()
    var undoMs = 0L

    /** Fällige Erinnerungen, wie der Server sie nennt. */
    val followUps = ArrayList<JsonObject>()

    /** Was der Mailserver mit der nächsten Mail tut: sent, failed, unclear oder partly. */
    var outcome: (Send) -> String = { "sent" }

    /** Antwortet auf jede Anfrage an `/api/send` so. */
    var refuse: MockResponse? = null

    /** Läuft, während die App noch auf die Antwort wartet. Der Server hat die Anfrage da schon ausgeführt. */
    var during: (String, String) -> Unit = { _, _ -> }

    /** Antwortet auf das Senden dieser Mail so. */
    var refuseMail: (JsonObject) -> MockResponse? = { null }

    /** Antwortet auf das Sichern dieses Entwurfs so. */
    var refuseDraft: (JsonObject) -> MockResponse? = { null }

    /** Ein Server von früher: kennt `key` beim Zurückholen nicht. */
    var old = false

    private class Recalled(val key: String, val payload: JsonObject, val unclear: Boolean)
    private val recalled = HashMap<String, Recalled>()

    /** Was er für die App noch aufhebt, bis sie es bestätigt. */
    val kept get() = synchronized(server) { recalled.size }

    /** Die Anfrage kommt an, die Antwort nicht. */
    var lose: (String, String) -> Boolean = { _, _ -> false }

    /** Antwortet statt des Servers, der von der Anfrage nichts mitbekommt. */
    var instead: (RecordedRequest) -> MockResponse? = { null }

    /** Der Server hat die Anfrage ausgeführt, an der App kommt aber das hier an. */
    var after: (RecordedRequest) -> MockResponse? = { null }

    init {
        if ("Drafts" !in server.folders) server.folder("Drafts", specialUse = "\\Drafts")
        server.extra = { request ->
            val path = request.url.encodedPath
            val answer = instead(request) ?: answer(path, request).let { after(request) ?: it }
            if (answer != null) during(request.method, path)
            // Auch die Nachfrage, ob hmelj überhaupt da ist. Beantworten würde sie der [server].
            if ((answer != null || path == "/api/accounts") && lose(request.method, path)) (if (request.method == "DELETE") LOST else FakeServer.HANG_UP) else answer
        }
    }

    /** Am Desktop geschrieben und geplant. */
    fun plannedElsewhere(body: JsonObject, sendAt: Long) = synchronized(server) { UUID.randomUUID().toString().let { sends[it] = Send(it, UUID.randomUUID().toString(), body, sendAt, true) } }

    /** Die Zeit vergeht: Fälliges geht hinaus. */
    fun tick() = synchronized(server) { sends.values.filter { it.state == "accepted" && it.sendAt <= now() }.forEach(::deliver) }

    private fun deliver(send: Send) {
        when (outcome(send)) {
            "sent" -> { delivered += send.subject; send.state = "sent" }
            "partly" -> { delivered += send.subject; send.state = "sent"; send.rejected = listOf("weg@post.example") }
            "unclear" -> { delivered += send.subject; send.state = "unclear"; send.error = "Verbindung verloren" }
            "failed" -> {
                send.state = "failed"
                send.error = "550 Mailbox unavailable"
                send.keptIn = "drafts"
                send.draft = buildJsonObject { put("account", "K"); put("folder", "Drafts"); put("uid", store(send.body)) }
            }
        }
        if (send.state == "sent") send.body.text("draftId").takeIf { it.isNotEmpty() }?.let { fates[it] = "sent" }
    }

    /** Ein anderes Gerät verschickt oder verwirft denselben Entwurf. */
    fun decide(draftId: String, state: String) {
        fates[draftId] = state
    }

    /** Ein anderes Gerät speichert denselben Entwurf: Die alte Fassung geht, eine neue kommt. */
    fun saveElsewhere(uid: Int, html: String): Int = synchronized(server) {
        val old = drafts.getValue(uid).body
        drop(uid)
        store(JsonObject(old + ("html" to JsonPrimitive(html))))
    }

    fun drop(uid: Int) = synchronized(server) {
        drafts -= uid
        server.remove("Drafts", uid)
        server.changed("Drafts")
    }

    private fun store(body: JsonObject): Int {
        val uid = server.freshUid("Drafts")
        drafts[uid] = Draft(uid, body)
        server.put(FakeServer.Row("Drafts", uid, "d$uid-${UUID.randomUUID()}", body.text("subject"), date = now()))
        server.changed("Drafts")
        return uid
    }

    private fun view(send: Send?, key: String) = if (send == null) buildJsonObject { put("sendKey", key); put("state", "unknown") } else buildJsonObject {
        put("sendKey", key); put("state", send.state); put("scheduled", send.scheduled); put("sendAt", send.sendAt); put("error", send.error)
        if (send.state != "sent" && send.state != "cancelled" && send.keptIn == null) put("id", send.id)
        put("rejected", JsonArray(send.rejected.map(::JsonPrimitive)))
        send.keptIn?.let { put("keptIn", it) }
        send.draft?.let { put("draft", it) }
    }

    private fun error(status: Int, code: String? = null, more: JsonObject = JsonObject(emptyMap())) = FakeServer.json(JsonObject(more + mapOf("error" to JsonPrimitive("x")) + (code?.let { mapOf("code" to JsonPrimitive(it)) } ?: emptyMap())), status)

    private fun answer(path: String, request: RecordedRequest): MockResponse? {
        fun body() = ServerJson.parseToJsonElement(request.body!!.utf8()).jsonObject
        val parts = request.url.pathSegments
        return when {
            path == "/api/send" -> refuse ?: body().let { refuseMail(it) ?: send(it) }
            path == "/api/sends" -> FakeServer.json(buildJsonObject { put("sends", JsonArray(request.url.queryParameter("keys")!!.split(',').map { view(sends[it], it) })) })
            path == "/api/drafts" -> body().let { refuseDraft(it) ?: save(it) }
            path == "/api/scheduled" -> FakeServer.json(JsonArray(sends.values.filter { it.state == "accepted" || it.state == "unclear" }.map { send ->
                buildJsonObject {
                    put("id", send.id); put("sendAt", send.sendAt); put("state", if (send.state == "unclear") "unresolved" else "pending"); put("subject", send.subject); put("to", send.body.text("to"))
                }
            }))
            path == "/api/follow-ups" -> FakeServer.json(buildJsonObject { put("due", JsonArray(followUps)); put("upcoming", JsonArray(emptyList())) })
            path.startsWith("/api/follow-ups/") -> {
                followUps.removeAll { it.text("id") == parts[2] }
                FakeServer.json(buildJsonObject { put("ok", true) })
            }
            path.startsWith("/api/scheduled/") -> if (request.method == "DELETE") recall(parts[2], parts.getOrNull(3) == "recalled", request.url.queryParameter("key")) else scheduled(parts[2], request)
            parts.size == 3 && parts[1] == "messages" && parts[2] == "Drafts" && request.method == "GET" ->
                FakeServer.json(buildJsonObject { put("messages", JsonArray(drafts.keys.sortedDescending().map { uid -> buildJsonObject { put("uid", uid) } })) })
            parts.size == 4 && parts[2] == "Drafts" && parts[3] == "bodies" -> bodies(body())
            path == "/api/actions" && body()["kind"]?.jsonPrimitive?.content == "delete" -> {
                for (mail in body().getValue("mails").jsonArray.map { it.jsonObject }) if (mail.text("folder") == "Drafts") {
                    val uid = mail.text("uid").toInt()
                    drafts.remove(uid)?.let { fates[it.body.text("draftId")] = "discarded" }
                }
                null
            }
            else -> null
        }
    }

    private fun send(body: JsonObject): MockResponse {
        val key = body.text("sendKey")
        require(key.isNotEmpty()) { "Ohne sendKey" }
        sends[key]?.let { return FakeServer.json(buildJsonObject { put("queued", true); put("already", true); put("send", view(it, key)) }) }
        if (body.text("to").isEmpty()) return error(400)
        val fate = fates[body.text("draftId")]
        if (fate != null && body.text("resend") != "t-$fate") return error(409, null, buildJsonObject { put("draftFate", buildJsonObject { put("state", fate); put("token", "t-$fate") }) })
        body["attachments"]?.jsonArray?.forEachIndexed { i, file ->
            val at = file.jsonObject["ref"]?.jsonObject
            if (at != null && "${at.text("folder")}/${at.text("uid")}/${at.text("index")}" in goneFiles) return error(410, "attachment-gone", buildJsonObject { put("attachment", i) })
        }
        val at = body["sendAt"]?.jsonPrimitive?.longOrNull
        val send = Send(key, UUID.randomUUID().toString(), body, at ?: (now() + undoMs), at != null)
        sends[key] = send
        replace(body)
        return FakeServer.json(buildJsonObject { put("queued", true); put("send", view(send, key)) })
    }

    private fun replace(body: JsonObject) {
        val uid = body.text("previousUid").toIntOrNull() ?: return
        if (uid in drafts) drop(uid)
    }

    private fun save(body: JsonObject): MockResponse {
        replace(body)
        return FakeServer.json(buildJsonObject { put("ok", true); put("uid", store(body)); put("uidv", "1") })
    }

    private fun scheduled(id: String, request: RecordedRequest): MockResponse {
        val send = sends.values.firstOrNull { it.id == id && it.state in listOf("accepted", "unclear") } ?: return error(404)
        when (request.method) {
            // Die Vorschau nennt Anhänge, ihren Inhalt aber nicht.
            "GET" -> return FakeServer.json(JsonObject(send.body + ("attachments" to JsonArray(send.body["attachments"]?.jsonArray.orEmpty().map { JsonObject(it.jsonObject - "contentBase64") }))))
            "PATCH" -> {
                send.sendAt = ServerJson.parseToJsonElement(request.body!!.utf8()).jsonObject["sendAt"]!!.jsonPrimitive.longOrNull!!
                send.state = "accepted"
            }
        }
        return FakeServer.json(buildJsonObject { put("ok", true) })
    }

    /** server/scheduledSend.js, recallWithKey und confirmRecall. */
    private fun recall(id: String, confirmed: Boolean, key: String?): MockResponse {
        if (old && confirmed) return MockResponse.Builder().code(404).addHeader("Content-Type", "text/html").body("<!DOCTYPE html><pre>Cannot DELETE</pre>").build()
        if (!old && key != null && !KEY.matches(key)) return error(400)
        val before = recalled[id]?.takeIf { it.key == key }
        if (confirmed) {
            if (before != null) recalled -= id
            return FakeServer.json(buildJsonObject { put("ok", true) })
        }
        val send = sends.values.firstOrNull { it.id == id && it.state in listOf("accepted", "unclear", "sending") }
        val mail = before ?: run {
            if (send == null) return if (old) error(404) else error(404, "scheduled-gone")
            if (send.state == "sending") return if (old) error(409) else error(409, "sending")
            Recalled(key.orEmpty(), send.body, send.state == "unclear").also {
                send.state = "cancelled"
                if (!old && key != null) recalled[id] = it
            }
        }
        return FakeServer.json(buildJsonObject { put("ok", true); put("payload", mail.payload); if (mail.unclear && !old) put("unclear", true) })
    }

    private fun bodies(request: JsonObject): MockResponse {
        val wanted = request.getValue("uids").jsonArray.map { it.jsonPrimitive.int }
        val (here, gone) = wanted.partition { it in drafts }
        return FakeServer.json(buildJsonObject {
            put("messages", JsonArray(here.map { uid ->
                val body = drafts.getValue(uid).body
                buildJsonObject {
                    put("uid", "$uid"); put("messageId", "<${server.mails.getValue("Drafts" to uid).messageId}>"); put("draftId", body["draftId"] ?: JsonNull); put("subject", body.text("subject")); put("html", body.text("html"))
                    put("to", JsonArray(listOf(buildJsonObject { put("address", body.text("to")) }))); put("text", body.text("text"))
                    put("attachments", JsonArray((body["attachments"]?.jsonArray ?: emptyList()).map { file -> buildJsonObject { put("filename", file.jsonObject.text("filename")); put("contentType", "text/plain"); put("size", 5) } }))
                }
            }))
            put("gone", JsonArray(gone.map(::JsonPrimitive)))
            put("failed", JsonArray(emptyList()))
        })
    }

    companion object {
        /** Ohne Inhalt in der Anfrage reißt die Verbindung erst bei der Antwort ab. */
        private val LOST = MockResponse.Builder().onResponseStart(SocketEffect.ShutdownConnection).build()
        private val KEY = Regex("[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")

        fun JsonObject.text(name: String) = (this[name] as? JsonPrimitive)?.contentOrNull.orEmpty()
    }
}
