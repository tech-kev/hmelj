package com.hmelj.app.data.db

import androidx.room.ColumnInfo
import androidx.room.Entity
import androidx.room.ForeignKey
import androidx.room.Index
import androidx.room.PrimaryKey

/*
 * Das Datenmodell für alle Etappen, passend zur Schnittstelle des Servers (/api/changes).
 * Vier Regeln tragen es:
 *
 * 1. Eine Mail hat eine eigene, feste Kennung ([MailEntity.id]). Ordner, Nummer und
 *    UIDVALIDITY sind nur ihre Adresse ([MailAddressEntity]) und dürfen sich ändern,
 *    ohne dass Text, Anhänge, Ausgang oder Benachrichtigungen den Bezug verlieren.
 * 2. Was die Liste zeigt, steht getrennt von dem, was beim Lesen gebraucht wird. Nur ob
 *    der Text da ist, steht an der Mail: Beim Laden liest die offene Liste deshalb bis zu
 *    zweimal je Sekunde ihre 60 Zeilen neu, mehr nicht.
 * 3. In den Mails steht immer, was der Server gemeldet hat. Eigene Aktionen, die noch im
 *    Ausgang liegen, liegen als [OverlayEntity] darüber. Scheitert eine, verschwindet nur
 *    ihre Überlagerung, zurückzurechnen ist nichts.
 * 4. Alle Zeiten sind Millisekunden seit 1970.
 */

@Entity(tableName = "account")
data class AccountEntity(
    /** Kennung des Servers. */
    @PrimaryKey val id: String,
    val name: String,
    val address: String,
    val color: Int,
    val position: Int,
    /** imap, gmail, graph, ews oder jmap. Bei Gmail sind Ordner Labels derselben Mail. */
    val kind: String,
    /** Was offline liegen soll, siehe [OfflineScope]. */
    @ColumnInfo(defaultValue = "all") val offlineScope: String = OfflineScope.ALL,
    /** Welche Ordner laut Kontoeinstellung Gesendet, Archiv usw. sind, als JSON: Rolle → Pfad. */
    @ColumnInfo(defaultValue = "{}") val boxes: String = "{}",
    /** Am Server abgeschaltet: Die App zeigt es nicht, behält aber, was sie hat. */
    @ColumnInfo(defaultValue = "0") val disabled: Boolean = false,
)

object AccountKind {
    const val GMAIL = "gmail"
    const val IMAP = "imap"
}

object OfflineScope {
    const val ALL = "all"
    const val YEAR = "year"
    const val NEWEST = "newest"
}

/** Wie weit ein Konto abgeglichen ist. Eigene Tabelle, weil sich das bei jedem Abgleich
 *  ändert und die Kontoleiste davon nichts wissen muss. */
@Entity(
    tableName = "account_sync",
    foreignKeys = [ForeignKey(AccountEntity::class, ["id"], ["accountId"], onDelete = ForeignKey.CASCADE)],
)
data class AccountSyncEntity(
    @PrimaryKey val accountId: String,
    /** Der Stand, ab dem Änderungen erfragt werden. Undurchsichtig, nur auf Gleichheit prüfen. */
    val cursor: String? = null,
    /** Läuft ein erster Bezug oder ganzer Vergleich: der Stand bei seinem Beginn, die noch
     *  offenen Ordner als JSON-Liste und die Stelle im ersten davon. So geht er nach einem
     *  Neustart weiter. */
    val fullCursor: String? = null,
    val fullFolders: String? = null,
    val fullAfter: String? = null,
    val syncedAt: Long? = null,
    val error: String? = null,
)

@Entity(
    tableName = "folder",
    foreignKeys = [ForeignKey(AccountEntity::class, ["id"], ["accountId"], onDelete = ForeignKey.CASCADE)],
    indices = [Index("accountId", "path", unique = true), Index("role")],
)
data class FolderEntity(
    @PrimaryKey(autoGenerate = true) val id: Long = 0,
    val accountId: String,
    val path: String,
    val name: String,
    val parentPath: String?,
    /** Siehe [FolderRole], null bei gewöhnlichen Ordnern. Ergibt sich aus [specialUse] und der
     *  Einstellung des Kontos ([AccountEntity.boxes]). */
    val role: String?,
    /** Wofür der Mailserver den Ordner hält, zum Beispiel `\\Sent`. */
    val specialUse: String? = null,
    val hidden: Boolean = false,
    /** Führt hmelj selbst („Zurückgestellt“), gehört in keine Ordnerliste. */
    val system: Boolean = false,
    val countsUnread: Boolean = true,
    val sortRank: Int = 0,
    /** Zu welcher Nummerierung die Nummern in [MailAddressEntity] gehören. Aktionen geben sie mit. */
    val uidValidity: String? = null,
    /** Zahlen des Mailservers. Sie können den Zeilen kurz voraus sein. */
    val total: Int = 0,
    val unread: Int = 0,
    /** Was der Server über die Mails dieses Ordners weiß, siehe [FolderRows]. */
    val rows: String = FolderRows.PENDING,
    /** Vorgemerkt zum Nachholen: neu aufgetaucht und am Server schon vollständig. Seine Zeilen
     *  kommen dann nicht als Änderung, die App muss sie einmal selbst holen. */
    val fetchRows: Boolean = false,
    /** Gmails „Alle Nachrichten“, wenn bekannt ist, welche Mails davon im Archiv liegen. */
    val archiveKnown: Boolean = false,
)

object FolderRows {
    /** Was der Server nicht nennt, gibt es nicht. */
    const val COMPLETE = "complete"

    /** Er liest noch ein. Dass eine Mail fehlt, bedeutet nichts. */
    const val PENDING = "pending"

    /** Nur eine andere Ansicht (Gmail-Label). Die Mails ergeben sich aus den Labels. */
    const val NONE = "none"
}

object FolderRole {
    const val INBOX = "inbox"
    const val ARCHIVE = "archive"
    const val ALL = "all"
    const val DRAFTS = "drafts"
    const val SENT = "sent"
    const val SPAM = "junk"
    const val TRASH = "trash"

    /** Nur andere Ansichten, bei Gmail. */
    const val FLAGGED = "flagged"
    const val IMPORTANT = "important"
}

@Entity(
    tableName = "mail",
    foreignKeys = [ForeignKey(AccountEntity::class, ["id"], ["accountId"], onDelete = ForeignKey.CASCADE)],
    indices = [
        // Wiedererkennen nach Verschieben und Neunummerieren.
        Index("accountId", "messageId"),
        // Suche: neueste zuerst, ohne die breiten Zeilen zu lesen.
        Index("date", "accountId"),
        // Listenfilter.
        Index("accountId", "seen", "date"),
        Index("accountId", "flagged", "date"),
        // Was noch zu laden ist, neueste zuerst.
        Index("bodyState", "accountId", "date"),
        // Mails einer Unterhaltung.
        Index("threadKey", "date"),
        Index("returnedAt"),
        Index("orphanedAt"),
        // Suche nach Größe.
        Index("size"),
    ],
)
data class MailEntity(
    @PrimaryKey(autoGenerate = true) val id: Long = 0,
    val accountId: String,
    /** Message-ID ohne spitze Klammern. Fehlt sie, lässt sich die Mail nicht wiedererkennen. */
    val messageId: String?,
    /** Unterhaltung als Zahl, siehe [threadKeyOf]. */
    val threadKey: Long,
    val subject: String,
    /** Der Betreff vor den Betreffregeln des Nutzers, nur wenn eine gegriffen hat. */
    val subjectOriginal: String? = null,
    val fromName: String,
    val fromAddress: String,
    /** JSON-Liste aus name und address. */
    val recipients: String,
    val date: Long,
    val size: Long = 0,
    val seen: Boolean = false,
    val flagged: Boolean = false,
    val answered: Boolean = false,
    val forwarded: Boolean = false,
    val draft: Boolean = false,
    val attachmentCount: Int = 0,
    /** Ob das Suchverzeichnis die Namen der Anhänge kennt. Manche Server melden nur, dass es welche gibt. */
    @ColumnInfo(defaultValue = "1") val namesKnown: Boolean = true,
    val preview: String = "",
    @ColumnInfo(defaultValue = "0") val bodyState: Int = BodyState.MISSING,
    /** Vergebliche Versuche, den Text zu laden. */
    @ColumnInfo(defaultValue = "0") val bodyAttempts: Int = 0,
    /** Bei [BodyState.FAILED]: ab wann es wieder versucht wird. */
    @ColumnInfo(defaultValue = "0") val bodyRetryAt: Long = 0,
    /** Zurück aus dem Zurückstellen und noch nicht abgehakt („Wieder da“). */
    val returnedAt: Long? = null,
    /** Kennungen des Servers dazu, durch Komma getrennt. Bei einer Unterhaltung können es mehrere sein. */
    val returnedIds: String? = null,
    /** Seit wann die Mail in keinem Ordner mehr liegt. Sie bleibt eine Weile, weil sie
     *  meist nur verschoben wurde und in einem anderen Ordner wieder auftaucht. */
    val orphanedAt: Long? = null,
)

object BodyState {
    const val MISSING = 0
    const val STORED = 1

    /** Der Server kann genau diese Mail nicht lesen. Ab [MailEntity.bodyRetryAt] noch einmal, nie endgültig aufgegeben. */
    const val FAILED = 2
}

/** Wo eine Mail liegt. Bei Gmail hat dieselbe Mail mehrere Adressen, eine je Label. */
@Entity(
    tableName = "mail_address",
    primaryKeys = ["folderId", "mailId"],
    foreignKeys = [
        ForeignKey(FolderEntity::class, ["id"], ["folderId"], onDelete = ForeignKey.CASCADE),
        ForeignKey(MailEntity::class, ["id"], ["mailId"], onDelete = ForeignKey.CASCADE),
    ],
    indices = [
        Index("folderId", "date", "mailId"),
        Index("folderId", "threadKey", "date", "mailId"),
        Index("folderId", "uid", unique = true),
        Index("mailId"),
        Index("confirmed", "folderId"),
    ],
)
data class MailAddressEntity(
    val folderId: Long,
    val mailId: Long,
    /** Nummer im Ordner, immer als Text: bei Exchange, Microsoft und JMAP ist sie eine
     *  Zeichenkette, bei IMAP und Gmail geht sie als Zahl an den Server zurück. Null, wenn
     *  nur bekannt ist, dass die Mail dieses Label trägt. */
    val uid: String?,
    /** Der Server hat sie seit dem letzten Umbruch (Neunummerierung, ganzer Vergleich)
     *  genannt. Unbestätigte bleiben sichtbar, bis er ihren Ordner vollständig kennt. */
    val confirmed: Boolean,
    /** Markierungen dieser Zeile, siehe [MailFlags]. Bei Gmail melden mehrere Ordner dieselbe
     *  Mail, manche erst Minuten später: Nur wo sich hier etwas ändert, ist es eine Neuigkeit. */
    val flags: Int,
    /** Kopien aus [MailEntity], damit die Liste mit einem Index auskommt. */
    val date: Long,
    val threadKey: Long,
)

object MailFlags {
    const val SEEN = 1
    const val FLAGGED = 2
    const val ANSWERED = 4
    const val FORWARDED = 8
    const val DRAFT = 16
}

@Entity(
    tableName = "mail_body",
    foreignKeys = [ForeignKey(MailEntity::class, ["id"], ["mailId"], onDelete = ForeignKey.CASCADE)],
)
class MailBodyEntity(
    @PrimaryKey val mailId: Long,
    /** HTML in der neutralen Fassung des Servers, gepackt (siehe BodyCodec). */
    @ColumnInfo(typeAffinity = ColumnInfo.BLOB) val html: ByteArray,
    /** Was nur die offene Mail braucht, als JSON: cc, bcc, replyTo, references, senderDomain,
     *  Einladung, Prüfergebnis, bei Entwürfen draftId. */
    val details: String,
    /** Zahl der Verweise ins Netz, die beim Anzeigen etwas laden würden. */
    val blockedRemote: Int,
    val storedAt: Long,
)

@Entity(
    tableName = "attachment",
    primaryKeys = ["mailId", "position"],
    foreignKeys = [ForeignKey(MailEntity::class, ["id"], ["mailId"], onDelete = ForeignKey.CASCADE)],
    indices = [Index("storedPath")],
)
data class AttachmentEntity(
    val mailId: Long,
    /** Stelle in der Mail, damit fragt der Server sie ab. */
    val position: Int,
    val name: String,
    val mimeType: String,
    val size: Long,
    /** Bei eingebetteten Bildern die Kennung, auf die `cid:` im Text zeigt. */
    val contentId: String?,
    val inline: Boolean,
    /** Datei unter files/, null solange sie nur am Server liegt. */
    val storedPath: String?,
    val openedAt: Long?,
    /** Vergebliche Versuche, die Datei zu laden. */
    @ColumnInfo(defaultValue = "0") val attempts: Int = 0,
    /** Ab wann es wieder versucht wird. */
    @ColumnInfo(defaultValue = "0") val retryAt: Long = 0,
)

/**
 * Der dauerhafte Ausgang. Eine Aktion kann viele Mails betreffen ([OutboxTargetEntity]).
 * Sie ist erst an der Reihe, wenn keine frühere offene Aktion dieselbe Mail betrifft.
 */
@Entity(
    tableName = "outbox",
    foreignKeys = [ForeignKey(AccountEntity::class, ["id"], ["accountId"], onDelete = ForeignKey.CASCADE)],
    indices = [Index("operationId", unique = true), Index("accountId"), Index("state")],
)
data class OutboxEntity(
    /** Zugleich die Reihenfolge. */
    @PrimaryKey(autoGenerate = true) val id: Long = 0,
    /** Einmalige Kennung, an der der Server eine Wiederholung erkennt. */
    val operationId: String,
    val accountId: String,
    /** Siehe ActionKind. */
    val kind: String,
    /** Angaben zur Aktion als JSON (ActionPayload), zum Beispiel der Zielordner. */
    val payload: String,
    /** Was der Nutzer in einem Zug getan hat, trägt dieselbe Kennung: Viele Mails gehen in Paketen. */
    @ColumnInfo(defaultValue = "") val batch: String = "",
    val state: String = OutboxState.WAITING,
    val attempts: Int = 0,
    val error: String? = null,
    val createdAt: Long,
    /** Frühestens dann, für das Warten nach einem Fehler und „Senden zurücknehmen“. */
    val notBefore: Long = 0,
)

object OutboxState {
    const val WAITING = "waiting"
    const val RUNNING = "running"

    /** Vom Server angenommen. Beim Senden heißt das: gespeichert, noch nicht verschickt. Bis
     *  der nächste Abgleich das Ergebnis bringt, bleibt die Überlagerung liegen. */
    const val ACCEPTED = "accepted"

    /** Endgültig gescheitert, auf dem Handy zurückgenommen, wartet auf den Nutzer. */
    const val FAILED = "failed"
}

object OutboxError {
    /** Der Zielordner ist weg. */
    const val FOLDER_GONE = "folder-gone"

    /** Der Mailserver hat abgelehnt. */
    const val REFUSED = "refused"

    /** Inzwischen woanders, und dort wollte sie niemand endgültig löschen. */
    const val MOVED = "moved"
    const val DELETED_FOR_GOOD = "deleted-for-good"
    const val ACCOUNT_GONE = "account-gone"

    /** Kein Archiv- oder Spamordner festgelegt. */
    const val NO_FOLDER = "no-folder"

    /** Lag länger als 30 Tage im Ausgang. */
    const val EXPIRED = "action-expired"

    /** Was sie tun sollte, ist auf dem Handy nicht mehr zu lesen. */
    const val UNREADABLE = "unreadable"

    /** Sie wartet noch, aber auf dem Handy ging mehrmals etwas schief. */
    const val PHONE = "phone"
    const val PHONE_FULL = "phone-full"
}

@Entity(
    tableName = "outbox_target",
    primaryKeys = ["outboxId", "mailId"],
    foreignKeys = [
        ForeignKey(OutboxEntity::class, ["id"], ["outboxId"], onDelete = ForeignKey.CASCADE),
        ForeignKey(MailEntity::class, ["id"], ["mailId"], onDelete = ForeignKey.CASCADE),
    ],
    indices = [Index("mailId")],
)
data class OutboxTargetEntity(
    val outboxId: Long,
    val mailId: Long,
    /** Stelle in der Anfrage. Sie muss bei jeder Wiederholung dieselbe sein. */
    @ColumnInfo(defaultValue = "0") val position: Int = 0,
    /** Neuer Zustand, null wenn die Aktion daran nichts ändert. */
    val seen: Boolean? = null,
    val flagged: Boolean? = null,
    /** „Wieder da“: 0 heißt abgehakt, sonst seit wann. Null: unverändert. */
    val returned: Long? = null,
    /** Aus diesem Ordner heraus. Null bei gesetztem [toFolderId]: aus allen. */
    val fromFolderId: Long? = null,
    /** In diesen Ordner. Null bei gesetztem [fromFolderId]: Bei Gmail fällt nur das Label weg. */
    val toFolderId: Long? = null,
    /** Kommt zu [toFolderId] dazu und bleibt sonst, wo sie ist: bei Gmail aus „Alle Nachrichten“. */
    @ColumnInfo(defaultValue = "0") val stays: Boolean = false,
    /** Danach in keinem Ordner mehr. */
    @ColumnInfo(defaultValue = "0") val vanishes: Boolean = false,
    /** Eine Rücknahme: Die Mail liegt wieder genau dort, wo [before] es sagt. */
    @ColumnInfo(defaultValue = "0") val restores: Boolean = false,
    /** Adresse, unter der die Aktion die Mail nennt. Zieht die Mail um, findet sie der Server über [messageId]. */
    @ColumnInfo(defaultValue = "") val path: String = "",
    val uid: String? = null,
    val uidValidity: String? = null,
    val messageId: String? = null,
    /** Ordner und Markierungen davor als JSON (MailBefore), um eine schon erledigte Aktion zurückzunehmen. */
    val before: String = "{}",
)

/**
 * Was die offenen Aktionen einer Mail zusammen ergeben. Wird aus dem Ausgang berechnet
 * (OutboxDao) und liegt nur beim Anzeigen über den Zeilen des Servers. Hat eine Mail hier
 * keine Zeile, zeigt die Liste den Serverstand.
 */
@Entity(
    tableName = "overlay",
    foreignKeys = [ForeignKey(MailEntity::class, ["id"], ["mailId"], onDelete = ForeignKey.CASCADE)],
)
data class OverlayEntity(
    @PrimaryKey val mailId: Long,
    val seen: Boolean?,
    val flagged: Boolean?,
    /** Wie [OutboxTargetEntity.returned]. */
    val returned: Long? = null,
    /** Sie liegt nur noch dort, wo [OverlayPlaceEntity] es sagt. Ihre Adressen am Server zählen nicht. */
    @ColumnInfo(defaultValue = "0") val moved: Boolean = false,
)

/** Ordner, in denen eine Mail wegen offener Aktionen erscheint oder fehlt. */
@Entity(
    tableName = "overlay_place",
    primaryKeys = ["folderId", "mailId"],
    foreignKeys = [
        ForeignKey(FolderEntity::class, ["id"], ["folderId"], onDelete = ForeignKey.CASCADE),
        ForeignKey(OverlayEntity::class, ["mailId"], ["mailId"], onDelete = ForeignKey.CASCADE),
    ],
    indices = [Index("mailId")],
)
data class OverlayPlaceEntity(val folderId: Long, val mailId: Long, val shown: Boolean)

/** Eine zurückgestellte Mail, wie der Server sie führt. Neu geschrieben bei jedem Abgleich. */
@Entity(
    tableName = "snoozed",
    foreignKeys = [ForeignKey(AccountEntity::class, ["id"], ["accountId"], onDelete = ForeignKey.CASCADE)],
    indices = [Index("accountId"), Index("wakeAt")],
)
data class SnoozedEntity(
    /** Kennung des Servers. */
    @PrimaryKey val id: String,
    val accountId: String,
    val wakeAt: Long,
    /** Wo sie schläft, und wohin sie zurückkommt. */
    val path: String,
    val uid: String?,
    val homePath: String,
    val subject: String,
    val fromName: String,
    val fromAddress: String,
    /** Zurückholen ist zuletzt gescheitert. */
    val error: String? = null,
)

/**
 * Eine Mail, die geschrieben wird, gesendet werden soll oder gescheitert ist. Sie bleibt mit
 * ihrem ganzen Inhalt hier, bis der Mailserver sie angenommen hat oder der Entwurf samt Text
 * vom Server zurück ist.
 *
 * Zum Konto gibt es mit Absicht keinen Fremdschlüssel: Verschwindet es am Server, darf
 * geschriebener Text nicht mit verschwinden.
 */
@Entity(tableName = "draft", indices = [Index("serverDraftId"), Index("sourceMailId"), Index("state")])
data class DraftEntity(
    @PrimaryKey(autoGenerate = true) val id: Long = 0,
    val accountId: String,
    /** Bleibt über alle Fassungen und Geräte gleich. Daran erkennt der Server, dass derselbe Entwurf schon verschickt wurde. */
    val serverDraftId: String,
    val identityId: String? = null,
    /** Nur wenn die Identität jede Adresse einer Domain benutzen darf. */
    val fromAddress: String? = null,
    val fromName: String? = null,
    /** Siehe [DraftMode]. */
    val mode: String = DraftMode.NEW,
    /** Die Mail, um die es geht. Ihre Adresse steht zusätzlich in [original], falls sie vom Handy verschwindet. */
    val sourceMailId: Long? = null,
    val original: String? = null,
    val inReplyTo: String? = null,
    val referenceIds: String? = null,
    val recipientsTo: String = "",
    val recipientsCc: String = "",
    val recipientsBcc: String = "",
    /** Was die App selbst als Empfänger eingetragen hat, als JSON-Liste. Der Server lernt daraus keine Kontakte. */
    val prefilled: String? = null,
    val subject: String = "",
    /** Der eigene Text. Signatur und Zitat bleiben unverändert und stehen deshalb getrennt. */
    val bodyHtml: String = "",
    /** Die Schrift am Kasten um den eigenen Text, als CSS. */
    val bodyStyle: String? = null,
    val signatureHtml: String? = null,
    val signatureId: String? = null,
    val quoteHtml: String? = null,
    val quoteAbove: Boolean = false,
    /** low, normal oder high. */
    val priority: String = "normal",
    val requestReceipt: Boolean = false,
    val followUpDays: Int? = null,
    val updatedAt: Long,
    /** Bis zu welchem [updatedAt] der Stand am Server liegt. Ist er gleich und es gibt keine [serverUid], ist noch nichts geschrieben. */
    val savedAt: Long? = null,

    // Die Fassung am Server. Ihre Nummer wechselt bei jedem Speichern.
    val serverAccountId: String? = null,
    val serverFolder: String? = null,
    val serverUid: String? = null,
    val serverUidv: String? = null,
    /** Woran eine hochgeladene Fassung zu erkennen ist, deren Antwort noch aussteht. */
    val uploadMark: String? = null,

    // Senden
    /** Siehe [DraftState]. */
    val state: String = DraftState.EDITING,
    /** Schutz gegen doppeltes Senden, bei jedem Versuch derselbe. */
    val sendKey: String,
    /** Gewünschte Zeit bei „Später senden“. */
    val sendAt: Long? = null,
    val queuedAt: Long? = null,
    val attempts: Int = 0,
    /** Davor gibt es nichts zu tun. */
    val notBefore: Long = 0,
    /** Ein Versuch kann beim Server angekommen sein, auch wenn keine Antwort kam. */
    val handed: Boolean = false,
    /** Siehe [DraftError], und was dazu genauer zu sagen ist. */
    val error: String? = null,
    val errorText: String? = null,
    /** Unter dieser Kennung liegt sie in der Warteschlange des Servers. */
    val sendId: String? = null,
    /** Erlaubnis, trotz `draftFate` zu senden. */
    val resend: String? = null,
    /** Nach dem Zurückholen wegwerfen statt weiterschreiben. */
    val discard: Boolean = false,
    /** So viele Anhänge gehören dazu. Liegen weniger da, geht sie nicht hinaus, bis der Nutzer entschieden hat. */
    val fileCount: Int = 0,
)

object DraftMode {
    const val NEW = "new"
    const val REPLY = "reply"
    const val REPLY_ALL = "replyAll"
    const val FORWARD = "forward"
}

object DraftState {
    const val EDITING = "editing"

    /** Soll gesendet werden, der Server hat sie noch nicht angenommen. */
    const val WAITING = "waiting"
    const val RUNNING = "running"

    /** Der Server hat sie angenommen und verschickt sie, sofort oder zur gewünschten Zeit. */
    const val ACCEPTED = "accepted"

    /** Der Nutzer hat sie zurückgenommen, der Server weiß es noch nicht. */
    const val RECALLING = "recalling"

    /** Der Nutzer will sie nach [FAILED] oder [UNCLEAR] noch einmal senden, der Server weiß es noch nicht. */
    const val REPEATING = "repeating"
    const val FAILED = "failed"

    /** Vielleicht verschickt. Nur der Nutzer entscheidet, was geschieht. */
    const val UNCLEAR = "unclear"

    /** Verschickt, aber einzelne Empfänger hat der Mailserver abgelehnt. */
    const val PARTLY = "partly"

    /** Verworfen, die Fassung am Server ist noch zu löschen. */
    const val DISCARDED = "discarded"
}

object DraftError {
    /** Derselbe Entwurf wurde anderswo verschickt, geplant oder verworfen. */
    const val FATE = "fate"
    const val ATTACHMENT_GONE = "attachment-gone"
    const val FILE_MISSING = "file-missing"
    const val TOO_BIG = "too-big"
    const val ACCOUNT_GONE = "account-gone"
    const val EXPIRED = "expired"
    const val REFUSED = "refused"

    /** Der Server hat sie mehrmals nicht angenommen, hmelj versucht es weiter. */
    const val TROUBLE = "trouble"

    /** hmelj ist erreichbar, aber bei dieser Mail kommt mehrmals keine Antwort. */
    const val NO_ANSWER = "no-answer"
    const val PHONE_FULL = "phone-full"

    /** Auf dem Handy ging mehrmals etwas schief. */
    const val PHONE = "phone"

    /** Der Mailserver hat sie abgelehnt. Beim Server gespeichert oder in der Warteschlange geblieben. */
    const val MAIL_SERVER = "mail-server"

    /** Beim Zurückholen war sie gerade unterwegs. Beim Server wartet sie nicht mehr, vielleicht kam sie an. */
    const val MAYBE_SENT = "maybe-sent"
}

/**
 * Eine Mail, die aus der Warteschlange des Servers zurückkommen soll. Steht hier, bevor die App
 * fragt: Nur wer denselben [key] noch einmal schickt, bekommt sie nach einer verlorenen Antwort.
 */
@Entity(tableName = "recall", indices = [Index("draftId")])
data class RecallEntity(
    @PrimaryKey val key: String,
    val serverId: String,
    /** Der Entwurf auf diesem Handy. Null: woanders geschrieben, ihr Inhalt kommt erst. */
    val draftId: Long? = null,
    /** Danach gleich in den Editor. */
    val open: Boolean = false,
    /** Siehe [RecallStage]. */
    val stage: String = RecallStage.ASKED,
    /** Eine Anfrage war schon unterwegs. */
    val asked: Boolean = false,
    /** Empfänger und Text, wie sie der Server vorher gezeigt hat, als JSON. */
    val preview: String? = null,
    val subject: String = "",
    val createdAt: Long,
    val notBefore: Long = 0,
    val attempts: Int = 0,
    /** Warum es nicht weitergeht, siehe [Trouble][com.hmelj.app.sync.Trouble]. */
    val error: String? = null,
    val errorText: String? = null,
)

object RecallStage {
    const val ASKED = "asked"

    /** Liegt auf dem Handy, der Server weiß es noch nicht. */
    const val KEPT = "kept"

    /** Der Server hat sie nicht mehr. Steht da, bis der Nutzer es gelesen hat. */
    const val GONE = "gone"
    const val REFUSED = "refused"
}

@Entity(
    tableName = "draft_attachment",
    primaryKeys = ["draftId", "position"],
    foreignKeys = [ForeignKey(DraftEntity::class, ["id"], ["draftId"], onDelete = ForeignKey.CASCADE)],
)
data class DraftAttachmentEntity(
    val draftId: Long,
    val position: Int,
    val name: String,
    val mimeType: String,
    val size: Long,
    /** Eigene Kopie der Datei, oder … */
    val storedPath: String? = null,
    /** … Verweis auf den Anhang einer vorhandenen Mail (Weiterleiten). */
    val sourceMailId: Long? = null,
    val sourcePosition: Int? = null,
    /** Adresse dieser Mail am Server als JSON, falls sie vom Handy verschwindet. */
    val sourceRef: String? = null,
    /** Bei Bildern im Text, passend zu `cid:`. Sie stehen nicht in der Reihe der Anhänge. */
    val contentId: String? = null,
    /** Der Verweis zeigt auf den Entwurf selbst und gilt nur für dessen heutige Fassung: vor dem Speichern laden. */
    val fromDraft: Boolean = false,
)

/** Was der Server als Ganzes liefert und die App nur liest: Einstellungen, Identitäten,
 *  Vorlagen, gespeicherte Suchen, Listen der geplanten Mails. */
@Entity(tableName = "server_document")
data class ServerDocumentEntity(
    @PrimaryKey val key: String,
    val json: String,
    val fetchedAt: Long,
)
