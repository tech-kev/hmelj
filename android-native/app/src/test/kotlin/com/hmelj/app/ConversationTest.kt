package com.hmelj.app

import com.hmelj.app.data.mail.Conversation
import com.hmelj.app.data.mail.MailRow
import com.hmelj.app.data.mail.People
import com.hmelj.app.data.net.WirePerson
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ConversationTest {
    private val people = People(own = setOf("ich@example.org"), ownDomains = setOf("eigene.example"))

    private fun row(id: Long, seen: Boolean = true, name: String = "Nora Winter", address: String = "nora@example.org", to: String = "[]") =
        MailRow(id, "A", name, address, "Betreff", "", id, seen, false, false, 0, to, 1)

    @Test
    fun `Offen sind die neueste, die ungelesenen und die, von der man kommt`() {
        val rows = List(8) { row(it + 1L, seen = it != 3) }
        assertEquals(setOf(2L, 4L, 8L), Conversation.openAtStart(rows, opened = 2, all = false))
        assertEquals((1L..8L).toSet(), Conversation.openAtStart(rows, opened = 2, all = true))
    }

    @Test
    fun `Hundert ungelesene Mails gehen nicht alle zugleich auf`() {
        val rows = List(100) { row(it + 1L, seen = false) }
        assertTrue(Conversation.openAtStart(rows, opened = 1, all = false).size <= 11)
        assertTrue(Conversation.openAtStart(rows, opened = 1, all = true).size <= 21)
    }

    @Test
    fun `Ab sechs Mails verschwindet die Mitte, Offenes bleibt`() {
        assertEquals(emptySet<Long>(), Conversation.hidden(List(5) { row(it + 1L) }) { false })
        assertEquals(setOf(2L, 3L, 4L), Conversation.hidden(List(6) { row(it + 1L) }) { false })
        assertEquals(setOf(2L, 4L), Conversation.hidden(List(6) { row(it + 1L) }) { it == 3L })
        // Eine einzelne Zeile zu verstecken, spart nichts.
        assertEquals(emptySet<Long>(), Conversation.hidden(List(6) { row(it + 1L) }) { it == 3L || it == 2L })
    }

    @Test
    fun `Die Zeile unter dem Betreff nennt alle Beteiligten`() {
        val me = """[{"name":"Ich","address":"ICH@example.org"},{"name":"König, Lasse","address":"lasse@example.org"}]"""
        assertEquals("2 Mails mit Nora, Lasse und dir", Conversation.summary(listOf(row(1, to = me), row(2, name = "Ich", address = "ich@example.org")), people))
        assertEquals("1 Mails mit dir", Conversation.summary(listOf(row(1, name = "Ich", address = "ich@example.org")), people))
        val many = List(6) { row(it + 1L, name = "P$it Q", address = "p$it@example.org") }
        assertEquals("6 Mails mit P0, P1, P2, 3 weiteren und dir", Conversation.summary(many, people))
        assertEquals("1 Mails mit bestellung und dir", Conversation.summary(listOf(row(1, name = "", address = "bestellung@example.org")), people))
    }

    @Test
    fun `Empfänger mit mir zuerst`() {
        val to = listOf(WirePerson("Lasse König", "lasse@example.org"), WirePerson(null, "ich@example.org"))
        assertEquals("an mich, Lasse König", Conversation.recipients(to, people))
        assertEquals("ohne Empfänger", Conversation.recipients(emptyList(), people))
        assertEquals("an A, B, C und 2 weitere", Conversation.recipients(listOf("A", "B", "C", "D", "E").map { WirePerson(it, "$it@example.org") }, people))
    }

    @Test
    fun `Allen antworten nur bei mehreren anderen`() {
        val nora = WirePerson("Nora", "nora@example.org")
        val me = WirePerson("Ich", "ich@example.org")
        assertFalse(Conversation.repliesToAll(nora, listOf(me), emptyList(), people))
        assertFalse(Conversation.repliesToAll(nora, listOf(me, WirePerson(null, "irgendwas@eigene.example")), listOf(nora), people))
        assertTrue(Conversation.repliesToAll(nora, listOf(me), listOf(WirePerson("Lasse", "lasse@example.org")), people))
        assertTrue(Conversation.repliesToAll(me, listOf(nora, WirePerson("Lasse", "lasse@example.org")), emptyList(), people))
    }
}
