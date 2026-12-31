package com.hmelj.app.beispiel

import android.os.Bundle
import android.util.TypedValue
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.res.ResourcesCompat
import com.hmelj.app.R
import com.hmelj.app.ui.components.IconAction
import com.hmelj.app.ui.editor.Block
import com.hmelj.app.ui.editor.BlockMark
import com.hmelj.app.ui.editor.ComposeHtml
import com.hmelj.app.ui.editor.Inline
import com.hmelj.app.ui.editor.RichEditText
import com.hmelj.app.ui.editor.RichHtml
import com.hmelj.app.data.mail.ImagePermission
import com.hmelj.app.ui.mail.MailBody
import com.hmelj.app.ui.theme.HmeljTheme

/** Probe A: der Editor allein, darunter Signatur und Zitat als unveränderte Blöcke und das entstehende HTML. */
class EditorProbeActivity : ComponentActivity() {
    lateinit var editor: RichEditText

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent {
            HmeljTheme {
                val colors = MaterialTheme.colorScheme
                val parts = ComposeHtml.split(SAMPLE)
                var html by rememberSaveable { mutableStateOf(parts.body) }
                var active by rememberSaveable { mutableStateOf("") }
                Column(Modifier.fillMaxSize().background(colors.surfaceContainerLow).safeDrawingPadding().imePadding()) {
                    Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 12.dp)) {
                        AndroidView(
                            modifier = Modifier.fillMaxWidth(),
                            factory = { context ->
                                val look = BlockMark.Look(
                                    colors.primary.toArgb(), colors.onSurfaceVariant.toArgb(), colors.outlineVariant.toArgb(), resources.displayMetrics.density,
                                )
                                RichEditText(context, look).apply {
                                    typeface = ResourcesCompat.getFont(context, R.font.instrument_sans)
                                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
                                    setLineSpacing(0f, 1.2f)
                                    setTextColor(colors.onSurface.toArgb())
                                    contentDescription = "Text der Mail"
                                    content = RichHtml.read(html)
                                    onContentChange = { html = RichHtml.write(content) }
                                    onActiveChange = { active = "${it.block} ${it.styles.joinToString(" ")}" }
                                    editor = this
                                }
                            },
                        )
                        parts.signature?.let { MailBody(it, ImagePermission.NONE) }
                        parts.quote?.let { MailBody(it, ImagePermission.NONE) }
                        HorizontalDivider(Modifier.padding(vertical = 12.dp), color = colors.outlineVariant)
                        Text(active, style = MaterialTheme.typography.labelSmall, color = colors.onSurfaceVariant)
                        Text(html, style = MaterialTheme.typography.labelSmall, color = colors.onSurfaceVariant)
                    }
                    HorizontalDivider(color = colors.outlineVariant)
                    Row(Modifier.horizontalScroll(rememberScrollState())) {
                        for ((label, style) in listOf("Fett" to Inline.BOLD, "Kursiv" to Inline.ITALIC, "Unterstrichen" to Inline.UNDERLINE)) {
                            TextButton(onClick = { editor.toggle(style) }) { Text(label, color = colors.onSurface) }
                        }
                        IconAction(R.drawable.ic_list_bullet, "Liste", { editor.toggle(Block.BULLET) })
                        IconAction(R.drawable.ic_list_numbered, "Nummerierte Liste", { editor.toggle(Block.NUMBER) })
                        IconAction(R.drawable.ic_quote, "Zitat", { editor.toggle(Block.QUOTE) })
                        IconAction(R.drawable.ic_link, "Link", { editor.setLink("https://post.example") })
                    }
                }
            }
        }
    }

    private companion object {
        const val SAMPLE = "<div class=\"compose-body\"><div>Hallo Nora,</div><div><br></div><div>ich bringe <b>zwei</b> Dinge mit:</div>" +
            "<ul><li>Zwetschgenkuchen</li><li>Brot vom <a href=\"https://baecker.example\">Bäcker</a></li></ul></div>" +
            "<div class=\"signature-wrap\"><br><div class=\"signature\">-- <br><table><tr><td style=\"color:#c8102e\"><b>Jonas Falk</b></td>" +
            "<td style=\"padding-left:12px\">Wehrgasse 12</td></tr></table></div></div>" +
            "<div class=\"quoted-block\">Nora Stein schrieb:<blockquote style=\"border-left:2px solid #8ab4f8\"><font color=\"#1f497d\" face=\"Georgia\">" +
            "Ich mache Kartoffelsalat. <u>Was fehlt noch?</u></font></blockquote></div>"
    }
}
