package com.hmelj.app

import android.webkit.WebSettings
import androidx.webkit.WebSettingsCompat
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements

/** Robolectric hat keine echte Webansicht. Alles außer dem Abdunkeln kommt mit seiner leeren zurecht. */
@Implements(WebSettingsCompat::class)
class PlainWebSettings {
    companion object {
        /** Ob die zuletzt gezeigte Mail abgedunkelt werden durfte. */
        var darkened: Boolean? = null

        @JvmStatic
        @Implementation
        fun setAlgorithmicDarkeningAllowed(settings: WebSettings, allow: Boolean) {
            darkened = allow
        }
    }
}
