package com.hmelj.app.ui.mail

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Color
import android.net.Uri
import android.view.ContextThemeWrapper
import android.view.MotionEvent
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewFeature
import com.hmelj.app.data.mail.ImagePermission
import java.io.InputStream

/** Ein eingebettetes Bild der gezeigten Mail. [open] darf dauern und mit IOException scheitern. */
class InlineImage(val mimeType: String, val open: () -> InputStream)

/**
 * Zeigt den Inhalt einer Mail, sonst nichts: kein JavaScript, keine Cookies, kein Zugriff
 * auf Dateien, keine eigene Navigation. Ins Netz geht sie nie selbst: Erlaubte Bilder holt
 * [remoteImage], alles andere ist gesperrt.
 *
 * @param original Hell wie vom Absender gedacht, auch wenn das Handy dunkel ist.
 */
@SuppressLint("ViewConstructor")
class MailWebView(
    context: Context,
    private val onLink: (Uri) -> Unit,
    private val inlineImage: (contentId: String) -> InlineImage?,
    private val remoteImage: (address: String, images: ImagePermission) -> InputStream,
    /** Der Prozess der Webansicht ist weg (Speicher knapp). Die Ansicht muss neu entstehen. */
    private val onGone: () -> Unit,
    original: Boolean = false,
) : WebView(if (original) ContextThemeWrapper(context, android.R.style.Theme_Material_Light_NoActionBar) else context) {

    private var painted: () -> Unit = {}

    @Volatile
    private var images = ImagePermission.NONE

    init {
        layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        setBackgroundColor(if (original) Color.WHITE else Color.TRANSPARENT)
        isVerticalScrollBarEnabled = false
        settings.apply {
            javaScriptEnabled = false
            domStorageEnabled = false
            allowFileAccess = false
            allowContentAccess = false
            setGeolocationEnabled(false)
            setSupportMultipleWindows(false)
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            cacheMode = WebSettings.LOAD_NO_CACHE
            // Zu breite Mails verkleinert darstellen, vergrößern geht mit zwei Fingern.
            useWideViewPort = true
            loadWithOverviewMode = true
            builtInZoomControls = true
            displayZoomControls = false
        }
        // Im dunklen Theme dunkelt Android helle Mails selbst ab (Theme.Hmelj, isLightTheme).
        if (WebViewFeature.isFeatureSupported(WebViewFeature.ALGORITHMIC_DARKENING)) {
            WebSettingsCompat.setAlgorithmicDarkeningAllowed(settings, !original)
        }
        CookieManager.getInstance().setAcceptCookie(false)
        webViewClient = Client()
    }

    fun show(html: String, style: MailStyle, images: ImagePermission, openQuotes: Boolean = false) =
        showDocument(MailDocument.build(html, style, images, openQuotes), images)

    /** Für Tests ohne die Reinigung in [MailDocument], damit jede Schutzlage für sich geprüft ist. */
    internal fun showDocument(document: String, images: ImagePermission, onPainted: () -> Unit = {}) {
        this.images = images
        painted = onPainted
        // Ohne Basisadresse hat das Dokument keine Herkunft und kann auf nichts zugreifen.
        loadDataWithBaseURL(null, document, "text/html", "utf-8", null)
    }

    /** Zwei Finger vergrößern die Mail. Sonst nähme die Seite darum herum die Bewegung als Rollen. */
    @SuppressLint("ClickableViewAccessibility")
    override fun onTouchEvent(event: MotionEvent): Boolean {
        if (event.pointerCount > 1) parent?.requestDisallowInterceptTouchEvent(true)
        return super.onTouchEvent(event)
    }

    private inner class Client : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            // Nur auf Antippen, nie von selbst (Weiterleitung in der Mail).
            if (request.hasGesture() && request.url.scheme in OPENABLE) onLink(request.url)
            return true
        }

        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
            val url = request.url
            if (url.scheme == "data") return null
            val address = url.toString()
            if (address.startsWith(MailDocument.INLINE_BASE)) {
                val image = url.path?.removePrefix("/")?.let(inlineImage) ?: return blocked()
                return WebResourceResponse(image.mimeType, null, LateStream(image.open))
            }
            val isImage = request.requestHeaders["Accept"]?.startsWith("image/") == true
            val allowed = images
            if (!isImage || request.isForMainFrame || request.method != "GET" || url.scheme !in WEB || !allowed.allows(url.host.orEmpty())) return blocked()
            // Nur SVG erkennt die Webansicht nicht am Inhalt.
            val type = if (url.path.orEmpty().endsWith(".svg", ignoreCase = true)) "image/svg+xml" else "image/png"
            return WebResourceResponse(type, null, LateStream { remoteImage(address, allowed) })
        }

        override fun onPageCommitVisible(view: WebView, url: String) = painted()

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            onGone()
            return true
        }

        private fun blocked() = WebResourceResponse("text/plain", "utf-8", 403, "Blocked", emptyMap(), ByteArray(0).inputStream())
    }

    /** Öffnet erst beim Lesen: Die Webansicht fragt ihre Bilder nacheinander ab, liest sie aber gleichzeitig. */
    private class LateStream(open: () -> InputStream) : InputStream() {
        private val source = lazy(open)

        override fun read(): Int = source.value.read()

        override fun read(target: ByteArray, offset: Int, length: Int): Int = source.value.read(target, offset, length)

        override fun close() {
            if (source.isInitialized()) source.value.close()
        }
    }

    private companion object {
        val WEB = setOf("http", "https")
        val OPENABLE = WEB + setOf("mailto", "tel")
    }
}
