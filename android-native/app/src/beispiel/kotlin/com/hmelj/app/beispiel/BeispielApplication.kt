package com.hmelj.app.beispiel

import com.hmelj.app.HmeljApplication
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch

class BeispielApplication : HmeljApplication() {
    override fun onCreate() {
        super.onCreate()
        CoroutineScope(Dispatchers.IO).launch { BeispielDaten(this@BeispielApplication).fillIfEmpty() }
    }
}
