package com.hmelj.app.ui.mail

import android.net.Uri
import android.webkit.WebView
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import com.hmelj.app.HmeljApplication
import com.hmelj.app.data.mail.ImagePermission
import com.hmelj.app.data.session.DevicePrefs
import com.hmelj.app.ui.theme.HmeljTheme
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

/** Wie der Text einer Mail gezeigt wird. */
data class BodyView(
    /** Eine aus [DevicePrefs.TEXT_SIZES]. */
    val textSize: Int = DevicePrefs.NORMAL_TEXT,
    /** Hell wie vom Absender gedacht, auch wenn das Handy dunkel ist. */
    val original: Boolean = false,
    val openQuotes: Boolean = false,
)

/** Der Text der Mail in der abgeschotteten Webansicht. */
@Composable
fun MailBody(
    html: String, images: ImagePermission, modifier: Modifier = Modifier, view: BodyView = BodyView(), inlineImage: (String) -> InlineImage? = { null },
    onLink: (Uri) -> Unit = {},
    /** Die Webansicht dazu, null sobald es sie nicht mehr gibt. */
    onView: (MailWebView?) -> Unit = {},
) {
    if (view.original) {
        HmeljTheme(dark = false) {
            Body(html, images, modifier.clip(MaterialTheme.shapes.small).background(MaterialTheme.colorScheme.surfaceContainerLow).padding(12.dp), view, inlineImage, onLink, onView)
        }
    } else {
        Body(html, images, modifier, view, inlineImage, onLink, onView)
    }
}

private class Page(val document: String, val images: ImagePermission) {
    val painted = CompletableDeferred<Unit>()
}

@Composable
private fun Body(
    html: String, images: ImagePermission, modifier: Modifier, view: BodyView, inlineImage: (String) -> InlineImage?, onLink: (Uri) -> Unit, onView: (MailWebView?) -> Unit,
) {
    val remote = (LocalContext.current.applicationContext as HmeljApplication).remoteImages
    val colors = MaterialTheme.colorScheme
    val style = remember(colors) { MailStyle(colors.onSurface.css(), colors.onSurfaceVariant.css(), colors.primary.css(), colors.outlineVariant.css(), colors.surfaceContainerHighest.css()) }
    val zoom = (100 * LocalDensity.current.fontScale * view.textSize / DevicePrefs.NORMAL_TEXT).toInt()
    // Alles, was mit der Länge der Mail wächst, läuft neben der Oberfläche.
    val page by produceState<Page?>(null, html, style, images, view.openQuotes) {
        // Eine sehr lange Mail zeigt sofort ihren Anfang. Das Ganze folgt erst, wenn der zu sehen ist, sonst käme es ihm zuvor.
        if (value == null && html.length > LONG) {
            val start = Page(withContext(Dispatchers.Default) { MailDocument.build(MailDocument.beginning(html), style, images) }, images)
            value = start
            withTimeoutOrNull(PAINT_MS) { start.painted.await() }
        }
        value = Page(withContext(Dispatchers.Default) { MailDocument.build(html, style, images, view.openQuotes) }, images)
    }
    val shown = page ?: return Box(modifier.fillMaxWidth())
    val link by rememberUpdatedState(onLink)
    val report by rememberUpdatedState(onView)
    var generation by remember { mutableIntStateOf(0) }
    key(generation, view.original) {
        AndroidView(
            // Die Webansicht malt den Hintergrund einer Mail sonst über Betreff und Rand hinaus.
            modifier = modifier.fillMaxWidth().clipToBounds(),
            factory = { context ->
                MailWebView(context, { link(it) }, inlineImage, remote::open, onGone = { generation++ }, original = view.original).also { report(it) }
            },
            update = { web ->
                web.settings.textZoom = zoom
                if (web.tag !== shown) {
                    web.tag = shown
                    web.showDocument(shown.document, shown.images) { shown.painted.complete(Unit) }
                }
            },
            onRelease = { web: WebView ->
                report(null)
                web.destroy()
            },
        )
    }
}

private fun Color.css() = "#%06X".format(toArgb() and 0xFFFFFF)

/** Ab so vielen Zeichen dauert das Ganze spürbar. */
private const val LONG = 200_000
private const val PAINT_MS = 3_000L
