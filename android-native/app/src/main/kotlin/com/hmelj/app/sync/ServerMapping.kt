package com.hmelj.app.sync

import com.hmelj.app.data.db.AccountEntity
import com.hmelj.app.data.db.AccountKind
import com.hmelj.app.data.db.FolderEntity
import com.hmelj.app.data.db.FolderRole
import com.hmelj.app.data.net.ChangesPage
import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.data.net.WireAccount
import com.hmelj.app.data.net.WireFolder
import com.hmelj.app.data.net.WirePerson
import com.hmelj.app.data.net.WireRow
import java.time.Instant
import java.time.format.DateTimeParseException
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer

/* Übersetzt die Antworten des Servers in das Datenmodell der App. */

private val PEOPLE = ListSerializer(WirePerson.serializer())
private val BOXES = MapSerializer(String.serializer(), String.serializer())

/** Mails ohne Datum. Sie stehen ganz unten in der Liste. */
const val NO_DATE = 0L

/** So füllt der Server einen fehlenden Betreff, in jeder Sprache. Die App sagt es auf Deutsch. */
private const val NO_SUBJECT = "(no subject)"

fun WireAccount.toEntity(position: Int, old: AccountEntity?) = AccountEntity(
    id = id,
    name = label.ifBlank { email },
    address = email,
    color = color.removePrefix("#").toLongOrNull(16)?.let { (it or 0xFF000000).toInt() } ?: DEFAULT_COLOR,
    position = position,
    // Wie isLabelOverlapProne in server/scope.js.
    kind = if (type == "imap" && imap?.host.orEmpty().lowercase().let { it == "gmail.com" || it.endsWith(".gmail.com") }) AccountKind.GMAIL else type,
    boxes = ServerJson.encodeToString(
        BOXES,
        mapOf(
            FolderRole.SENT to sentFolder, FolderRole.DRAFTS to draftsFolder, FolderRole.TRASH to trashFolder,
            FolderRole.SPAM to junkFolder, FolderRole.ARCHIVE to archiveFolder,
        ),
    ),
    disabled = disabled,
).let { if (old == null) it else it.copy(offlineScope = old.offlineScope) }

fun WireFolder.toEntity(accountId: String) = FolderEntity(
    accountId = accountId,
    path = path,
    name = folderName(path, name, specialUse),
    parentPath = parent,
    role = null,
    specialUse = specialUse,
    hidden = hidden,
    system = system,
    countsUnread = countsUnread,
    sortRank = order,
    uidValidity = uidv,
    total = total,
    unread = unseen,
    rows = rows,
    archiveKnown = archiveKnown,
)

fun WireRow.toMail() = RemoteMail(
    folderPath = folder,
    uid = uid.content,
    messageId = messageId,
    threadId = threadId,
    subject = subject?.takeIf { it != NO_SUBJECT }.orEmpty(),
    subjectOriginal = subjectOriginal,
    fromName = from?.name.orEmpty(),
    fromAddress = from?.address.orEmpty(),
    recipients = ServerJson.encodeToString(PEOPLE, to.orEmpty()),
    date = date?.let(::parseDate) ?: NO_DATE,
    size = size ?: 0,
    seen = seen,
    flagged = flagged,
    answered = answered,
    forwarded = forwarded,
    draft = draft,
    deleted = deleted,
    attachmentNames = listOfNotNull(attachmentNames?.trim()?.ifEmpty { null }),
    attachmentCount = if (hasAttachment) 1 else 0,
    namesKnown = attachmentNames != null || !hasAttachment,
    preview = preview.orEmpty(),
    labels = labels,
)

fun ChangesPage.toBatch(accountId: String) = ChangeBatch(
    renamed = renamed.map { RenamedFolder(it.from, it.to) },
    reset = reset,
    removed = removed.map { RemovedMail(it.folder, it.uid.content) },
    mails = rows.map { it.toMail() },
    folders = folders.map { it.toEntity(accountId) },
    foldersGone = foldersGone,
    cursor = cursor,
    // Auf den Seiten davor weiß man es noch nicht. Was dort fehlt, holt die letzte nach.
    ready = ready ?: true,
)

fun parsePeople(json: String): List<WirePerson> = runCatching { ServerJson.decodeFromString(PEOPLE, json) }.getOrDefault(emptyList())

/** Namen und Adressen als Text, für das Suchverzeichnis. */
fun namesOf(json: String): String = if (json.length < 3) "" else parsePeople(json).joinToString(" ") { "${it.name.orEmpty()} ${it.address.orEmpty()}" }

fun parseDate(iso: String): Long? = try {
    Instant.parse(iso).toEpochMilli()
} catch (_: DateTimeParseException) {
    null
}

/**
 * Welcher Ordner Archiv, Gesendet usw. ist. Wie refileFolderFor im Server: Es gilt die
 * Einstellung des Kontos. Nennt sie einen Ordner, den es nicht gibt, gilt der, den der
 * Mailserver dafür hält. Eine leere Einstellung heißt bei Archiv und Spam: keiner.
 */
fun assignRoles(boxesJson: String, folders: Collection<FolderEntity>): Map<String, String> {
    val boxes = runCatching { ServerJson.decodeFromString(BOXES, boxesJson) }.getOrDefault(emptyMap())
    val roles = HashMap<String, String>()
    for (folder in folders) {
        if (folder.path.equals("INBOX", ignoreCase = true)) roles[folder.path] = FolderRole.INBOX
    }
    for ((role, use) in SPECIAL_USE) {
        val named = boxes[role]
        if (named == "" && role in SWITCHABLE) continue
        val path = folders.firstOrNull { it.path == named }?.path ?: folders.firstOrNull { it.specialUse == use }?.path ?: continue
        roles.putIfAbsent(path, role)
    }
    return roles
}

/** Der Ordner zu einem Gmail-Label. Eigene heißen genau wie ihr Ordner. Von Gmails Labels zählt nur
 *  „Wichtig“: Posteingang, Gesendet und Entwürfe haben eigene Zeilen, „Markiert“ folgt dem Stern. */
fun folderOfLabel(label: String, folders: Map<String, FolderEntity>): FolderEntity? =
    if (label == "\\Important") folders.values.firstOrNull { it.specialUse == label } else folders[label]

/** Wie folderLabel im Web: Der Posteingang und englische Standardnamen werden übersetzt, eigene Namen bleiben. */
fun folderName(path: String, name: String, specialUse: String?): String {
    if (path.equals("INBOX", ignoreCase = true)) return "Posteingang"
    val (german, default) = DEFAULT_NAMES[specialUse] ?: return name.ifBlank { path }
    return if (default.matches(name)) german else name.ifBlank { path }
}

private val SPECIAL_USE = listOf(
    FolderRole.SENT to "\\Sent", FolderRole.DRAFTS to "\\Drafts", FolderRole.TRASH to "\\Trash", FolderRole.SPAM to "\\Junk",
    FolderRole.ARCHIVE to "\\Archive", FolderRole.ALL to "\\All", FolderRole.FLAGGED to "\\Flagged", FolderRole.IMPORTANT to "\\Important",
)
private val SWITCHABLE = setOf(FolderRole.SPAM, FolderRole.ARCHIVE)

private val DEFAULT_NAMES = mapOf(
    "\\Drafts" to ("Entwürfe" to Regex("drafts?", RegexOption.IGNORE_CASE)),
    "\\Sent" to ("Gesendet" to Regex("sent( (items|mail|messages))?", RegexOption.IGNORE_CASE)),
    "\\Junk" to ("Spam" to Regex("spam|junk|junk e-?mail|bulk mail", RegexOption.IGNORE_CASE)),
    "\\Trash" to ("Papierkorb" to Regex("trash|bin|deleted( (items|messages))?", RegexOption.IGNORE_CASE)),
    "\\Archive" to ("Archiv" to Regex("archives?", RegexOption.IGNORE_CASE)),
)

private const val DEFAULT_COLOR = 0xFF0B57D0.toInt()
