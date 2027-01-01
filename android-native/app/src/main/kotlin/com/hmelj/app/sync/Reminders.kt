package com.hmelj.app.sync

import com.hmelj.app.data.db.FolderRole
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.db.SnoozedEntity
import com.hmelj.app.data.net.ListPage
import com.hmelj.app.data.net.ServerClient
import com.hmelj.app.data.net.ServerResult
import com.hmelj.app.data.net.WireSnoozed
import com.hmelj.app.data.net.encodePath
import kotlinx.serialization.builtins.ListSerializer

/**
 * Zurückgestelltes und „Wieder da“. Beides steht nicht im Änderungsprotokoll, sondern gehört
 * dem Nutzer. Was wieder da ist, nennt der Server nur über der ersten Seite eines Ordners:
 * Gefragt wird im Posteingang und überall, wohin etwas zurückkehrt oder zurückgekehrt ist.
 */
class Reminders(private val db: HmeljDatabase, private val client: () -> ServerClient?, private val gate: AccountGate) {

    /** Nach einem Abgleich: Erst dann gibt es die Mails, um die es geht. */
    suspend fun load(accountId: String) = gate.hold(accountId) { loadHeld(accountId) }

    /** Wie [load], wenn der Aufrufer das Konto schon für sich hat. */
    suspend fun loadHeld(accountId: String) {
        val client = client() ?: return
        val all = (client.get("api/snoozed", ListSerializer(WireSnoozed.serializer())) as? ServerResult.Success)?.value ?: return
        val old = db.snoozed().ofAccount(accountId)
        val new = all.filter { it.accountId == accountId }.map {
            SnoozedEntity(it.id, accountId, it.wakeAt, it.folder, it.uid?.content, it.from, it.subject.orEmpty(), it.fromName.orEmpty(), it.fromAddr.orEmpty(), it.lastError)
        }
        val folders = db.folders().ofAccount(accountId)
        val returned = db.mails().returnedIn(accountId)
        val places = if (returned.isEmpty()) emptyList() else returned.map { it.id }.chunked(500).flatMap { db.mails().addressesOfAll(it) }
        val paths = buildSet {
            folders.firstOrNull { it.role == FolderRole.INBOX }?.let { add(it.path) }
            (old + new).forEach { add(it.homePath) }
            for (place in places) folders.firstOrNull { it.id == place.folderId }?.let { add(it.path) }
        }.filter { path -> folders.any { it.path == path && !it.system } }

        val found = HashMap<Long, Pair<Long, String>>()
        val asked = ArrayList<String>()
        for (path in paths) {
            val result = client.get("api/messages/${encodePath(path)}?account=${encodePath(accountId)}&page=1&pageSize=1", ListPage.serializer())
            if (result !is ServerResult.Success) continue
            asked += path
            for (row in result.value.messages) {
                val at = row.returned?.takeIf { it.ids.isNotEmpty() } ?: continue
                val id = row.uid?.content?.let { db.mails().idAt(accountId, row.folder ?: path, it) } ?: continue
                found[id] = at.since to at.ids.joinToString(",")
            }
        }
        val gone = old.map { it.id } - new.mapTo(HashSet()) { it.id }
        if (gone.isNotEmpty()) db.snoozed().delete(gone)
        if (new.toSet() != old.toSet()) db.snoozed().upsert(new)
        for ((id, entry) in found) {
            val mail = returned.firstOrNull { it.id == id } ?: db.mails().byId(id) ?: continue
            if (mail.returnedAt != entry.first || mail.returnedIds != entry.second) db.mails().setReturned(id, entry.first, entry.second)
        }
        // Nicht mehr genannt heißt abgehakt, am Desktop oder nach Ablauf. Nur wo auch gefragt wurde.
        for (mail in returned) {
            if (mail.id in found) continue
            val at = places.filter { it.mailId == mail.id }.mapNotNull { place -> folders.firstOrNull { it.id == place.folderId }?.path }
            if (at.isEmpty() || at.any { it in asked }) db.mails().setReturned(mail.id, null, null)
        }
    }
}
