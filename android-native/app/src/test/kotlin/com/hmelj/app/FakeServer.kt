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

    /** Konten, deren Mailserver die Anmeldung ablehnt, und nach wie vielen Sekunden wieder gefragt werden darf. */
    val loginRejected = HashMap<String, Int>()

    /** Nach so vielen Mails lehnt der Mailserver mitten in einer Anfrage ab. */
    var rejectsAfter: Int? = null

    /** Mails, die der Mailserver nie rechtzeitig liefert. Ist es die einzige gefragte, antwortet hmelj mit 503. */
    val slow = HashSet<Pair<String, Int>>()

    private fun refusedLogin(account: String?) = loginRejected[account]?.let { json(ServerJson.parseToJsonElement("""{"error":"x","code":"login-rejected","retryAfter":$it}"""), 503) }

    /** Ab 1.19: nennt zu jeder nicht gelesenen Mail den Grund und prüft `uidv` auch bei Anhängen. */
    var modern = false

    /** Mails, an denen der Server scheitert. */
    val unreadable = HashSet<Pair<String, Int>>()
    var subjectRules = "[]"

    /** Macht jeden Text länger. */
    var padding = ""

    /** Weitere Endpunkte, siehe FakeSending. */
    var extra: (RecordedRequest) -> MockResponse? = { null }

    /** Was statt der Antwort Nummer n geschieht. Die Anfrage kam an, die App erfährt nur nichts davon. */
    var fault: (request: Int) -> MockResponse? = { null }

    /** Was statt jeder Ausführung als Antwort kommt, etwa von einem Filter davor. */
    var stumbles: (RecordedRequest) -> MockResponse? = { null }

    /** Anfragen an diese Adressen kommen gar nicht erst an. */
    var unreachable: (path: String) -> Boolean = { false }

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

    // Aktionen aus dem Ausgang, wie server/appActions.js

    /** Mit der Nummerierung von damals: Eine wiederholte Antwort nennt sie, auch wenn der Ordner inzwischen neu zählt. */
    private data class Spot(val folder: String, val uid: Int, val moved: Boolean = false, val uidv: Int? = null)

    private class Entry2(val before: Row?, val from: Spot, var now: Spot?, var status: String, val reason: String? = null, var snoozeId: String? = null, val undo: (() -> Unit)? = null)

    private class Done(val print: String, val entries: List<Entry2>, var undone: Boolean = false)

    class Snoozed(val id: String, var wakeAt: Long, var folder: String, var uid: Int, val from: String, val subject: String)

    private val ledger = HashMap<String, Done>()
    private val cancelled = HashSet<String>()
    private val nextUid = HashMap<String, Int>()
    val snoozed = ArrayList<Snoozed>()

    /** „Wieder da“: Message-ID → Kennung und Zeit. */
    val returned = HashMap<String, Pair<String, Long>>()
    private var counter = 0

    /** So oft hat eine Aktion wirklich etwas getan, je Kennung. */
    val executed = HashMap<String, Int>()

    /** Lehnt jede neue Aktion so ab: Status und Code. */
    var refuse: Pair<Int, String?>? = null

    /** Was Löschen außerhalb des Papierkorbs bedeutet: die Einstellung des Kontoeigentümers, trash oder expunge. */
    var deleteBehavior = "trash"

    /** Was ein Auftrag endgültig gelöscht hat. Niemand bekommt es zurück. */
    val purged: MutableList<Row> = Collections.synchronizedList(ArrayList())

    private fun purge(folder: String, uid: Int) {
        purged += mails.getValue(folder to uid)
        remove(folder, uid)
        changed(folder)
    }

    /** So lange hängt der Mailserver eines Kontos an jeder Aktion. */
    val hangs = HashMap<String, Long>()

    /** Mails, an denen eine Serveraufgabe scheitert. */
    var jobFails: (Row) -> Boolean = { false }

    /** Ordner, in die der Mailserver nichts aufnimmt. */
    val readOnly = HashSet<String>()

    /** Ein Archivfilter: Betreff enthält → Ordner. */
    var archiveFilter: Pair<String, String>? = null

    fun freshUid(folder: String): Int = maxOf(nextUid[folder] ?: 0, mails.keys.filter { it.first == folder }.maxOfOrNull { it.second } ?: 0).plus(1).also { nextUid[folder] = it }

    fun moveTo(folder: String, uid: Int, to: String): Int = freshUid(to).also {
        move(folder, uid, to, it)
        changed(folder)
        changed(to)
    }

    private fun spot(folder: String, uid: Int, moved: Boolean = false) = Spot(folder, uid, moved, folders[folder]?.uidv)

    /** Was heute unter dieser Adresse liegt, oder nichts, wenn der Ordner seither neu nummeriert ist. */
    private fun rowAt(spot: Spot) = mails[spot.folder to spot.uid]?.takeIf { spot.uidv == folders[spot.folder]?.uidv }

    private fun find(mail: JsonObject): Spot? {
        val folder = mail["folder"]!!.jsonPrimitive.content
        val uid = mail["uid"]!!.jsonPrimitive.content.toLong().toInt()
        val messageId = mail["messageId"]?.jsonPrimitive?.contentOrNull
        val uidv = mail["uidv"]?.jsonPrimitive?.contentOrNull
        val here = mails[folder to uid]?.takeIf { (uidv == null || uidv == "${folders[folder]?.uidv}") && (messageId == null || it.messageId == messageId) }
        if (here != null) return spot(folder, uid)
        if (messageId == null) return null
        return mails.values.singleOrNull { it.messageId == messageId }?.let { spot(it.folder, it.uid, moved = it.folder != folder) }
    }

    private fun actions(body: JsonObject, account: String?): MockResponse {
        val id = body["id"]!!.jsonPrimitive.content
        val kind = body["kind"]!!.jsonPrimitive.content
        val list = body["mails"]?.jsonArray?.map { it.jsonObject }.orEmpty()
        val print = (body - "mails" - "at").toString() + list.map { it["messageId"] ?: it["snoozeId"] ?: it["returnedId"] }
        val known = ledger[id]
        if (known != null) return if (known.print != print) json(ServerJson.parseToJsonElement("""{"error":"x","code":"action-conflict"}"""), 409) else answerOf(id, kind, known.entries, false)
        refusedLogin(account)?.let { return it }
        refuse?.let { (status, code) -> return json(buildJsonObject { put("error", "x"); put("code", code) }, status) }
        if (kind == "undo") {
            val of = body["of"]!!.jsonPrimitive.content
            val done = ledger[of]
            if (done == null) {
                cancelled += of
                ledger[id] = Done(print, emptyList())
                return answerOf(id, kind, emptyList(), true)
            }
            executed.merge(id, 1, Int::plus)
            val entries = done.entries.map(::takeBack)
            done.undone = true
            ledger[id] = Done(print, entries)
            return answerOf(id, kind, entries, false)
        }
        require(list.size in 1..100 && list.map { it - "messageId" }.distinct().size == list.size) { "Dieselbe Mail zweimal, oder zu viele: $list" }
        val entries = if (id in cancelled) list.map { Entry2(null, Spot("", 0), null, "cancelled") } else list.map { run(kind, body, it) }
        executed.merge(id, 1, Int::plus)
        ledger[id] = Done(print, entries)
        return answerOf(id, kind, entries, id in cancelled)
    }

    private fun run(kind: String, body: JsonObject, mail: JsonObject): Entry2 {
        if (kind == "returned-done") {
            val record = returned.entries.firstOrNull { it.value.first == mail["returnedId"]!!.jsonPrimitive.content } ?: return Entry2(null, Spot("", 0), null, "gone")
            val (key, value) = record.key to record.value
            returned -= key
            return Entry2(null, Spot("", 0), null, "done", undo = { returned[key] = "r${++counter}" to value.second })
        }
        mail["snoozeId"]?.jsonPrimitive?.contentOrNull?.let { wanted ->
            val record = snoozed.firstOrNull { it.id == wanted } ?: return Entry2(null, Spot("", 0), null, "gone")
            if (kind == "resnooze") {
                val before = record.wakeAt
                record.wakeAt = body["wakeAt"]!!.jsonPrimitive.content.toLong()
                return Entry2(null, Spot("", 0), spot(record.folder, record.uid), "done", undo = { record.wakeAt = before })
            }
            snoozed -= record
            val row = mails.getValue(record.folder to record.uid)
            val at = spot(record.from, moveTo(record.folder, record.uid, record.from))
            return Entry2(row, spot(record.folder, record.uid), at, "done", undo = { snoozed += record })
        }
        val at = find(mail) ?: return Entry2(null, Spot("", 0), null, "gone")
        val row = mails.getValue(at.folder to at.uid)
        // Inzwischen auf einem anderen Gerät gelöscht: Das gilt.
        if (kind != "delete" && at.moved && at.folder == "Trash") return Entry2(null, at, at, "gone")
        fun to(target: String, after: (Int) -> Unit = {}, id: String? = null, undo: (() -> Unit)? = null): Entry2 {
            if (target !in folders) return Entry2(row, at, at, "failed", "folder-gone")
            if (target in readOnly) return Entry2(row, at, at, "failed", "refused")
            if (at.folder == target) return Entry2(null, at, at, "already")
            val was = returned.remove(row.messageId)
            val uid = moveTo(at.folder, at.uid, target)
            after(uid)
            return Entry2(row, at, spot(target, uid), "done", snoozeId = id, undo = { undo?.invoke(); if (was != null) returned[row.messageId!!] = "r${++counter}" to was.second })
        }
        return when (kind) {
            "flags" -> {
                val add = body["add"]?.jsonArray.orEmpty().map { it.jsonPrimitive.content }
                val remove = body["remove"]?.jsonArray.orEmpty().map { it.jsonPrimitive.content }
                val new = row.copy(
                    seen = if ("\\Seen" in add) true else if ("\\Seen" in remove) false else row.seen,
                    flagged = if ("\\Flagged" in add) true else if ("\\Flagged" in remove) false else row.flagged,
                )
                if (new == row) return Entry2(null, at, at, "already")
                put(new)
                changed(new.folder)
                Entry2(row, at, at, "done")
            }
            "move" -> to(body["target"]!!.jsonPrimitive.content)
            "refile" -> {
                val revert = body["revert"]?.jsonPrimitive?.content == "true"
                val box = body["box"]!!.jsonPrimitive.content
                to(if (revert) "INBOX" else if (box == "junk") "Spam" else archiveFilter?.takeIf { it.first in row.subject }?.second ?: "Archive")
            }
            "delete" -> when {
                at.folder == "Trash" && at.moved -> Entry2(null, at, at, "already")
                at.folder != "Trash" && deleteBehavior == "trash" -> to("Trash", after = { uid -> put(mails.getValue("Trash" to uid).copy(seen = true)) })
                at.moved -> Entry2(null, at, at, "failed", "moved")
                // Nur genau die Mail unter der genannten Adresse.
                mail["uid"]!!.jsonPrimitive.content != "${at.uid}" -> Entry2(null, at, null, "gone")
                else -> Entry2(null, at, null, "done").also { purge(at.folder, at.uid) }
            }
            "snooze" -> {
                if ("Snoozed" !in folders) folder("Snoozed")
                val id = "s${++counter}"
                to("Snoozed", { uid -> snoozed += Snoozed(id, body["wakeAt"]!!.jsonPrimitive.content.toLong(), "Snoozed", uid, at.folder, row.subject) }, id) { snoozed.removeAll { it.id == id } }
            }
            else -> error(kind)
        }
    }

    private fun takeBack(entry: Entry2): Entry2 {
        if (entry.status != "done") return Entry2(null, entry.from, null, "gone")
        val before = entry.before ?: return Entry2(null, entry.from, entry.now, "done").also { entry.undo?.invoke() }
        val now = entry.now?.let { at -> rowAt(at)?.takeIf { it.messageId == before.messageId }?.let { at } }
            ?: mails.values.filter { it.messageId != null && it.messageId == before.messageId }.singleOrNull()?.let { spot(it.folder, it.uid) } ?: return Entry2(null, entry.from, null, "gone")
        val after = entry.now
        // Inzwischen hat jemand sie woanders hingelegt: Das gilt.
        if (after != null && now.folder != after.folder) return Entry2(null, now, now, "failed", "moved")
        entry.undo?.invoke()
        val uid = if (now.folder == before.folder) now.uid else moveTo(now.folder, now.uid, before.folder)
        if (mails.getValue(before.folder to uid).seen != before.seen || entry.from == after) put(mails.getValue(before.folder to uid).copy(seen = before.seen, flagged = before.flagged)).also { changed(before.folder) }
        return Entry2(before, now, spot(before.folder, uid), "done")
    }

    private fun answerOf(id: String, kind: String, entries: List<Entry2>, cancelled: Boolean) = json(buildJsonObject {
        put("id", id); put("kind", kind)
        if (cancelled) put("cancelled", true)
        put("mails", JsonArray(entries.map { entry ->
            buildJsonObject {
                put("status", entry.status)
                entry.reason?.let { put("reason", it) }
                entry.snoozeId?.let { put("snoozeId", it) }
                val now = entry.now
                if (now == null) put("now", null as String?) else put("now", buildJsonObject { put("folder", now.folder); put("uid", now.uid); put("uidv", "${now.uidv}") })
            }
        }))
    })

    private fun returnedOf(folder: String) = json(buildJsonObject {
        put("messages", JsonArray(mails.values.filter { it.folder == folder && it.messageId in returned }.map { row ->
            val (id, since) = returned.getValue(row.messageId!!)
            buildJsonObject { put("uid", row.uid); put("returned", buildJsonObject { put("ids", JsonArray(listOf(JsonPrimitive(id)))); put("since", since); put("top", true) }) }
        }))
    })

    // Serveraufgaben: fertig beim zweiten Nachsehen

    private class Job(val id: String, val account: String, val total: Int, val kind: String, val undo: List<Pair<Spot, String>>, val failed: Int = 0, var polls: Int = 0)

    private val jobs = ArrayList<Job>()
    val jobCount get() = jobs.size

    private fun jobs(request: RecordedRequest, path: String, account: String?): MockResponse {
        fun view(job: Job) = buildJsonObject {
            put("id", job.id); put("accountId", job.account); put("type", "mail"); put("total", job.total)
            put("status", if (job.polls > 1) "done" else "running"); put("done", if (job.polls > 1) job.total - job.failed else 0); put("failed", if (job.polls > 1) job.failed else 0)
        }
        if (path == "/api/jobs" && request.method == "GET") return json(buildJsonObject { put("jobs", JsonArray(jobs.map(::view))) })
        if (path.endsWith("/undo")) {
            val job = jobs.first { it.id == path.split('/')[3] }
            if (job.polls < 2) return json(ServerJson.parseToJsonElement("{}"), 409)
            job.undo.forEach { (at, home) -> if (rowAt(at) != null) moveTo(at.folder, at.uid, home) }
            return json(view(Job("j${++counter}", job.account, job.undo.size, "undo", emptyList()).also { jobs += it }), 202)
        }
        if (path != "/api/jobs") return json(view(jobs.first { it.id == path.split('/')[3] }.also { if (!path.endsWith("/cancel")) it.polls++ }))
        val body = ServerJson.parseToJsonElement(request.body!!.utf8()).jsonObject
        val groups = body.getValue("groups").jsonArray.map { it.jsonObject }
        if (groups.any { group -> group["uidv"]?.jsonPrimitive?.contentOrNull.let { it != null && it != "${folders[group["folder"]!!.jsonPrimitive.content]?.uidv}" } }) return json(ServerJson.parseToJsonElement("""{"error":"renumbered"}"""), 409)
        val spots = groups.flatMap { group -> group.getValue("uids").jsonArray.map { spot(group["folder"]!!.jsonPrimitive.content, it.jsonPrimitive.int) } }
        val op = body["op"]!!.jsonPrimitive.content
        val back = ArrayList<Pair<Spot, String>>()
        var failed = 0
        for (at in spots) {
            // Unter der Nummer liegt nichts mehr: Dann gibt es auch nichts zu tun.
            val row = mails[at.folder to at.uid] ?: continue
            if (jobFails(row)) {
                failed++
                continue
            }
            // Nennt jemand den Papierkorb, löscht der Server dort endgültig.
            if (op == "delete" && (at.folder == "Trash" || deleteBehavior != "trash")) {
                purge(at.folder, at.uid)
                continue
            }
            if (op == "delete" && !row.seen) put(row.copy(seen = true))
            if (op == "flags") put(row.copy(seen = "Seen" in body["add"].toString())).also { changed(at.folder) }
            else (if (op == "delete") "Trash" else body["target"]!!.jsonPrimitive.content).let { to -> back += spot(to, moveTo(at.folder, at.uid, to)) to at.folder }
        }
        return json(view(Job("j${++counter}", account!!, spots.size, op, back, failed).also { jobs += it }), 202)
    }

    override fun dispatch(request: RecordedRequest): MockResponse {
        if (request.url.encodedPath == "/api/actions") hangs[request.url.queryParameter("account")]?.let(Thread::sleep)
        return inTurn(request)
    }

    private fun inTurn(request: RecordedRequest): MockResponse = synchronized(this) {
        val path = request.url.encodedPath
        requests += path + "?" + request.url.encodedQuery.orEmpty()
        if (unreachable(path)) return HANG_UP
        stumbles(request)?.let { return it }
        val answer = extra(request) ?: answer(path, request)
        return fault(requests.size) ?: answer
    }

    private fun answer(path: String, request: RecordedRequest): MockResponse {
        if (path == "/api/accounts") return json(JsonArray(accounts.map { buildJsonObject { put("id", it); put("label", it); put("email", "$it@post.example"); put("archiveFolder", "Archive"); put("junkFolder", "Spam") } }))
        if (path == "/api/subject-rules") return json(ServerJson.parseToJsonElement(subjectRules))
        if (path == "/api/snoozed") return json(JsonArray(snoozed.map {
            buildJsonObject { put("id", it.id); put("wakeAt", it.wakeAt); put("accountId", accounts.first()); put("folder", it.folder); put("uid", it.uid); put("from", it.from); put("subject", it.subject); put("fromName", "Nora"); put("fromAddr", "nora@post.example") }
        }))
        if (path.startsWith("/api/jobs")) return jobs(request, path, request.url.queryParameter("account"))
        if (path == "/api/settings") return json(ServerJson.parseToJsonElement(settings))
        if (request.url.queryParameter("account") !in accounts) return json(ServerJson.parseToJsonElement("""{"error":"x","code":"account-gone"}"""), 404)
        val limit = (request.url.queryParameter("limit") ?: "500").toInt()
        return when (path) {
            "/api/changes" -> changes(request.url.queryParameter("since"), limit)
            "/api/changes/rows" -> rows(ServerJson.parseToJsonElement(request.body!!.utf8()).jsonObject)
            "/api/actions" -> actions(ServerJson.parseToJsonElement(request.body!!.utf8()).jsonObject, request.url.queryParameter("account"))
            else -> if (request.method == "GET" && request.url.pathSegments.size == 3 && request.url.pathSegments[1] == "messages") returnedOf(request.url.pathSegments[2]) else content(request)
        }
    }

    /** `POST /api/messages/:folder/bodies` und die Dateien darunter. */
    /** So lange dauert jede Datei. */
    var fileMs = 0L

    private fun content(request: RecordedRequest): MockResponse {
        val parts = request.url.pathSegments
        if (parts.last() != "bodies") {
            if (request.url.queryParameter("app") != "1") return json(ServerJson.parseToJsonElement("{}"), 400)
            val wantedUidv = request.url.queryParameter("uidv")
            if (modern && wantedUidv != null && wantedUidv != "${folders[parts[2]]?.uidv}") return json(ServerJson.parseToJsonElement("""{"error":"x","code":"renumbered"}"""), 409)
            if (request.url.queryParameter("account") in accountsDown) return json(ServerJson.parseToJsonElement("""{"error":"x"}"""), 500)
            if (fileMs > 0) Thread.sleep(fileMs)
            refusedLogin(request.url.queryParameter("account"))?.let { return it }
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
        refusedLogin(request.url.queryParameter("account"))?.let { return it }
        if (wanted.all { (parts[2] to it) in slow }) return json(ServerJson.parseToJsonElement("""{"error":"x","code":"try-again"}"""), 503)
        val (known, gone) = wanted.partition { (parts[2] to it) in mails }
        val refused = rejectsAfter?.let(known::drop).orEmpty()
        val (failed, here) = known.partition { it in refused || down || (parts[2] to it) in unreadable || (parts[2] to it) in slow }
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
            if (modern) put("reasons", JsonObject(failed.associate { "$it" to JsonPrimitive(if (it in refused) "login-rejected" else if (down || (parts[2] to it) in slow) "later" else "unreadable") }))
            if (refused.isNotEmpty()) put("retryAfter", 120)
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
                put("path", path); put("name", path); put("parent", path.substringBeforeLast('/', "").ifEmpty { null }); put("order", folder.order); put("rows", folder.rows); put("uidv", "${folder.uidv}")
                put("specialUse", folder.specialUse); put("system", path == "Snoozed"); put("total", mails.values.count { it.folder == path }); put("unseen", mails.values.count { it.folder == path && !it.seen })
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
