package com.hmelj.app.ui.list

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.hmelj.app.R
import com.hmelj.app.data.db.AccountEntity
import com.hmelj.app.data.mail.MailRow
import com.hmelj.app.data.mail.SearchMarks
import com.hmelj.app.data.net.WirePerson
import com.hmelj.app.sync.parsePeople
import com.hmelj.app.ui.components.PersonAvatar
import com.hmelj.app.ui.components.readableAccountColor
import com.hmelj.app.ui.theme.HmeljTheme
import com.hmelj.app.ui.theme.tabular

/** Was eine Zeile in der Suche zusätzlich zeigt. */
class RowHit(
    val marks: SearchMarks,
    /** Die Fundstelle im Text. Ohne sie bleibt die Vorschau. */
    val snippet: String?,
    /** In welchem Ordner die Mail liegt. */
    val folder: String?,
)

/** Was sich mit einer Zeile außer Öffnen tun lässt. */
class RowGestures(
    val selected: Boolean,
    /** Gerade wird ausgewählt: Antippen wählt, statt zu öffnen. */
    val selecting: Boolean,
    val onSelect: () -> Unit,
    /** Was sonst nur über Wischen geht, für TalkBack und Schalterbedienung. */
    val others: List<Pair<String, () -> Unit>>,
)

/** Drei Zeilen je Mail: Absender, Betreff, Vorschau. [account] nur, wenn mehrere Konten gemischt sind. */
@Composable
fun MailRowView(
    row: MailRow, dates: MailDates, account: AccountEntity?, onClick: () -> Unit, onTick: (() -> Unit)? = null, showsRecipients: Boolean = false, hit: RowHit? = null,
    gestures: RowGestures? = null, ground: Color = Color.Transparent,
) {
    val colors = MaterialTheme.colorScheme
    val type = MaterialTheme.typography
    val weight = if (row.seen) FontWeight.Normal else FontWeight.Bold
    val dot = colors.primary
    // Bei großer Schrift bleibt neben dem Namen kein Platz für die Zeit.
    val timeBelow = LocalDensity.current.fontScale >= 1.3f
    val time = remember(row.date, dates) { dates.time(row.date) }
    // Bei Gesendetem steht dort, wo sonst der Absender steht, an wen sie ging.
    val people = remember(row.recipients, showsRecipients) { if (showsRecipients) parsePeople(row.recipients) else emptyList() }
    val title = if (showsRecipients) recipientLine(people) else row.sender
    val spoken = remember(row, dates, account, title, hit) { listOfNotNull(spokenRow(row, dates, account, title), hit?.folder?.let { "Ordner $it" }).joinToString(". ") }
    val mark = SpanStyle(background = HmeljTheme.colors.mark, color = colors.onSurface)
    val shown: (String, Boolean) -> AnnotatedString = { text, inside -> if (hit == null) AnnotatedString(text) else marked(text, hit.marks.find(text, inside), mark) }
    val haptic = LocalHapticFeedback.current
    val picked = gestures?.selected == true
    Row(Modifier.background(if (picked) colors.primaryContainer else ground).heightIn(min = 80.dp), verticalAlignment = Alignment.CenterVertically) {
        Row(
            Modifier.weight(1f)
                .then(
                    if (gestures == null) Modifier.clickable(role = Role.Button, onClickLabel = "Mail öffnen", onClick = onClick)
                    else Modifier.combinedClickable(
                        role = if (gestures.selecting) Role.Checkbox else Role.Button, onClickLabel = if (gestures.selecting) "Auswahl ändern" else "Mail öffnen", onLongClickLabel = "Auswählen",
                        onLongClick = {
                            if (!gestures.selecting) haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                            gestures.onSelect()
                        },
                        // Das Vibrieren gehört zum Beginn der Auswahl, nicht zu jedem langen Druck.
                        hapticFeedbackEnabled = false,
                        onClick = if (gestures.selecting) gestures.onSelect else onClick,
                    ),
                )
                .semantics(mergeDescendants = true) {
                    contentDescription = spoken
                    if (gestures == null) return@semantics
                    if (gestures.selecting) selected = gestures.selected
                    else customActions = gestures.others.map { (label, act) -> CustomAccessibilityAction(label) { act(); true } }
                }
                .drawBehind { if (!row.seen) drawCircle(dot, 4.dp.toPx(), Offset(10.dp.toPx(), 32.dp.toPx())) }
                .padding(start = 22.dp, top = 8.dp, end = if (onTick == null) 16.dp else 8.dp, bottom = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            val circle = Modifier.clearAndSetSemantics {}.padding(top = 2.dp).then(
                if (gestures == null) Modifier else Modifier.clip(CircleShape).clickable {
                    if (!gestures.selecting) haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                    gestures.onSelect()
                },
            )
            when {
                picked -> Box(circle.size(44.dp).background(colors.primary, CircleShape), contentAlignment = Alignment.Center) {
                    Icon(painterResource(R.drawable.ic_check), contentDescription = null, Modifier.size(24.dp), tint = colors.onPrimary)
                }
                showsRecipients -> PersonAvatar(people.firstOrNull()?.name.orEmpty(), people.firstOrNull()?.address.orEmpty(), circle)
                else -> PersonAvatar(row.fromName, row.fromAddress, circle)
            }
            Column(Modifier.weight(1f).clearAndSetSemantics {}, verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Line {
                    Row(Modifier.weight(1f), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            shown(title, true), Modifier.weight(1f, fill = false), style = type.titleMedium, fontWeight = weight, color = colors.onSurface,
                            maxLines = 1, overflow = TextOverflow.Ellipsis,
                        )
                        if (row.threadCount > 1) Text("${row.threadCount}", style = type.labelSmall.tabular(), color = colors.onSurfaceVariant)
                    }
                    if (!timeBelow) Text(time, style = type.labelSmall.tabular(), fontWeight = FontWeight.Normal, color = colors.onSurfaceVariant, maxLines = 1)
                }
                if (timeBelow) Text(time, style = type.labelSmall.tabular(), fontWeight = FontWeight.Normal, color = colors.onSurfaceVariant)
                Line {
                    val noSubject = row.subject.isBlank()
                    Text(
                        if (noSubject) AnnotatedString("Kein Betreff") else shown(row.subject, true), Modifier.weight(1f), style = type.bodyMedium, fontWeight = weight,
                        color = if (noSubject) colors.onSurfaceVariant else colors.onSurface, maxLines = 1, overflow = TextOverflow.Ellipsis,
                    )
                    if (row.draft) Text("Entwurf", style = type.labelSmall, fontWeight = FontWeight.SemiBold, color = colors.error)
                    if (row.flagged) Icon(painterResource(R.drawable.ic_star_filled), null, Modifier.size(16.dp), tint = HmeljTheme.colors.star)
                    if (row.attachmentCount > 0) Icon(painterResource(R.drawable.ic_attachment), null, Modifier.size(16.dp), tint = colors.onSurfaceVariant)
                }
                Line {
                    if (row.returnedAt != null) {
                        Text(dates.returned(row.returnedAt), style = type.labelSmall.tabular(), fontWeight = FontWeight.SemiBold, color = colors.onTertiaryContainer)
                    }
                    Text(shown(hit?.snippet ?: row.preview, false), Modifier.weight(1f), style = type.bodySmall, color = colors.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    if (!timeBelow) {
                        if (hit?.folder != null) FolderName(hit.folder, Modifier.widthIn(max = 120.dp))
                        if (account != null) AccountDot(account)
                    }
                }
                // Bei großer Schrift bliebe von beidem nur der Anfang.
                if (timeBelow) {
                    if (hit?.folder != null) FolderName(hit.folder)
                    if (account != null) AccountDot(account)
                }
            }
        }
        if (onTick != null) {
            Box(
                Modifier.padding(end = 10.dp).size(50.dp).clip(CircleShape).clickable(role = Role.Button, onClick = onTick)
                    .semantics { contentDescription = "Abhaken: ${row.subject}" }.padding(3.dp)
                    .border(1.5.dp, colors.onTertiaryContainer, CircleShape),
                contentAlignment = Alignment.Center,
            ) { Icon(painterResource(R.drawable.ic_check), contentDescription = null, Modifier.size(22.dp), tint = colors.onTertiaryContainer) }
        }
    }
}

private fun marked(text: String, places: List<IntRange>, style: SpanStyle): AnnotatedString =
    buildAnnotatedString {
        append(text)
        places.forEach { addStyle(style, it.first, it.last + 1) }
    }

@Composable
private fun FolderName(name: String, modifier: Modifier = Modifier) {
    Row(modifier, horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
        Icon(painterResource(R.drawable.ic_folder), contentDescription = null, Modifier.size(13.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
        Text(name, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
private fun AccountDot(account: AccountEntity) {
    val color = remember(account.color) { readableAccountColor(Color(account.color)) }
    Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(8.dp).background(color, RoundedCornerShape(3.dp)))
        Text(account.name, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1)
    }
}

@Composable
private fun Line(content: @Composable RowScope.() -> Unit) {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically, content = content)
}

fun recipientLine(people: List<WirePerson>): String =
    if (people.isEmpty()) "Noch kein Empfänger" else "an " + people.joinToString { it.name.orEmpty().ifBlank { it.address.orEmpty() } }

/** Was TalkBack zu einer Zeile sagt, als ein Satz nach dem anderen. */
fun spokenRow(row: MailRow, dates: MailDates, account: AccountEntity?, title: String = row.sender): String = listOfNotNull(
    "Ungelesen".takeIf { !row.seen },
    title,
    row.subject.ifBlank { "Kein Betreff" },
    "${row.threadCount} Mails".takeIf { row.threadCount > 1 },
    dates.spoken(row.date),
    row.returnedAt?.let(dates::returned),
    "Angefangener Entwurf".takeIf { row.draft },
    "Markiert".takeIf { row.flagged },
    "Mit Anhang".takeIf { row.attachmentCount > 0 },
    account?.let { "Konto ${it.name}" },
).joinToString(". ")
