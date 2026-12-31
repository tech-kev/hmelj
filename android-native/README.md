# hmelj für Android, nativ

Kotlin, Jetpack Compose, Room. Löst später die WebView-App unter `Android/` ab. Aussehen und Texte: `DESIGN.md` im Hauptordner.

## Aufbau

| Ordner unter `app/src/main/kotlin/com/hmelj/app` | Aufgabe |
|---|---|
| `data/db` | Datenmodell, Abfragen, Volltextsuche |
| `data/mail` | Zugang der Oberfläche zu den Mails. Kennt nur die Datenbank |
| `data/net` | Verbindung zum Server. Nur Anmeldung und Abgleich benutzen sie |
| `data/session` | Sitzung und Entscheidungen, die nur für dieses Handy gelten |
| `data/storage` | Anhänge, Speicherbedarf, Löschen beim Abmelden |
| `login` | Anmeldung mit Passwort, Code und SSO |
| `sync` | Abgleich mit dem Server, Laden der Texte und Anhänge |
| `ui` | Theme, Bausteine und Seiten |

Der Vertrag mit dem Server steht in `docs/` und `server/appSync.js` im Hauptordner. Der Abgleich merkt sich seinen Stand im selben Datenbankvorgang wie die Daten, ein Abbruch kostet deshalb nie mehr als eine Anfrage.

| Wer | Wann | Was |
|---|---|---|
| `LiveConnection` | App ist offen | hört auf `/api/device/stream` und gleicht das genannte Konto ab |
| `SyncWorker` | alle 30 Minuten | gleicht alle Konten ab, lädt neue Texte, räumt auf |
| `DownloadJobService` | nach Zustimmung, im WLAN | lädt alle Texte und die Anhänge der letzten 30 Tage |

## Bauen und testen

Braucht JDK 17 und das Android-SDK. Die Version kommt aus `package.json` im Hauptordner.

```
./gradlew testDebugUnitTest lintDebug
./gradlew assembleDebug                  # „hmelj Test“, com.hmelj.app.debug
./gradlew connectedDebugAndroidTest      # Editor und Mailansicht im Emulator
```

Ein Server mit erfundenen Postfächern, vom Emulator aus unter `http://127.0.0.1:4712` (Anmeldung `demo`, `demo-passwort`):

```
node --openssl-legacy-provider ../scripts/dev-mock-ui.mjs --port 4712     # --newsletters 60 --per 60 für ein volles Postfach
adb reverse tcp:4712 tcp:4712
HMELJ_TESTSERVER=http://127.0.0.1:4712 ./gradlew testDebugUnitTest        # nimmt den Abgleich gegen ihn dazu
```

Die Editor-Probe startet mit `adb shell am start -n com.hmelj.app.debug/com.hmelj.app.beispiel.EditorProbeActivity`.

## Messen

`./gradlew assembleMessung`, dann `ANDROID_SERIAL=<Gerät> scripts/messen.sh 200000`. Erzeugt die Mails beim ersten Lauf und misst Kaltstart, Blättern, Listen, Suche und Größe. Verglichen wird immer auf demselben Gerät.

Einige absichtlich schwierige Mails ohne Server zeigt dieselbe Version nach
`adb shell am start -n com.hmelj.app.messung/com.hmelj.app.beispiel.MessActivity --es was beispiel`, im Konto „Haus“ unter „Proben“.

## Symbole

`scripts/symbole.py` übersetzt `public/images/*.svg` in Vector Drawables.
