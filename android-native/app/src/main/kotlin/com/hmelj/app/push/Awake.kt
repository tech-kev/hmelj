package com.hmelj.app.push

import android.os.PowerManager

/** Hält den Prozessor wach, solange etwas zu verarbeiten ist, und gibt ihn danach sofort frei. */
class Awake(private val lock: PowerManager.WakeLock) {
    private var busy = 0

    init {
        lock.setReferenceCounted(false)
    }

    /** Immer mit Frist: Eine vergessene Sperre leert den Akku. */
    @Synchronized
    fun begin() {
        busy++
        lock.acquire(LIMIT_MS)
    }

    @Synchronized
    fun end() {
        if (busy > 0) busy--
        if (busy == 0 && lock.isHeld) lock.release()
    }

    suspend fun <T> during(block: suspend () -> T): T {
        begin()
        return try {
            block()
        } finally {
            end()
        }
    }

    private companion object {
        const val LIMIT_MS = 20_000L
    }
}
