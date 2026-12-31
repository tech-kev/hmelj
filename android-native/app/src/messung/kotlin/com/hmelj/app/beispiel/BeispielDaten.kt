package com.hmelj.app.beispiel

import com.hmelj.app.HmeljApplication
import com.hmelj.app.data.db.AccountEntity
import com.hmelj.app.data.db.AccountKind
import com.hmelj.app.data.db.AttachmentEntity
import com.hmelj.app.data.db.FolderEntity
import com.hmelj.app.data.db.FolderRole
import com.hmelj.app.data.db.FolderRows
import com.hmelj.app.data.mail.MailText
import com.hmelj.app.sync.ChangeApplier
import com.hmelj.app.sync.ChangeBatch
import com.hmelj.app.sync.RemoteMail
import java.time.LocalDate
import java.time.LocalTime
import java.time.ZoneId

/** Die erfundenen Konten und Mails aus dem Entwurf, dazu Mails, die schwer darzustellen sind. */
class BeispielDaten(private val app: HmeljApplication) {
    private val db = app.database
    private val today = LocalDate.now()

    suspend fun fillIfEmpty() {
        if (db.accounts().count() > 0) return
        val now = System.currentTimeMillis()
        db.accounts().upsert(ACCOUNTS)
        for (account in ACCOUNTS) for ((i, folder) in foldersOf(account.id).withIndex()) db.folders().insert(folder.copy(sortRank = i))

        val mails = SAMPLES.mapIndexed { i, sample -> sample.toRemote(i) } + difficult()
        val applier = ChangeApplier(db)
        for (account in ACCOUNTS) {
            val own = mails.filter { it.first == account.id }
            applier.apply(account.id, ChangeBatch(mails = own.map { it.second }, cursor = "beispiel"), now)
            for ((_, mail, html, returnedAt) in own) {
                val id = db.mails().byMessageId(account.id, mail.messageId!!.trim('<', '>')).single().id
                app.mails.storeBody(id, html, MailText.of(html), mail.attachmentNames.mapIndexed { i, name ->
                    AttachmentEntity(id, i, name, "application/pdf", 412_000L + i * 1_400_000, null, inline = false, storedPath = null, openedAt = null)
                }, now)
                if (returnedAt != null) db.mails().byId(id)?.let { db.mails().update(it.copy(returnedAt = returnedAt)) }
            }
        }
    }

    private data class Entry(val first: String, val second: RemoteMail, val html: String, val returnedAt: Long?)

    private class Sample(
        val account: String, val days: Int, val time: String, val from: String, val subject: String, val preview: String,
        val unread: Boolean = false, val flagged: Boolean = false, val draft: Boolean = false, val files: Int = 0, val returned: String? = null,
        val folder: String = "INBOX",
    )

    private fun Sample.toRemote(index: Int): Entry {
        val address = from.lowercase().replace(Regex("[^a-z]+"), ".").trim('.') + "@post.example"
        val names = List(files) { if (it == 0) "Jahresabrechnung_2026.pdf" else "Preisblatt_ab_Januar_2027.pdf" }
        val mail = RemoteMail(
            folderPath = folder, uid = "${1000 - index}", messageId = "<beispiel-$index@post.example>", threadId = null,
            subject = subject, fromName = from, fromAddress = address, recipients = "[]", date = at(days, time),
            seen = !unread, flagged = flagged, draft = draft, attachmentNames = names, preview = preview,
        )
        return Entry(account, mail, "<p>Hallo Jonas,</p><p>$preview</p><p>Viele Grüße<br>$from</p>", returned?.let { at(0, it) })
    }

    /** Je Datei unter assets/mails eine Mail in „Haus › Proben“. Der Titel steht im <title>. */
    private fun difficult(): List<Entry> = app.assets.list("mails").orEmpty().sorted().mapIndexed { i, file ->
        val html = app.assets.open("mails/$file").use { it.readBytes().decodeToString() }
        val title = Regex("<title>(.*?)</title>").find(html)?.groupValues?.get(1) ?: file
        val mail = RemoteMail(
            folderPath = "Proben", uid = "${i + 1}", messageId = "<probe-$file@post.example>", threadId = null, subject = title,
            fromName = "Probe ${i + 1}", fromAddress = "probe@post.example", recipients = "[]", date = at(i, "10:00"), preview = MailText.of(html).take(120),
        )
        Entry("H", mail, html, null)
    }

    private fun at(days: Int, time: String) =
        today.minusDays(days.toLong()).atTime(LocalTime.parse(time)).atZone(ZoneId.systemDefault()).toInstant().toEpochMilli()

    private fun foldersOf(account: String): List<FolderEntity> {
        fun folder(path: String, role: String? = null, unread: Int = 0, hidden: Boolean = false, name: String = path.substringAfterLast('/')) =
            FolderEntity(accountId = account, path = path, name = name, parentPath = path.substringBeforeLast('/', "").ifEmpty { null }, role = role, unread = unread, hidden = hidden, uidValidity = "1", rows = FolderRows.COMPLETE)
        val unread = SAMPLES.count { it.account == account && it.unread && it.folder == "INBOX" }
        val own = when (account) {
            "P" -> listOf(
                folder("INBOX/Verträge"), folder("INBOX/Rechnungen", unread = 1), folder("INBOX/Rechnungen/Strom und Wasser"),
                folder("INBOX/Rechnungen/Versicherungen", unread = 1), folder("INBOX/Reisen"), folder("Alte Listen", hidden = true),
            )
            "H" -> listOf(folder("Proben", unread = 7))
            else -> emptyList()
        }
        return listOf(folder("INBOX", FolderRole.INBOX, unread, name = "Posteingang")) + own + listOf(
            folder("Archiv", FolderRole.ARCHIVE), folder("Entwürfe", FolderRole.DRAFTS, 2), folder("Gesendet", FolderRole.SENT),
            folder("Spam", FolderRole.SPAM, 4), folder("Papierkorb", FolderRole.TRASH),
        )
    }

    private companion object {
        fun account(id: String, name: String, color: Long, address: String, position: Int) =
            AccountEntity(id, name, address, color.toInt(), position, AccountKind.IMAP)

        val ACCOUNTS = listOf(
            account("P", "Privat", 0xFF0B57D0, "jonas.falk@post.example", 0),
            account("B", "Büro", 0xFF0F9D58, "falk@nordwerk.example", 1),
            account("C", "Chor", 0xFFE37400, "kasse@kammerchor.example", 2),
            account("H", "Haus", 0xFFA142F4, "verwaltung@wehrgasse.example", 3),
        )

        val SAMPLES = listOf(
            Sample("P", 14, "11:30", "Fensterbau Reuter", "Angebot Dachfenster, zwei Varianten", "Anbei beide Varianten, Preise gelten bis Mitte Januar.", unread = true, files = 1, returned = "08:00"),
            Sample("P", 0, "09:38", "Nora Stein", "Silvester: wer bringt was mit?", "Ich mache Kartoffelsalat, Lasse kümmert sich um die Getränke. Was fehlt noch?", unread = true),
            Sample("P", 0, "08:52", "Energie Nordwest", "Ihre Jahresabrechnung 2026 ist da", "Guten Tag Jonas Falk, Sie bekommen 63,18 € zurück.", unread = true, files = 2),
            Sample("P", 0, "07:15", "Tierpraxis am Wehr", "Impftermin für Mika am 8. Januar", "Bitte bringen Sie den Impfpass mit und kommen Sie zehn Minuten früher.", flagged = true),
            Sample("P", 1, "16:24", "Paketdienst Lotse", "Ihr Paket liegt bei Familie Arndt, Hausnummer 14", "Zugestellt um 16:20 Uhr. Abholen können Sie es jederzeit.", unread = true),
            Sample("P", 1, "12:07", "Anselm Krüger", "Re: Schlüssel fürs Ferienhaus", "Der liegt wie immer beim Nachbarn. Sag kurz Bescheid, wann ihr ankommt.", draft = true),
            Sample("P", 2, "18:40", "Reisebüro Ostwind", "Sitzplätze nach Kopenhagen bestätigt und Hinweise zum Umstieg in Hamburg", "Wagen 23, Plätze 61 und 62. Der Umstieg dauert 41 Minuten.", files = 1),
            Sample("P", 3, "09:10", "Stadtbücherei", "Zwei Medien sind bald fällig", "Verlängern können Sie bis zum 5. Januar."),
            Sample("P", 9, "20:15", "Lasse König", "Fotos vom Eisstockschießen", "Hier sind die besten vierzehn, die verwackelten habe ich weggelassen.", files = 1),
            Sample("P", 45, "14:00", "Schuhhaus Leder", "", "Ihre Reparatur ist fertig und liegt zur Abholung bereit."),
            Sample("P", 420, "08:00", "Baumarkt Kessel", "Ihre Bestellung ist unterwegs", "Zwei Säcke Blumenerde und eine Zinkwanne."),
            Sample("P", 20, "10:00", "Energie Nordwest", "Abschlag für Januar", "Ab Januar zahlen Sie 58 € im Monat.", unread = true, folder = "INBOX/Rechnungen"),
            Sample("B", 0, "09:12", "Hanna Petersen", "Messestand: Freigabe bis Montag", "Die Druckerei braucht das Go für die Rückwand. Entwurf hängt an.", unread = true, files = 1),
            Sample("B", 0, "08:30", "Ivo Brandt", "Protokoll Baustellenrunde KW 53", "Drei offene Punkte, einer davon bei dir.", unread = true),
            Sample("B", 1, "15:48", "Buchhaltung", "Reisekosten Dezember eingegangen", "Auszahlung mit dem Januargehalt."),
            Sample("B", 1, "11:20", "Hanna Petersen", "Re: Lieferzeit Trägerplatten", "Neun Wochen, schneller geht es nur mit Aufpreis.", flagged = true),
            Sample("C", 0, "07:58", "Renate Oswald", "Einladung: Stimmprobe Alt und Tenor", "Dienstag, 12. Januar, 19:00 bis 20:30 Uhr im Gemeindehaus.", unread = true),
            Sample("C", 2, "10:05", "Notenverlag Amsel", "Rechnung 2026-4471", "32 Chorpartituren, zahlbar bis 20. Januar.", files = 1),
            Sample("H", 1, "14:02", "Schornsteinfeger Lüders", "Termin Feuerstättenschau", "Wir kommen am 19. Januar zwischen 9 und 11 Uhr."),
        )
    }
}
