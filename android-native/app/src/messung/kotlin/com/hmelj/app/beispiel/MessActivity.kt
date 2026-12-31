package com.hmelj.app.beispiel

import android.os.Bundle
import android.util.Log
import android.view.WindowManager
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.lifecycle.lifecycleScope
import androidx.room.immediateTransaction
import androidx.room.useReaderConnection
import androidx.room.useWriterConnection
import com.hmelj.app.HmeljApplication
import com.hmelj.app.data.db.AccountEntity
import com.hmelj.app.data.db.AccountKind
import com.hmelj.app.data.db.FolderEntity
import com.hmelj.app.data.db.FolderRole
import com.hmelj.app.data.db.ListFilter
import com.hmelj.app.data.db.ListFolder
import com.hmelj.app.data.db.ListKey
import com.hmelj.app.data.db.MailListSpec
import com.hmelj.app.data.db.SearchIndex
import com.hmelj.app.data.db.SearchSpec
import com.hmelj.app.data.session.Session
import com.hmelj.app.sync.ChangeApplier
import com.hmelj.app.sync.ChangeBatch
import com.hmelj.app.sync.RemoteMail
import java.util.Random
import kotlin.math.exp
import kotlin.math.ln
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Füllt die Messversion mit erzeugten Mails und stoppt Abfragen. Ergebnisse stehen im Log unter [TAG]. */
class MessActivity : ComponentActivity() {
    private val app get() = application as HmeljApplication
    private val db get() = app.database

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        setContentView(TextView(this).apply { text = "Messung läuft, siehe Log" })
        val task = intent.getStringExtra("was")
        val count = intent.getIntExtra("zahl", 200_000)
        lifecycleScope.launch(Dispatchers.Default) {
            runCatching {
                when (task) {
                    "fuellen" -> fill(count)
                    "beispiel" -> BeispielDaten(app).fillIfEmpty()
                    else -> measure()
                }
                // Ohne Anmeldung zeigt die App keine Liste. Diese ist abgelaufen, damit nichts ins Netz geht.
                app.sessions.save(Session("https://post.example/", "messung", emptyList(), expired = true))
            }
                .onFailure { Log.e(TAG, "FEHLER", it) }
            Log.i(TAG, "FERTIG $task")
            withContext(Dispatchers.Main) { finish() }
        }
    }

    private suspend fun fill(count: Int) {
        check(db.accounts().count() == 0) { "Schon gefüllt, vorher App-Daten löschen" }
        db.accounts().upsert(
            listOf("P" to "Privat", "B" to "Büro", "C" to "Chor", "H" to "Haus").mapIndexed { i, (id, name) ->
                AccountEntity(id, name, "$id@post.example", COLORS[i].toInt(), i, if (id == "P") AccountKind.GMAIL else AccountKind.IMAP)
            },
        )
        for (account in ACCOUNTS) {
            FOLDERS.forEachIndexed { i, (path, role) ->
                db.folders().insert(FolderEntity(accountId = account, path = path, name = if (path == "INBOX") "Posteingang" else path, parentPath = null, role = role, sortRank = i, uidValidity = "1"))
            }
        }
        val generator = Generator()
        val applier = ChangeApplier(db)
        val started = System.nanoTime()
        var headNanos = 0L
        var bodyNanos = 0L
        var textChars = 0L
        var htmlChars = 0L
        var done = 0
        while (done < count) {
            // Die Hälfte liegt im ersten Konto, der Rest verteilt sich.
            val account = ACCOUNTS[if (done / BATCH % 2 == 0) 0 else 1 + done / BATCH / 2 % 3]
            val batch = List(minOf(BATCH, count - done)) { generator.mail(done + it) }
            val before = System.nanoTime()
            // Bei Gmail liegt jede Mail zusätzlich unter „Alle“.
            val places = if (account == "P") batch.flatMap { listOf(it.remote, it.remote.copy(folderPath = "Alle", uid = "a" + it.remote.uid)) } else batch.map { it.remote }
            applier.apply(account, ChangeBatch(mails = places, cursor = "$done"), 0)
            val middle = System.nanoTime()
            db.useWriterConnection { connection ->
                connection.immediateTransaction {
                    for (mail in batch) {
                        val id = db.mails().byMessageId(account, mail.remote.messageId!!.trim('<', '>')).single().id
                        app.mails.storeBody(id, mail.html, mail.text, emptyList(), 0)
                    }
                }
            }
            headNanos += middle - before
            bodyNanos += System.nanoTime() - middle
            batch.forEach { textChars += it.text.length; htmlChars += it.html.length }
            done += batch.size
            if (done % 10_000 == 0) Log.i(TAG, "$done Mails, ${(System.nanoTime() - started) / 1_000_000_000} s")
        }
        Log.i(TAG, "ERGEBNIS Eintragen: Listenzeilen ${rate(count, headNanos)}/s, Texte ${rate(count, bodyNanos)}/s")
        Log.i(TAG, "ERGEBNIS Mittel je Mail: ${textChars / count} Zeichen Text, ${htmlChars / count} Zeichen HTML")
        db.useWriterConnection { connection -> connection.usePrepared("PRAGMA wal_checkpoint(TRUNCATE)") { it.step() } }
        sizes()
    }

    private suspend fun sizes() {
        val file = getDatabasePath("mail.db")
        Log.i(TAG, "ERGEBNIS Datenbank: ${file.length() / 1_000_000} MB, WAL ${java.io.File(file.path + "-wal").length() / 1_000_000} MB")
        // dbstat fehlt in dieser SQLite-Fassung, deshalb die Summen der Spalten.
        for ((name, sql) in listOf(
            "Texte gepackt" to "SELECT SUM(LENGTH(html)) FROM mail_body",
            "Suche Text" to "SELECT SUM(LENGTH(block)) FROM mail_text_fts_data",
            "Suche Anfänge" to "SELECT SUM(LENGTH(block)) FROM mail_start_fts_data",
            "Suche Kopf" to "SELECT SUM(LENGTH(block)) FROM mail_head_fts_data",
        )) {
            val bytes = db.useReaderConnection { c -> c.usePrepared(sql) { it.step(); it.getLong(0) } }
            Log.i(TAG, "ERGEBNIS $name: ${bytes / 1_000_000} MB")
        }
    }

    private suspend fun measure() {
        val folders = ACCOUNTS.associateWith { id -> db.folders().ofAccount(id).associate { it.path to ListFolder(id, it.id) } }
        fun spec(vararg places: Pair<String, String>, filters: Set<ListFilter> = emptySet(), threaded: Boolean = false) =
            MailListSpec(places.map { (account, path) -> folders.getValue(account).getValue(path) }, filters, threaded)

        val inbox = spec("P" to "INBOX")
        val all = "P" to "Alle"
        val inboxes = ACCOUNTS.map { it to "INBOX" }.toTypedArray()
        val total = db.useReaderConnection { c -> c.usePrepared("SELECT COUNT(*), MIN(date), MAX(date) FROM mail") { it.step(); Triple(it.getLong(0), it.getLong(1), it.getLong(2)) } }
        Log.i(TAG, "ERGEBNIS Mails: ${total.first}")
        val deep = ListKey((total.second + total.third) / 2, 0)

        suspend fun list(name: String, spec: MailListSpec, key: ListKey? = null) = time("Liste $name") { app.mails.page(spec, key, 60, newer = false).size }
        list("Eingang", inbox)
        list("Alle, Mitte", spec(all), deep)
        list("Alle Eingänge", spec(*inboxes))
        list("Alle Eingänge, Mitte", spec(*inboxes), deep)
        list("Unterhaltungen", spec(all, threaded = true))
        list("Unterhaltungen, Mitte", spec(all, threaded = true), deep)
        list("Alle Eingänge, Unterhaltungen", spec(*inboxes, threaded = true))
        list("Ungelesen", spec(all, filters = setOf(ListFilter.UNREAD)))
        list("Markiert, alle Eingänge", spec(*inboxes, filters = setOf(ListFilter.FLAGGED)))
        list("Mit Anhang", spec(all, filters = setOf(ListFilter.ATTACHMENT)))

        val words = Generator().words
        suspend fun search(name: String, input: String, account: String? = null) {
            val spec = SearchSpec(SearchIndex.terms(input), account)
            time("Suche $name") { app.mails.searchPage(spec, null, 60).size }
            time("Zahl $name") { app.mails.searchCount(spec, 1_000) }
        }
        search("sehr häufiges Wort", words[3])
        search("mittleres Wort", words[2_000])
        search("seltenes Wort", words[50_000])
        search("zwei häufige Wörter", "${words[5]} ${words[40]}")
        search("ein Buchstabe", words[3].take(1))
        search("zwei Buchstaben", words[3].take(2))
        search("drei Buchstaben", words[3].take(3))
        search("Wortanfang", words[2_000].take(4))
        search("häufig, ein Konto", words[3], "C")
        search("häufig und selten", "${words[3]} ${words[50_000]}")
        search("ohne Treffer", "xqzwvk")
        sizes()
    }

    private suspend fun time(name: String, block: suspend () -> Int) {
        var hits = 0
        val times = List(11) {
            val start = System.nanoTime()
            hits = block()
            (System.nanoTime() - start) / 1e6
        }
        val rest = times.drop(1).sorted()
        Log.i(TAG, "ERGEBNIS %s: zuerst %.1f ms, Median %.1f ms, höchstens %.1f ms, %d Zeilen".format(name, times[0], rest[rest.size / 2], rest.last(), hits))
    }

    private fun rate(count: Int, nanos: Long) = count * 1_000_000_000L / nanos

    private class Generated(val remote: RemoteMail, val html: String, val text: String)

    /** Immer dieselben Mails: Wortschatz mit natürlicher Häufigkeit, Längen wie in einem echten Postfach. */
    private class Generator {
        private val random = Random(20261231)
        val words = buildSet { while (size < VOCABULARY) add(word()) }.toList()
        private val senders = List(3_000) { "${name()} ${name()}" }

        private fun word() = buildString { repeat(1 + random.nextInt(4)) { append(SYLLABLES[random.nextInt(SYLLABLES.size)]) } }
        private fun name() = words[random.nextInt(words.size)].replaceFirstChar(Char::uppercase)

        /** Wort Nummer n kommt etwa 1/n so oft vor wie das erste (Zipf). */
        private fun next() = words[(exp(random.nextDouble() * ln(VOCABULARY.toDouble())) - 1).toInt()]

        private fun sentence(length: Int) = List(length) { next() }.joinToString(" ").replaceFirstChar(Char::uppercase) + "."

        fun mail(index: Int): Generated {
            val newsletter = random.nextInt(100) < 45
            val paragraphs = List(if (newsletter) 10 + random.nextInt(20) else 1 + random.nextInt(8)) { sentence(6 + random.nextInt(30)) }
            val html = if (newsletter) {
                paragraphs.joinToString("", "<html><head><style>$NEWSLETTER_CSS</style></head><body><table width=\"600\">", "</table></body></html>") {
                    "<tr><td align=\"left\" style=\"padding:12px 24px;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:24px;color:#333333\">" +
                        "<a href=\"https://post.example/r/${random.nextLong()}${random.nextLong()}\" style=\"color:#0b57d0;text-decoration:none\">" +
                        "<img src=\"https://post.example/b/${random.nextLong()}.png\" width=\"552\" alt=\"\"></a><p>$it</p></td></tr>"
                }
            } else {
                paragraphs.joinToString("") { "<div>$it</div><div><br></div>" }
            }
            val sender = senders[(exp(random.nextDouble() * ln(senders.size.toDouble())) - 1).toInt()]
            val text = paragraphs.joinToString(" ")
            val attachments = if (random.nextInt(100) < 18) listOf("${next()}_${next()}.pdf") else emptyList()
            val folder = when (random.nextInt(10)) {
                in 0..3 -> "INBOX"
                in 4..7 -> "Archiv"
                8 -> "Gesendet"
                else -> "Rechnungen"
            }
            return Generated(
                RemoteMail(
                    folderPath = folder, uid = "$index", messageId = "<$index.${random.nextLong()}@post.example>",
                    // Etwa jede dritte Mail gehört zu einer Unterhaltung der letzten Zeit.
                    threadId = if (random.nextInt(3) == 0) "t${(index - random.nextInt(2_000)).coerceAtLeast(0) / 40}" else "m$index",
                    subject = sentence(3 + random.nextInt(8)), fromName = sender, fromAddress = sender.lowercase().replace(' ', '.') + "@post.example",
                    recipients = "[{\"name\":\"Jonas Falk\",\"address\":\"jonas.falk@post.example\"}]",
                    // Das neueste zuletzt eingetragen, im Schnitt alle 25 Minuten eine Mail.
                    date = NOW - (220_000L - index) * 25 * 60_000 - random.nextInt(600_000), size = html.length.toLong(),
                    seen = random.nextInt(100) >= 3, flagged = random.nextInt(100) < 1, attachmentNames = attachments, preview = text.take(140),
                ),
                html, text,
            )
        }
    }

    private companion object {
        const val TAG = "HmeljMessung"
        const val BATCH = 500
        const val VOCABULARY = 120_000
        const val NOW = 1_798_700_000_000L
        val ACCOUNTS = listOf("P", "B", "C", "H")
        val COLORS = listOf(0xFF0B57D0, 0xFF0F9D58, 0xFFE37400, 0xFFA142F4)
        val FOLDERS = listOf(
            "INBOX" to FolderRole.INBOX, "Archiv" to FolderRole.ARCHIVE, "Gesendet" to FolderRole.SENT, "Rechnungen" to null, "Alle" to FolderRole.ALL,
        )
        val SYLLABLES = listOf(
            "ab", "an", "auf", "be", "ber", "da", "den", "der", "die", "ein", "er", "fen", "ge", "gen", "hal", "hei", "ich", "ka", "kom", "lan",
            "lich", "lie", "ma", "men", "mit", "nach", "ne", "nung", "ord", "pla", "pro", "rech", "rei", "sa", "schaf", "sen", "sie", "stel", "tag",
            "te", "ter", "tung", "um", "und", "ver", "vor", "wer", "wo", "zei", "zu", "grün", "über", "mög", "schluss", "blatt", "haus",
        )
        val NEWSLETTER_CSS = "@media only screen and (max-width:600px){.c{width:100%!important}.p{padding:0 16px!important}}" +
            ".b{background:#0b57d0;border-radius:4px}.f{font-size:12px;color:#777777}"
    }
}
