package com.hmelj.app.data.net

import okio.BufferedSource

/** Liest `text/event-stream`: Zeilen `event:`, `id:` und `data:`, eine leere Zeile schließt ein Ereignis ab. */
class EventReader(private val source: BufferedSource, private val onLine: () -> Unit = {}) {
    /** Kehrt zurück, wenn der Server die Verbindung beendet. `id` ist 0, wenn das Ereignis keine hat. */
    fun forEach(handle: (event: String, id: Long, data: String) -> Unit) {
        var event = "message"
        var id = 0L
        val data = StringBuilder()
        while (true) {
            val line = source.readUtf8Line() ?: return
            onLine()
            when {
                line.isEmpty() -> {
                    if (data.isNotEmpty()) handle(event, id, data.toString())
                    event = "message"
                    id = 0
                    data.clear()
                }
                line.startsWith("event:") -> event = line.substring(6).trim()
                line.startsWith("id:") -> id = line.substring(3).trim().toLongOrNull() ?: 0
                line.startsWith("data:") -> data.append(if (data.isEmpty()) "" else "\n").append(line.substring(5).removePrefix(" "))
                // Kommentare (Lebenszeichen) und Unbekanntes überspringen.
            }
        }
    }
}
