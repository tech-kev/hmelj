package com.hmelj.app

import com.hmelj.app.data.actions.ActionPayload
import com.hmelj.app.data.actions.Doing
import com.hmelj.app.data.actions.outboxEntries
import com.hmelj.app.data.db.OutboxState
import com.hmelj.app.push.NoticeButton
import com.hmelj.app.push.NoticePress
import com.hmelj.app.push.press
import com.hmelj.app.sync.Drained
import com.hmelj.app.sync.SyncOutcome
import com.hmelj.app.ui.views.nowOf
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

/** Endgültig gelöscht wird nur, was der Nutzer in genau diesem Zustand bestätigt hat. */
@RunWith(RobolectricTestRunner::class)
class DeletingTest : OutboxFixture() {
    private fun purged() = server.purged.map { it.subject }
    private fun inFolder(path: String) = server.mails.values.filter { it.folder == path }.map { it.subject }.toSet()
    private suspend fun inbox() = db.mails().addressesIn(folder("INBOX")).map { it.mailId }
    private suspend fun deleteForGood(vararg ids: Long) = actions.perform(Doing.DELETE_FOR_GOOD, ids.toList(), confirmed = actions.permanent(ids.toList()))

    private fun many() {
        for (i in 100..700) server.put(FakeServer.Row("INBOX", i, "v$i", "Viele $i", seen = i % 3 == 0))
    }

    @Test
    fun `Noch einmal nach einer teilweise gescheiterten Serveraufgabe nimmt nur, was liegen blieb`() = runBlocking {
        many()
        start()
        actions.perform(Doing.DELETE, inbox())
        server.jobFails = { it.uid in 200..208 && it.folder == "INBOX" }
        settle()
        val failed = outboxEntries(db).first().single { it.failed }
        assertEquals(9 to 600, failed.count to failed.succeeded)
        assertEquals("9 von 609 Mails sind wieder wie vorher, die übrigen sind erledigt.", nowOf(failed))
        assertEquals(9, inFolder("INBOX").size)
        server.jobFails = { false }
        actions.again(failed.batch)
        assertEquals(9 to 0, outboxEntries(db).first().single().let { it.count to it.succeeded })
        settle()
        sync.syncAccount("K")
        assertEquals(emptyList<String>(), purged())
        assertEquals(609, inFolder("Trash").size)
        assertSame()
    }

    @Test
    fun `Löschen in der Benachrichtigung rührt nichts an, was schon im Papierkorb liegt`() = runBlocking {
        start()
        fun press(uid: Int, id: Long) = NoticePress(NoticeButton.DELETE, "t$uid", id, "K", "INBOX", "$uid", "m$uid", "Betreff $uid", false)
        // Offline in der Liste weggewischt, danach derselbe Knopf in der Benachrichtigung.
        actions.perform(Doing.DELETE, listOf(mail("m1")))
        actions.press(db, press(1, mail("m1")))
        // Am Desktop gelöscht, und das Handy weiß es schon.
        server.moveTo("INBOX", 2, "Trash")
        sync.syncAccount("K")
        actions.press(db, press(2, mail("m2")))
        // Am Desktop gelöscht, und das Handy weiß es noch nicht.
        server.moveTo("INBOX", 3, "Trash")
        actions.press(db, press(3, mail("m3")))
        settle()
        sync.syncAccount("K")
        assertEquals(emptyList<String>(), purged())
        assertEquals(setOf("Betreff 1", "Betreff 2", "Betreff 3"), inFolder("Trash"))
        assertSame()
    }

    @Test
    fun `Zweimal löschen, weil das Zurücklegen dazwischen scheitert`() = runBlocking {
        start()
        val id = mail("m1")
        actions.perform(Doing.DELETE, listOf(id))
        actions.perform(Doing.MOVE, listOf(id), target = folder("Reisen"))
        actions.perform(Doing.DELETE, listOf(id))
        server.readOnly += "Reisen"
        settle()
        sync.syncAccount("K")
        assertEquals(emptyList<String>(), purged())
        assertEquals(setOf("Betreff 1"), inFolder("Trash"))
    }

    @Test
    fun `Eine Serveraufgabe lässt liegen, was am Desktop schon in den Papierkorb kam`() = runBlocking {
        many()
        start()
        actions.perform(Doing.DELETE, inbox())
        for (i in 100..139) server.moveTo("INBOX", i, "Trash")
        sync.syncAccount("K")
        settle()
        assertEquals(emptyList<String>(), purged())
        assertEquals(609, inFolder("Trash").size)
        sync.syncAccount("K")
        assertSame()
    }

    @Test
    fun `Eine bestätigte Rückfrage gilt nur für die Mails, die dabei so dalagen`() = runBlocking {
        start()
        for (i in 1..3) server.moveTo("INBOX", i, "Trash")
        sync.syncAccount("K")
        val asked = listOf(mail("m1"), mail("m2"), mail("m3"), mail("m4"), mail("m5"))
        val confirmed = actions.permanent(asked)
        assertEquals(setOf(mail("m1"), mail("m2"), mail("m3")), confirmed.keys)
        // Solange die Frage offen steht, holt jemand eine zurück und löscht eine andere.
        server.moveTo("Trash", server.mails.values.single { it.messageId == "m3" }.uid, "INBOX")
        server.moveTo("INBOX", 4, "Trash")
        sync.syncAccount("K")
        assertEquals(setOf(mail("m1"), mail("m2")), actions.perform(Doing.DELETE_FOR_GOOD, confirmed.keys, confirmed = confirmed).receipt!!.mailIds.toSet())
        assertEquals(listOf(mail("m5")), actions.perform(Doing.DELETE, asked - confirmed.keys).receipt!!.mailIds)
        settle()
        sync.syncAccount("K")
        assertEquals(setOf("Betreff 1", "Betreff 2"), purged().toSet())
        assertEquals(setOf("Betreff 4", "Betreff 5"), inFolder("Trash"))
        assertSame()
        assertNull("Ohne Bestätigung geschieht nichts", actions.perform(Doing.DELETE_FOR_GOOD, listOf(mail("m4"))).receipt)
    }

    @Test
    fun `Bestätigt im Papierkorb, aber sie kam dort nie an`() = runBlocking {
        start()
        val id = mail("m1")
        actions.perform(Doing.DELETE, listOf(id))
        deleteForGood(id)
        server.readOnly += "Trash"
        // Auch wenn Löschen am Server inzwischen sofort endgültig wäre.
        server.deleteBehavior = "expunge"
        settle()
        assertEquals(emptyList<String>(), purged())
        assertEquals(2, db.outbox().observeOpen().first().count { it.state == OutboxState.FAILED })
        assertTrue(shown().any { it.startsWith("INBOX m1") })
        val entry = outboxEntries(db).first().last()
        assertEquals("„Betreff 1“ ist noch da.", nowOf(entry))
        server.readOnly.clear()
        // Auch von Hand noch einmal: Dort, wo sie jetzt liegt, hat es niemand bestätigt.
        actions.again(entry.batch)
        settle()
        assertEquals(emptyList<String>(), purged())
    }

    @Test
    fun `Gilt am Server eine andere Einstellung, kommt alles trotzdem in den Papierkorb`() = runBlocking {
        many()
        start()
        server.deleteBehavior = "expunge"
        actions.perform(Doing.DELETE, listOf(mail("r1")))
        actions.perform(Doing.DELETE, inbox())
        settle()
        assertEquals(emptyList<String>(), purged())
        assertEquals(610, inFolder("Trash").size)
        sync.syncAccount("K")
        assertSame()
    }

    @Test
    fun `Ohne Papierkorb oder mit der Einstellung endgültig wird immer gefragt`() = runBlocking {
        start()
        assertTrue(actions.permanent(listOf(mail("m1"))).isEmpty())
        server.settings = """{"deleteBehavior":"expunge"}"""
        sync.syncAll()
        assertEquals(mapOf(mail("m1") to setOf(folder("INBOX"))), actions.permanent(listOf(mail("m1"))))
        server.settings = "{}"
        server.drop("Trash")
        sync.syncAll()
        assertEquals(mapOf(mail("m1") to setOf(folder("INBOX"))), actions.permanent(listOf(mail("m1"))))
        val done = actions.perform(Doing.DELETE, listOf(mail("m1")))
        assertNull(done.receipt)
        assertTrue(done.withoutFolder)
    }

    /** Neue Nummern, von denen viele vorher einer anderen Mail gehörten. Nach der ersten Seite bricht der Abgleich ab. */
    private suspend fun halfRenumbered(path: String) {
        server.renumber(path) { it + 1 }
        pageSize = 4
        restart()
        val from = server.requests.size
        server.fault = { n -> if (n > from + 1) FakeServer.HANG_UP else null }
        assertEquals(SyncOutcome.OFFLINE, sync.syncAccount("K"))
        val (sure, unsure) = db.mails().addressesIn(folder(path)).partition { it.confirmed }
        assertTrue("$path: ${sure.size} und ${unsure.size}", sure.isNotEmpty() && unsure.size > 2)
    }

    @Test
    fun `Halb neu nummeriert trifft es nie eine falsche Mail`() = runBlocking {
        // Ohne Message-ID erkennt der Server nicht, dass unter der Nummer eine andere liegt.
        for (i in 1..12) server.put(FakeServer.Row("Trash", i, null, "Alt $i", size = 1000 + i))
        start()
        halfRenumbered("Trash")
        val id = db.mails().addressesIn(folder("Trash")).filter { !it.confirmed }.minBy { it.uid!!.toInt() }.mailId
        assertNotNull(deleteForGood(id).receipt)
        val sent = server.requests.count { it.startsWith("/api/actions") }
        assertEquals("Solange die Nummern fehlen, geht nichts hinaus", Drained.OFFLINE, sender.drain().state)
        assertEquals(sent, server.requests.count { it.startsWith("/api/actions") })
        server.fault = { null }
        settle()
        sync.syncAccount("K")
        // Nach neuen Nummern ist ohne Message-ID keine wiederzuerkennen. Dann bleibt sie, und der Nutzer löscht sie noch einmal.
        assertEquals(emptyList<String>(), purged())
        assertSame()
    }

    @Test
    fun `Halb neu nummeriert, und eine Serveraufgabe trifft genau die gemeinten`() = runBlocking {
        for (i in 1..12) server.put(FakeServer.Row("Trash", i, "a$i", "Alt $i"))
        start()
        jobFrom = 3
        halfRenumbered("Trash")
        val ids = db.mails().addressesIn(folder("Trash")).filter { !it.confirmed }.map { it.mailId }.take(4)
        val subjects = db.mails().byIds(ids).map { it.subject }.toSet()
        deleteForGood(*ids.toLongArray())
        assertEquals(Drained.OFFLINE, sender.drain().state)
        server.fault = { null }
        settle()
        sync.syncAccount("K")
        assertEquals(subjects, purged().toSet())
        assertEquals(1, server.jobCount)
        assertSame()
    }

    @Test
    fun `Halb neu nummeriert und noch einmal versucht`() = runBlocking {
        for (i in 1..12) server.put(FakeServer.Row("Trash", i, null, "Alt $i", size = 1000 + i))
        start()
        val id = db.mails().addressesIn(folder("Trash")).minBy { it.uid!!.toInt() }.mailId
        deleteForGood(id)
        server.refuse = 403 to "denied"
        sender.drain()
        server.refuse = null
        halfRenumbered("Trash")
        server.fault = { null }
        actions.again(db.outbox().observeOpen().first().single().batch)
        settle()
        sync.syncAccount("K")
        assertEquals(emptyList<String>(), purged())
        assertSame()
    }

    @Test
    fun `Gelöscht heißt gelesen, und Rückgängig macht beides rückgängig`() = runBlocking {
        start()
        val before = shown()
        val ids = listOf(mail("m1"), mail("m2"))
        val receipt = actions.perform(Doing.DELETE, ids).receipt!!
        assertEquals(ids, receipt.mailIds)
        assertEquals(listOf(2), outboxEntries(db).first().map { it.count })
        assertTrue("Trash m1 true false" in shown())
        settle()
        sync.syncAccount("K")
        assertSame()
        assertTrue("Trash m1 true false" in onServer())
        actions.undo(receipt)
        assertEquals(before, shown())
        settle()
        sync.syncAccount("K")
        assertEquals(before, onServer())
        assertSame()
        // Scheitert das Löschen, bleibt sie ungelesen.
        server.readOnly += "Trash"
        actions.perform(Doing.DELETE, ids)
        settle()
        assertEquals(before, shown())
        assertEquals(before, onServer())
        assertFalse(db.outbox().observeOpen().first().any { ActionPayload.of(it.payload).aside })
    }

    @Test
    fun `Was beim Löschen liegen bleibt, bleibt auch ungelesen`() = runBlocking {
        many()
        start()
        val before = onServer().filter { it.startsWith("INBOX v20") }.toSet()
        actions.perform(Doing.DELETE, inbox())
        server.jobFails = { it.uid in 200..209 && it.folder == "INBOX" }
        settle()
        sync.syncAccount("K")
        assertEquals(before, onServer().filter { it.startsWith("INBOX") }.toSet())
        assertEquals(before, shown().filter { it.startsWith("INBOX") }.toSet())
        // Was im Papierkorb ankam, ist gelesen.
        assertTrue(server.mails.values.filter { it.folder == "Trash" }.let { all -> all.size == 599 && all.all { it.seen } })
        assertFalse(db.outbox().observeOpen().first().any { ActionPayload.of(it.payload).aside })
    }
}
