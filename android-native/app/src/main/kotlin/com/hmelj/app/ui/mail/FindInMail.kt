package com.hmelj.app.ui.mail

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import com.hmelj.app.R
import com.hmelj.app.data.mail.ImagePermission
import com.hmelj.app.data.mail.MailRow
import com.hmelj.app.ui.components.IconAction
import com.hmelj.app.ui.theme.tabular

/** Suche im Text einer Mail. Zitate sind dabei offen, sonst gäbe es Treffer, die niemand sieht. */
@Composable
fun FindInMail(row: MailRow, page: MailPage, onClose: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val body by remember(row.id) { page.app.mails.body(row.id) }.collectAsLoaded()
    val field = rememberTextFieldState()
    val text = field.text.toString()
    var web by remember { mutableStateOf<MailWebView?>(null) }
    /** Der wievielte von wie vielen. */
    var hits by remember { mutableStateOf<Pair<Int, Int>?>(null) }
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { focus.requestFocus() }
    LaunchedEffect(web, text) {
        val view = web ?: return@LaunchedEffect
        view.setFindListener { active, count, done -> if (done) hits = if (text.isEmpty()) null else active to count }
        if (text.isEmpty()) {
            view.clearMatches()
            hits = null
        } else {
            view.findAllAsync(text)
        }
    }
    Column(
        Modifier.fillMaxSize().background(colors.surfaceContainerLow).windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal + WindowInsetsSides.Top)).imePadding(),
    ) {
        Row(Modifier.padding(horizontal = 6.dp).heightIn(min = 60.dp), verticalAlignment = Alignment.CenterVertically) {
            IconAction(R.drawable.ic_arrow_left, "Suche schließen", onClose)
            Box(Modifier.weight(1f).padding(horizontal = 6.dp)) {
                if (text.isEmpty()) Text("In der Mail suchen", style = MaterialTheme.typography.bodyLarge, color = colors.onSurfaceVariant)
                BasicTextField(
                    field, Modifier.focusRequester(focus).semantics { contentDescription = "In der Mail suchen" }, lineLimits = TextFieldLineLimits.SingleLine,
                    textStyle = MaterialTheme.typography.bodyLarge.copy(color = colors.onSurface), cursorBrush = SolidColor(colors.primary),
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search), onKeyboardAction = { web?.findNext(true) },
                )
            }
            hits?.let { (active, count) ->
                Text(
                    if (count == 0) "Kein Treffer" else "${active + 1} von $count", Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                    style = MaterialTheme.typography.bodySmall.tabular(), color = colors.onSurfaceVariant,
                )
            }
            IconAction(R.drawable.ic_chevron_up, "Voriger Treffer", { web?.findNext(false) })
            IconAction(R.drawable.ic_chevron_down, "Nächster Treffer", { web?.findNext(true) })
        }
        HorizontalDivider(color = colors.outlineVariant)
        body?.value?.let { html ->
            MailBody(
                html, ImagePermission.of(page.settings, row.fromAddress), Modifier.weight(1f).padding(start = 20.dp, top = 12.dp, end = 20.dp), 
                // Die Farben der Treffer gibt die Webansicht vor, lesbar sind sie nur auf hellem Grund.
                page.view.copy(openQuotes = true, original = true),
                inlineImage = { inlineImage(page.app, row.id, it) }, onLink = page.onLink, onView = { web = it },
            )
        }
    }
}
