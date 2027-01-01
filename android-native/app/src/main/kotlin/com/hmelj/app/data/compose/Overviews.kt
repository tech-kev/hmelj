package com.hmelj.app.data.compose

import com.hmelj.app.data.db.DraftEntity
import com.hmelj.app.data.db.DraftState
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.db.RecallEntity
import com.hmelj.app.data.db.RecallStage
import com.hmelj.app.data.net.ServerJson
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.mapLatest
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.serialization.KSerializer
import kotlinx.serialization.builtins.ListSerializer

/* Was die Übersichten zeigen: der letzte Stand vom Server und darüber, was auf dem Handy schon weiter ist. */

private fun <T> HmeljDatabase.documentOf(key: String, type: KSerializer<T>): Flow<T?> =
    accounts().observeDocument(key).distinctUntilChanged().map { json -> json?.let { runCatching { ServerJson.decodeFromString(type, it) }.getOrNull() } }

/** Eine geplante Mail. Genau eins von beidem: auf diesem Handy geschrieben ([draft]) oder woanders ([server]). */
data class ScheduledItem(val key: String, val subject: String, val to: String, val sendAt: Long, val draft: DraftEntity? = null, val server: WireScheduled? = null, val recalling: Boolean = false, val recall: RecallEntity? = null) {
    val failed: Boolean get() = draft?.state in FAILED || server?.state in FAILED_THERE

    private companion object {
        val FAILED = setOf(DraftState.FAILED, DraftState.UNCLEAR, DraftState.PARTLY)
        val FAILED_THERE = setOf("failed", "unresolved")
    }
}

fun scheduledItems(db: HmeljDatabase): Flow<List<ScheduledItem>> =
    combine(db.drafts().observeSending(), db.documentOf(Drafts.SCHEDULED, ListSerializer(WireScheduled.serializer())), db.drafts().observeRecalls()) { drafts, there, recalls ->
        val here = drafts.filter { it.sendAt != null }.map { ScheduledItem("h${it.id}", it.subject, it.recipientsTo, it.sendAt ?: 0, draft = it, recalling = it.state == DraftState.RECALLING) }
        // Was gerade zurückgenommen wird, bleibt stehen, bis es feststeht. Was nur die Frist zum Zurücknehmen abwartet, ist nicht geplant.
        val known = drafts.mapNotNullTo(HashSet()) { it.sendId } + recalls.filter { it.stage != RecallStage.ASKED }.map { it.serverId }
        val recalling = recalls.associateBy { it.serverId }
        val others = there.orEmpty().filter { !it.undo && it.id !in known }.map { ScheduledItem("s${it.id}", it.subject, it.to, it.sendAt, server = it, recalling = it.id in recalling, recall = recalling[it.id]) }
        (here + others).sortedWith(compareBy({ !it.failed }, { it.sendAt }))
    }

fun followUps(db: HmeljDatabase): Flow<WireFollowUps> = db.documentOf(Drafts.FOLLOW_UPS, WireFollowUps.serializer()).map { it ?: WireFollowUps() }

/** Eine Antwort, die jemand angefangen und nicht verschickt hat: auf dem Handy ([draftId]) oder am Server ([mailId] des Entwurfs). */
data class StartedReply(val draftId: Long? = null, val mailId: Long? = null)

/** Angefangene Antworten nach jeder Mail ihrer Unterhaltung, denn die Liste zeigt davon nur eine. */
@OptIn(ExperimentalCoroutinesApi::class)
fun startedReplies(db: HmeljDatabase): Flow<Map<Long, StartedReply>> =
    combine(db.drafts().observeWritten(), db.drafts().observePlaces(), db.documentOf(Drafts.DRAFT_STATE, WireDraftState.serializer())) { written, places, there -> Triple(written, places, there) }
        .mapLatest { (written, places, there) ->
            val found = HashMap<Long, StartedReply>()
            val here = places.mapTo(HashSet()) { Triple(it.serverAccountId, it.serverFolder, it.serverUid) }
            for (link in there?.links.orEmpty()) {
                val original = link.original ?: continue
                val uid = link.draftUid?.content ?: continue
                // Liegt diese Fassung auf dem Handy, zählt der Stand von hier. Dort ist sie vielleicht schon verschickt.
                if (Triple(link.draftAccountId, link.draftFolder, uid) in here) continue
                val answered = original.uid?.let { db.mails().idAt(original.accountId, original.folder, it.content) } ?: continue
                found[answered] = StartedReply(mailId = db.mails().idAt(link.draftAccountId, link.draftFolder, uid) ?: continue)
            }
            for (draft in written) draft.sourceMailId?.let { found[it] = StartedReply(draftId = draft.id) }
            val mates = found.keys.chunked(500).flatMap { db.mails().conversationsOf(it) }
            mates.associate { it.mailId to found.getValue(it.source) } + found
        }.distinctUntilChanged()
