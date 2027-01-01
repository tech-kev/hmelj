package com.hmelj.app

import com.hmelj.app.data.net.ServerJson
import java.util.Collections
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import mockwebserver3.SocketEffect

/**
 * Ein hmelj-Server aus dem Speicher, der sich an den Vertrag von server/appSync.js hält:
 * ein Protokoll mit fortlaufenden Nummern, dazu der heutige Stand jeder Zeile.
 */
class FakeServer : Dispatcher() {
    data class Row(val folder: String, val uid: Int, val messageId: String?, val subject: String, val seen: Boolean = true, val date: Long = uid.toLong(), val labels: List<String>? = null, val flagged: Boolean = false, val size: Int = 100)

    class Folder(var rows: String = "complete", val specialUse: String? = null, val order: Int, var uidv: Int = 1)

    private sealed interface Entry {
        data class Mail(val folder: String, val uid: Int) : Entry
        data class Changed(val folder: String) : Entry
        data class Renamed(val from: String, val to: String) : Entry
        data class Reset(val folder: String) : Entry
    }

    val web = MockWebServer().also { it.dispatcher = this }
    val folders = LinkedHashMap<String, Folder>()
    val mails = LinkedHashMap<Pair<String, Int>, Row>()
    private val log = ArrayList<Entry>()
    private var floor = 0
    var epoch = "aaaaaaaaaaaaaaaa"
    var ready = true
    var accounts = listOf("K")
    var settings = "{}"
    val requests = ArrayList<String>()

    /** Abgeholte Texte und Dateien, in dieser Reihenfolge. */
    val bodies: MutableList<Pair<String, Int>> = Collections.synchronizedList(ArrayList())
    val files: MutableList<List<String>> = Collections.synchronizedList(ArrayList())
    val attachments = HashMap<Pair<String, Int>, JsonArray>()

    /** hmelj ist da, aber sein Mailserver nicht: Jede gefragte Mail steht unter `failed`, wie beim echten Server. */
    var mailServerDown = false

    /** Konten, deren Anbieter gerade nichts hergibt, etwa nach geändertem Passwort. */
    val accountsDown = HashSet<String>()

    /** Ab 1.19: nennt zu jeder nicht gelesenen Mail den Grund und prüft `uidv` auch bei Anhängen. */
    var modern = false

    /** Mails, an denen der Server scheitert. */
    val unreadable = HashSet<Pair<String, Int>>()
    var subjectRules = "[]"

    /** Macht jeden Text länger. */
    var padding = ""

    /** Was statt der Antwort Nummer n geschieht. Die Anfrage kam an, die App erfährt nur nichts davon. */
    var fault: (request: Int) -> MockResponse? = { null }

    fun folder(path: String, rows: String = "complete", specialUse: String? = null) {
        folders[path] = Folder(rows, specialUse, folders.size)
        log += Entry.Changed(path)
    }

    fun put(row: Row) {
        mails[row.folder to row.uid] = row
        log += Entry.Mail(row.folder, row.uid)
    }

    fun remove(folder: String, uid: Int) {
        mails -= folder to uid
        log += Entry.Mail(folder, uid)
    }

    fun move(folder: String, uid: Int, to: String, newUid: Int) {
        val row = mails.getValue(folder to uid)
        remove(folder, uid)
        put(row.copy(folder = to, uid = newUid))
    }

    fun rename(from: String, to: String) {
        folders[to] = requireNotNull(folders.remove(from))
        for (row in mails.values.filter { it.folder == from }) {
            mails -= from to row.uid
            mails[to to row.uid] = row.copy(folder = to)
        }
        log += Entry.Renamed(from, to)
        log += Entry.Changed(to)
        log += Entry.Changed(from)
        mails.values.filter { it.folder == to }.forEach { log += Entry.Mail(to, it.uid) }
    }

    /** Neu nummeriert: Jede Mail hat eine andere Nummer, manche die einer anderen von vorher. */
    fun renumber(folder: String, number: (Int) -> Int) {
        val rows = mails.values.filter { it.folder == folder }
        rows.forEach { mails -= folder to it.uid }
        folders.getValue(folder).uidv++
        log += Entry.Reset(folder)
        log += Entry.Changed(folder)
        rows.forEach { put(it.copy(uid = number(it.uid))) }
    }

    fun drop(path: String) {
        folders -= path
        mails.values.filter { it.folder == path }.forEach { mails -= path to it.uid }
        log += Entry.Reset(path)
        log += Entry.Changed(path)
    }

    fun changed(path: String) {
        log += Entry.Changed(path)
    }

    /** Der ganze Stand ist neu, zum Beispiel nach dem Einspielen einer Sicherung. */
    fun newDatabase() {
        epoch = "bbbbbbbbbbbbbbbb"
        log.clear()
        floor = 0
    }

    override fun dispatch(request: RecordedRequest): MockResponse {
        val path = request.url.encodedPath
        requests += path + "?" + request.url.encodedQuery.orEmpty()
        val answer = answer(path, request)
        return fault(requests.size) ?: answer
    }

    private fun answer(path: String, request: RecordedRequest): MockResponse {
        if (path == "/api/accounts") return json(JsonArray(accounts.map { buildJsonObject { put("id", it); put("label", it); put("email", "$it@post.example") } }))
        if (path == "/api/subject-rules") return json(ServerJson.parseToJsonElement(subjectRules))
        if (path == "/api/settings") return json(ServerJson.parseToJsonElement(settings))
        if (request.url.queryParameter("account") !in accounts) return json(ServerJson.parseToJsonElement("""{"error":"x","code":"account-gone"}"""), 404)
        val limit = (request.url.queryParameter("limit") ?: "500").toInt()
        return when (path) {
            "/api/changes" -> changes(request.url.queryParameter("since"), limit)
            "/api/changes/rows" -> rows(ServerJson.parseToJsonElement(request.body!!.utf8()).jsonObject)
            else -> content(request)
        }
    }

    /** `POST /api/messages/:folder/bodies` und die Dateien darunter. */
    private fun content(request: RecordedRequest): MockResponse {
        val parts = request.url.pathSegments
        if (parts.last() != "bodies") {
            val wantedUidv = request.url.queryParameter("uidv")
            if (modern && wantedUidv != null && wantedUidv != "${folders[parts[2]]?.uidv}") return json(ServerJson.parseToJsonElement("""{"error":"x","code":"renumbered"}"""), 409)
            if (request.url.queryParameter("account") in accountsDown) return json(ServerJson.parseToJsonElement("""{"error":"x"}"""), 500)
            files += parts.drop(2)
            return MockResponse.Builder().body("Inhalt von ${parts.last()}").build()
        }
        val body = ServerJson.parseToJsonElement(request.body!!.utf8()).jsonObject
        // Ohne diese Angabe käme die Fassung mit der Bilder-Regel des Benutzers, die darf nie gespeichert werden.
        if (body["neutral"]?.jsonPrimitive?.content != "true") return json(ServerJson.parseToJsonElement("{}"), 400)
        val wanted = body.getValue("uids").jsonArray.map { it.jsonPrimitive.int }
        val uidv = body["uidv"]?.jsonPrimitive?.contentOrNull
        if (uidv != null && uidv != "${folders[parts[2]]?.uidv}") return json(ServerJson.parseToJsonElement("""{"error":"renumbered"}"""), 409)
        val down = mailServerDown || request.url.queryParameter("account") in accountsDown
        bodies += wanted.map { parts[2] to it }
        val (known, gone) = wanted.partition { (parts[2] to it) in mails }
        val (failed, here) = known.partition { down || (parts[2] to it) in unreadable }
        return json(buildJsonObject {
            put("messages", JsonArray(here.map { uid ->
                buildJsonObject {
                    put("uid", uid); put("messageId", mails.getValue(parts[2] to uid).messageId?.let { "<$it>" })
                    put("date", java.time.Instant.ofEpochMilli(mails.getValue(parts[2] to uid).date).toString())
                    put("from", ServerJson.parseToJsonElement("""[{"address":"nora@post.example"}]"""))
                    put("html", "<p>Text ${parts[2]} $uid</p>$padding"); put("text", "Text $uid")
                    put("attachments", attachments[parts[2] to uid] ?: JsonArray(emptyList()))
                }
            }))
            put("gone", JsonArray(gone.map(::JsonPrimitive)))
            put("failed", JsonArray(failed.map(::JsonPrimitive)))
            if (modern) put("reasons", JsonObject(failed.associate { "$it" to JsonPrimitive(if (down) "later" else "unreadable") }))
        })
    }

    private fun changes(since: String?, limit: Int): MockResponse {
        if (since == null) return json(page("$epoch.${floor + log.size}", emptyList(), folders.keys, emptyList(), last = true))
        val (known, number) = since.split('.')
        if (known != epoch) return resync("database")
        val from = number.toInt() - floor
        if (from !in 0..log.size) return resync("expired")
        val entries = log.subList(from, minOf(from + limit, log.size)).toList()
        val last = from + entries.size == log.size
        val touched = entries.filterIsInstance<Entry.Changed>().mapTo(LinkedHashSet()) { it.folder }
        return json(page("$epoch.${floor + from + entries.size}", entries, touched.filter { it in folders }, touched.filter { it !in folders }, last))
    }

    private fun page(cursor: String, entries: List<Entry>, shown: Collection<String>, gone: List<String>, last: Boolean) = buildJsonObject {
        val touched = entries.filterIsInstance<Entry.Mail>().distinct()
        put("cursor", cursor)
        put("more", !last)
        put("renamed", JsonArray(entries.filterIsInstance<Entry.Renamed>().map { buildJsonObject { put("from", it.from); put("to", it.to) } }))
        put("reset", JsonArray(entries.filterIsInstance<Entry.Reset>().map { JsonPrimitive(it.folder) }.distinct()))
        put("removed", JsonArray(touched.filter { (it.folder to it.uid) !in mails }.map { buildJsonObject { put("folder", it.folder); put("uid", it.uid) } }))
        put("rows", JsonArray(touched.mapNotNull { mails[it.folder to it.uid] }.map(::rowOf)))
        put("folders", JsonArray(shown.map { path ->
            val folder = folders.getValue(path)
            buildJsonObject {
                put("path", path); put("name", path); put("order", folder.order); put("rows", folder.rows); put("uidv", "${folder.uidv}")
                put("specialUse", folder.specialUse); put("unseen", mails.values.count { it.folder == path && !it.seen })
            }
        }))
        put("foldersGone", JsonArray(gone.map(::JsonPrimitive)))
        if (last) {
            put("ready", ready)
            put("pending", JsonArray(folders.filterValues { it.rows == "pending" }.keys.map(::JsonPrimitive)))
        }
    }

    private fun rows(request: JsonObject): MockResponse {
        val wanted = request.getValue("folders").jsonArray.map { it.jsonPrimitive.content }
        val limit = request.getValue("limit").jsonPrimitive.int
        var after = request["after"]?.jsonPrimitive?.contentOrNull
        if (after != null && after.substringBeforeLast('#') != wanted.first()) return json(ServerJson.parseToJsonElement("""{"error":"after"}"""), 400)
        val out = ArrayList<Row>()
        val done = ArrayList<String>()
        var next: String? = null
        for (folder in wanted) {
            val start = after?.substringAfterLast('#')?.toInt() ?: Int.MAX_VALUE
            after = null
            val found = mails.values.filter { it.folder == folder && it.uid < start }.sortedByDescending { it.uid }
            val room = limit - out.size
            out += found.take(room)
            if (found.size > room) {
                next = "$folder#${if (room > 0) found[room - 1].uid else start}"
                break
            }
            done += folder
            if (out.size == limit) break
        }
        return json(buildJsonObject {
            put("rows", JsonArray(out.map(::rowOf)))
            put("done", JsonArray(done.map(::JsonPrimitive)))
            put("after", next)
        })
    }

    private fun rowOf(row: Row) = buildJsonObject {
        put("folder", row.folder); put("uid", row.uid); put("messageId", row.messageId); put("subject", row.subject); put("size", row.size)
        put("seen", row.seen); put("flagged", row.flagged); put("date", java.time.Instant.ofEpochMilli(row.date).toString()); put("preview", null as String?)
        put("from", buildJsonObject { put("name", "Nora"); put("address", "nora@post.example") })
        row.labels?.let { put("labels", JsonArray(it.map(::JsonPrimitive))) }
    }

    private fun resync(reason: String) = json(ServerJson.parseToJsonElement("""{"error":"x","code":"resync","reason":"$reason"}"""), 409)

    companion object {
        fun json(body: JsonElement, code: Int = 200): MockResponse =
            MockResponse.Builder().code(code).addHeader("Content-Type", "application/json").body(body.toString()).build()

        val HANG_UP: MockResponse = MockResponse.Builder().onRequestBody(SocketEffect.ShutdownConnection).build()
        val CUT_OFF: MockResponse = MockResponse.Builder().body("{\"rows\":[" + " ".repeat(5000)).onResponseBody(SocketEffect.ShutdownConnection).build()
    }
}
