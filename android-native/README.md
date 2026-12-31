# hmelj für Android, nativ

Kotlin, Jetpack Compose, Room. Löst später die WebView-App unter `Android/` ab. Aussehen und Texte: `DESIGN.md` im Hauptordner.

## Aufbau

| Ordner unter `app/src/main/kotlin/com/hmelj/app` | Aufgabe |
|---|---|
| `data/db` | Datenmodell, Abfragen, Volltextsuche |
| `data/mail` | Zugang der Oberfläche zu den Mails. Kennt nur die Datenbank |
| `data/net` | Verbindung zum Server. Nur der Abgleich benutzt sie |
| `sync` | Trägt Änderungen des Servers in die Datenbank ein |
| `ui` | Theme, Bausteine und Seiten |

## Bauen und testen

Braucht JDK 17 und das Android-SDK. Die Version kommt aus `package.json` im Hauptordner.

```
./gradlew testDebugUnitTest lintDebug
./gradlew assembleDebug                  # „hmelj Test“ mit erfundenen Mails, com.hmelj.app.debug
./gradlew connectedDebugAndroidTest      # Editor und Mailansicht im Emulator
```

Die Testversion zeigt unter „Haus › Proben“ absichtlich schwierige Mails.
Die Editor-Probe startet mit `adb shell am start -n com.hmelj.app.debug/com.hmelj.app.beispiel.EditorProbeActivity`.

## Messen

`./gradlew assembleMessung`, dann `ANDROID_SERIAL=<Gerät> scripts/messen.sh 200000`. Erzeugt die Mails beim ersten Lauf und misst Kaltstart, Blättern, Listen, Suche und Größe. Verglichen wird immer auf demselben Gerät.

## Symbole

`scripts/symbole.py` übersetzt `public/images/*.svg` in Vector Drawables.
