package com.hmelj.app.data.net

import okio.BufferedSource

/** Liest `text/event-stream`: Zeilen `event:` und `data:`, eine leere Zeile schließt ein Ereignis ab. */
class EventReader(private val source: BufferedSource) {
    /** Kehrt zurück, wenn der Server die Verbindung beendet. */
    fun forEach(handle: (event: String, data: String) -> Unit) {
        var event = "message"
        val data = StringBuilder()
        while (true) {
            val line = source.readUtf8Line() ?: return
            when {
                line.isEmpty() -> {
                    if (data.isNotEmpty()) handle(event, data.toString())
                    event = "message"
                    data.clear()
                }
                line.startsWith("event:") -> event = line.substring(6).trim()
                line.startsWith("data:") -> data.append(if (data.isEmpty()) "" else "\n").append(line.substring(5).removePrefix(" "))
                // Kommentare (Lebenszeichen), `id:` und Unbekanntes überspringen.
            }
        }
    }
}
