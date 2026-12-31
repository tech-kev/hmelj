package com.hmelj.app.ui.mail

import com.hmelj.app.data.mail.ImagePermission
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.util.concurrent.TimeUnit
import okhttp3.Cache
import okhttp3.CacheControl
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response

/**
 * Lädt freigegebene Bilder einer Mail selbst, statt es der Webansicht zu überlassen: Die
 * fragt bei einer Umleitung nicht mehr nach, und ein vertrauter Rechner könnte so an einen
 * fremden weiterreichen. Ohne Cookies, ohne Herkunft und ohne Hinweis auf das Handy.
 */
class RemoteImages(cacheDir: File) {
    private val http = OkHttpClient.Builder()
        .cache(Cache(File(cacheDir, "bilder"), 50L * 1024 * 1024))
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
        .callTimeout(60, TimeUnit.SECONDS)
        .followRedirects(false)
        .build()

    /** Wirft [IOException], wenn es kein Bild gibt oder [images] es nicht erlaubt. */
    @Throws(IOException::class)
    fun open(address: String, images: ImagePermission): InputStream {
        var url = address.toHttpUrlOrNull() ?: throw IOException("Keine Webadresse")
        repeat(MAX_REDIRECTS) {
            if (!images.allows(url.host)) throw IOException("Nicht erlaubt")
            val response = request(url)
            if (response.isRedirect) {
                val next = response.header("Location")?.let(url::resolve)
                response.close()
                url = next ?: throw IOException("Umleitung ohne Ziel")
            } else if (response.isSuccessful) {
                return response.body.byteStream()
            } else {
                response.close()
                throw IOException("Antwort ${response.code}")
            }
        }
        throw IOException("Zu viele Umleitungen")
    }

    private fun request(url: HttpUrl): Response {
        val request = Request.Builder().url(url).header("Accept", "image/*").header("User-Agent", "Mozilla/5.0").build()
        return try {
            http.newCall(request).execute()
        } catch (e: IOException) {
            // Ohne Netz gilt, was schon einmal da war, auch wenn es sonst noch einmal geprüft würde.
            val stored = http.newCall(request.newBuilder().cacheControl(CacheControl.FORCE_CACHE).build()).execute()
            if (stored.isSuccessful) stored else stored.use { throw e }
        }
    }

    private companion object {
        const val MAX_REDIRECTS = 6
    }
}
