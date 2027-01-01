package com.hmelj.app.ui.search

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.hmelj.app.R
import com.hmelj.app.data.mail.MailRow
import com.hmelj.app.data.search.ServerFindings
import com.hmelj.app.ui.components.TextAction
import com.hmelj.app.ui.settings.number
import com.hmelj.app.ui.theme.tabular

/** Das Ende der Treffer: auf dem Server weitersuchen, und was er dazu gefunden hat. */
internal fun LazyListScope.serverPart(findings: ServerFindings?, hits: List<MailRow>, missing: Int, viewModel: SearchViewModel, row: @Composable (MailRow) -> Unit) {
    if (findings == null || findings.state != ServerFindings.State.DONE) item(key = "linie") { HorizontalDivider(Modifier.padding(horizontal = 20.dp, vertical = 6.dp), color = MaterialTheme.colorScheme.outlineVariant) }
    if (findings == null) {
        item(key = "server") { SearchOn("Auf dem Server weitersuchen", if (missing == 1) "1 Mail ist noch nicht auf dem Handy" else "${number(missing)} Mails sind noch nicht auf dem Handy", viewModel::searchOnServer) }
        return
    }
    item(key = "serverkopf") {
        Text(
            when {
                hits.isNotEmpty() -> "${number(hits.size)} weitere auf dem Server"
                findings.state == ServerFindings.State.DONE -> "Auf dem Server ist nicht mehr zu finden"
                else -> "Auf dem Server"
            },
            Modifier.padding(start = 20.dp, top = 14.dp, end = 20.dp, bottom = 6.dp).semantics { heading(); liveRegion = LiveRegionMode.Polite },
            style = MaterialTheme.typography.labelMedium.tabular(), color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
    items(hits, key = { "s${it.id}" }) { row(it) }
    item(key = "serverstand") { State(findings, viewModel) }
}

@Composable
private fun SearchOn(title: String, detail: String, onClick: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Row(
        Modifier.fillMaxWidth().clickable(role = Role.Button, onClick = onClick).heightIn(min = 60.dp).padding(horizontal = 20.dp, vertical = 10.dp),
        horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(painterResource(R.drawable.ic_cloud), contentDescription = null, Modifier.size(22.dp), tint = colors.onSurfaceVariant)
        Column {
            Text(title, style = MaterialTheme.typography.bodyLarge, color = colors.onPrimaryContainer)
            Text(detail, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
        }
    }
}

@Composable
private fun State(findings: ServerFindings, viewModel: SearchViewModel) {
    val colors = MaterialTheme.colorScheme
    when (findings.state) {
        ServerFindings.State.RUNNING -> Row(Modifier.fillMaxWidth().heightIn(min = 60.dp).padding(start = 20.dp, end = 8.dp), horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically) {
            CircularProgressIndicator(Modifier.size(20.dp), color = colors.onSurfaceVariant, strokeWidth = 2.dp)
            Text(
                if (findings.folders == 0) "Sucht auf dem Server …" else "Ordner ${number(findings.searched)} von ${number(findings.folders)} durchsucht",
                Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium.tabular(), color = colors.onSurfaceVariant,
            )
            TextAction("Abbrechen", viewModel::stopServer)
        }
        ServerFindings.State.OFFLINE -> SearchOn("Noch einmal versuchen", "Der Server ist nicht erreichbar", viewModel::searchOnServer)
        ServerFindings.State.SIGNED_OUT -> Note("Melde dich neu an, dann geht die Suche auf dem Server wieder.")
        ServerFindings.State.FAILED -> SearchOn("Noch einmal versuchen", "Die Suche auf dem Server hat nicht geklappt", viewModel::searchOnServer)
        ServerFindings.State.DONE -> {
            val notes = listOfNotNull(
                when (findings.unknown) {
                    0 -> null
                    1 -> "1 weiteren Treffer hat die App noch nicht in ihrer Liste."
                    else -> "${number(findings.unknown)} weitere Treffer hat die App noch nicht in ihrer Liste."
                },
                "Es gibt noch mehr Treffer. Ein genauerer Suchtext zeigt sie.".takeIf { findings.more },
                findings.silent.takeIf { it.isNotEmpty() }?.let { "Nicht durchsucht: ${it.joinToString(", ")}" },
            )
            if (notes.isNotEmpty()) Note(notes.joinToString("\n"))
        }
    }
}

@Composable
private fun Note(text: String) = Text(text, Modifier.padding(horizontal = 20.dp, vertical = 12.dp), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
