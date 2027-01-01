package com.hmelj.app.ui.list

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.hmelj.app.data.compose.PlainBody
import com.hmelj.app.data.compose.Recipients
import com.hmelj.app.data.compose.dirty
import com.hmelj.app.data.db.DraftEntity
import com.hmelj.app.ui.compose.subjectOf
import com.hmelj.app.ui.compose.toLine
import com.hmelj.app.ui.compose.troubleOf
import com.hmelj.app.ui.components.PersonAvatar
import com.hmelj.app.ui.theme.tabular
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** Ein Entwurf, der in dieser Fassung nur auf dem Handy liegt. Sieht aus wie die Zeilen vom Server. */
@Composable
fun LocalDraftRow(draft: DraftEntity, dates: MailDates, first: Boolean, /** Sein Konto gibt es nicht mehr. */ orphan: Boolean = false, onOpen: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val type = MaterialTheme.typography
    val person = Recipients.parse(draft.recipientsTo).firstOrNull()
    val preview by produceState("", draft.bodyHtml) { value = withContext(Dispatchers.Default) { PlainBody.of(draft.bodyHtml).replace('\n', ' ').trim().take(160) } }
    Row(
        Modifier.background(colors.background).clip(if (first) RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp) else RoundedCornerShape(0.dp)).background(colors.surfaceContainerLow).fillMaxWidth()
            .clickable(role = Role.Button, onClickLabel = "Weiterschreiben", onClick = onOpen).heightIn(min = 80.dp).padding(start = 22.dp, top = 10.dp, end = 16.dp, bottom = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        PersonAvatar(person?.name.orEmpty(), person?.address.orEmpty(), Modifier.padding(top = 2.dp).clearAndSetSemantics { })
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(toLine(draft.recipientsTo), Modifier.weight(1f), style = type.titleMedium, color = colors.onSurface, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(dates.time(draft.updatedAt), style = type.labelSmall.tabular(), color = colors.onSurfaceVariant)
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(subjectOf(draft.subject), Modifier.weight(1f), style = type.bodyMedium, color = if (draft.subject.isBlank()) colors.onSurfaceVariant else colors.onSurface, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text("Entwurf", style = type.labelSmall, color = colors.error)
            }
            if (orphan) Text("Sein Konto gibt es hier nicht mehr. Wähle beim Weiterschreiben einen Absender.", style = type.bodySmall, color = colors.error)
            else troubleOf(draft)?.let { Text(it, style = type.bodySmall, color = colors.error, maxLines = 2, overflow = TextOverflow.Ellipsis) }
            Text(if (draft.dirty) "Nur auf dem Handy" + if (preview.isEmpty()) "" else " · $preview" else preview, style = type.bodySmall, color = colors.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}
