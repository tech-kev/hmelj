package com.hmelj.app.ui.mail

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Color
import android.net.Uri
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
import java.io.InputStream

/** Ein eingebettetes Bild der gezeigten Mail. */
class InlineImage(val mimeType: String, val open: () -> InputStream)

/**
 * Zeigt den Inhalt einer Mail, sonst nichts: kein JavaScript, keine Cookies, kein Zugriff
 * auf Dateien, keine eigene Navigation. Ins Netz geht sie nur für Bilder, und nur mit
 * [allowImages].
 */
@SuppressLint("ViewConstructor")
class MailWebView(
    context: Context,
    private val onLink: (Uri) -> Unit,
    private val inlineImage: (contentId: String) -> InlineImage?,
    /** Der Prozess der Webansicht ist weg (Speicher knapp). Die Ansicht muss neu entstehen. */
    private val onGone: () -> Unit,
) : WebView(context) {

    @Volatile
    private var allowImages = false

    init {
        layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        setBackgroundColor(Color.TRANSPARENT)
        isVerticalScrollBarEnabled = false
        settings.apply {
            javaScriptEnabled = false
            domStorageEnabled = false
            allowFileAccess = false
            allowContentAccess = false
            setGeolocationEnabled(false)
            setSupportMultipleWindows(false)
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            cacheMode = WebSettings.LOAD_DEFAULT
            // Zu breite Mails verkleinert darstellen, vergrößern geht mit zwei Fingern.
            useWideViewPort = true
            loadWithOverviewMode = true
            builtInZoomControls = true
            displayZoomControls = false
        }
        // Im dunklen Theme dunkelt Android helle Mails selbst ab (Theme.Hmelj, isLightTheme).
        if (WebViewFeature.isFeatureSupported(WebViewFeature.ALGORITHMIC_DARKENING)) {
            WebSettingsCompat.setAlgorithmicDarkeningAllowed(settings, true)
        }
        // Sonst schickt Android bei jedem Bild den Paketnamen der App mit.
        if (WebViewFeature.isFeatureSupported(WebViewFeature.REQUESTED_WITH_HEADER_ALLOW_LIST)) {
            WebSettingsCompat.setRequestedWithHeaderOriginAllowList(settings, emptySet())
        }
        CookieManager.getInstance().setAcceptCookie(false)
        webViewClient = Client()
    }

    fun show(html: String, style: MailStyle, allowImages: Boolean) =
        showDocument(MailDocument.build(html, style, allowImages), allowImages)

    /** Für Tests ohne die Reinigung in [MailDocument], damit jede Schutzlage für sich geprüft ist. */
    internal fun showDocument(document: String, allowImages: Boolean) {
        this.allowImages = allowImages
        // Ohne Basisadresse hat das Dokument keine Herkunft und kann auf nichts zugreifen.
        loadDataWithBaseURL(null, document, "text/html", "utf-8", null)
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
            if (url.toString().startsWith(MailDocument.INLINE_BASE)) {
                val image = url.path?.removePrefix("/")?.let(inlineImage) ?: return blocked()
                return WebResourceResponse(image.mimeType, null, image.open())
            }
            val image = request.requestHeaders["Accept"]?.startsWith("image/") == true
            return if (allowImages && image && !request.isForMainFrame && request.method == "GET") null else blocked()
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            onGone()
            return true
        }

        private fun blocked() = WebResourceResponse("text/plain", "utf-8", 403, "Blocked", emptyMap(), ByteArray(0).inputStream())
    }

    private companion object {
        val OPENABLE = setOf("http", "https", "mailto", "tel")
    }
}
