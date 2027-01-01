# hmelj für Android, nativ

Kotlin, Jetpack Compose, Room. Löst die WebView-App unter `Android/` ab. Aussehen und Texte: `DESIGN.md` im Hauptordner.

## Aufbau

| Ordner unter `app/src/main/kotlin/com/hmelj/app` | Aufgabe |
|---|---|
| `data/actions` | Was der Nutzer mit Mails tut: eintragen, zurücknehmen, Postausgang |
| `data/db` | Datenmodell, Abfragen, Volltextsuche |
| `data/mail` | Zugang der Oberfläche zu den Mails. Kennt nur die Datenbank |
| `data/net` | Verbindung zum Server. Nur Anmeldung und Abgleich benutzen sie |
| `data/session` | Sitzung und Entscheidungen, die nur für dieses Handy gelten |
| `data/storage` | Anhänge, Speicherbedarf, Löschen beim Abmelden, Umstieg von der alten App |
| `data/compose` | Schreiben: Entwürfe, Identität, Zitat, Nachfragen vor dem Senden |
| `login` | Anmeldung mit Passwort, Code und SSO |
| `sync` | Abgleich mit dem Server, Laden der Texte und Anhänge |
| `push` | Benachrichtigungen und der Dienst, der die Verbindung hält, wenn die App zu ist |
| `ui` | Theme, Bausteine und Seiten |

Der Vertrag mit dem Server steht in `docs/` und `server/appSync.js` im Hauptordner. Der Abgleich merkt sich seinen Stand im selben Datenbankvorgang wie die Daten, ein Abbruch kostet deshalb nie mehr als eine Anfrage.

| Wer | Wann | Was |
|---|---|---|
| `LiveConnection` | App ist offen oder `PushService` läuft | hört auf `/api/device/stream`, gleicht das genannte Konto ab und gibt Meldungen an `PushEvents` |
| `PushReceiver` | nach Neustart und Update, alle 15 Minuten | startet den Dienst und prüft, ob die Verbindung noch lebt |
| `PushWorker` | alle 15 Minuten | holt Meldungen ab, falls Android den Dienst nicht laufen lässt |
| `SyncWorker` | alle 30 Minuten | gleicht alle Konten ab, lädt neue Texte, räumt auf |
| `Outbox` | sofort nach jeder Aktion, solange der Prozess lebt | schickt den Ausgang an `POST /api/actions` |
| `OutboxWorker` | sobald es Netz gibt, auch bei beendeter App | schickt, was noch wartet |
| `MailSender` mit `MailWorker` | wie `Outbox` mit `OutboxWorker` | sendet, holt zurück, sichert Entwürfe |
| `DownloadJobService` | nach Zustimmung, im WLAN | lädt alle Texte und die Anhänge der letzten 30 Tage |

## Aktionen und Ausgang

`mail` und `mail_address` enthalten nur, was der Server sagt. Was der Nutzer tut, steht als Zeile in `outbox` und wirkt über `overlay` und `overlay_place` sofort in der Anzeige. Jede Aktion hat eine eigene Kennung und wird mit ihr wiederholt, bis der Server antwortet, deshalb geschieht nichts doppelt. Der Abgleich fasst offene Aktionen nicht an. Zurückgenommen wird, was noch nie unterwegs war, durch Entfernen, sonst durch eine eigene Aktion. `OutboxTest` prüft zufällige Folgen gegen den nachgestellten Server, gründlicher mit `HMELJ_ROUNDS=300`.

„Löschen“ geht immer als Verschieben in den Papierkorb hinaus, nie als `delete`. Gehört dazu „als gelesen markieren“, folgt eine eigene Aktion mit `aside`, deren Scheitern niemanden stört. Endgültig löscht nur `DELETE_FOR_GOOD`, und nur Mails, die der Nutzer in der Rückfrage gesehen hat und die noch genau dort liegen. Solange ein Ordner neu nummeriert wird, geht für ihn nichts hinaus.

Jedes Konto hat seine eigene Schlange. Lehnt der Mailserver eine Anmeldung ab, ruht nur dieses Konto (`LoginPauses`).

Wer sich ohne Netz abmeldet, verliert auf dem Handy trotzdem alles. Nur der Gerätezugang bleibt, bis `Goodbye` das Gerät am Server abgemeldet hat.

## Schreiben und Senden

Eine Mail liegt als Zeile in `draft` mit Text, Empfängern und Dateien auf dem Handy, bis der Mailserver sie angenommen hat. Der Zustand (`DraftState`) steht an der Zeile. Jeder Versuch trägt denselben `sendKey`, deshalb kommt sie auch nach verlorenen Antworten nur einmal an. `UNCLEAR` heißt: Der Mailserver hat nicht geantwortet. Dann entscheidet nur der Nutzer, ob sie noch einmal hinausgeht. Der eigene Text ist ein nativer Editor, Signatur und Zitat bleiben fertige Blöcke daneben und gehen Zeichen für Zeichen so hinaus.

`RealSendingTest` lässt das Senden an jeder Stelle abbrechen und zählt, was am nachgebauten Mailserver ankam:

```
node --openssl-legacy-provider test-server/senden.mjs 4720
HMELJ_SENDESERVER=http://127.0.0.1:4720 ./gradlew testDebugUnitTest --tests '*RealSendingTest'
curl -s http://127.0.0.1:4720/_pruefstand/ende
```

`WritingScreenTest` bedient die Oberfläche ohne Gerät und legt Bilder unter `app/build/ansichten` ab.

## Benachrichtigungen

Ohne Google-Dienste. Eine Meldung löst zuerst den Abgleich und das Laden der Mail aus, danach zeichnet `Notifier` sie aus der Datenbank. Ob ein Ordner stumm ist oder Ruhezeit gilt, entscheidet der Server und schickt dann nichts. Die Knöpfe darunter nimmt `NoticeReceiver` entgegen und trägt sie in den Ausgang ein. Nach jedem Abgleich verschwindet, was woanders gelesen oder verschoben wurde. Testen: `POST /api/push/test` am Testserver, oder dort eine Mail einwerfen.

## App-Sperre

Ab Werk aus. Solange sie gesperrt ist, baut `MainActivity` keine Seite auf, auch nicht nach Teilen, `mailto:` oder einer Benachrichtigung. Entsperrt wird mit Fingerabdruck, Gesicht oder der Sperre des Handys. Benachrichtigungen zeigen dann nur das Konto.

## Umstieg von der alten App

`OldApp.moveIn()` läuft beim ersten Start über der WebView-App: übernimmt Serveradresse, Sitzung und Push-Zugang, räumt alte Kanäle, Benachrichtigungen und Dateien weg und löscht zuletzt die alten Einstellungen. Endet die App dazwischen, beginnt der nächste Start von vorn. Den WebView-Ordner löscht erst der Start danach.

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

Dafür dürfen dort „Unterhaltungen zusammenfassen“ nicht eingeschaltet sein, sonst nennt die Liste des Servers weniger Mails.

Die Editor-Probe startet mit `adb shell am start -n com.hmelj.app.debug/com.hmelj.app.beispiel.EditorProbeActivity`.

## Veröffentlichen

Ein Tag `v<Version aus package.json>` startet `release-android.yml`. Hat sich `android-native/` seit dem letzten Tag geändert, hängt am Release genau eine APK, `com.hmelj.app-<Version>.apk`. Vorher prüft der Workflow, dass sie sich über die letzte veröffentlichte installieren lässt: gleiche Kennung, gleiches Zertifikat, höherer Versionscode.

## Messen

`./gradlew assembleMessung`, dann `ANDROID_SERIAL=<Gerät> scripts/messen.sh 200000`. Erzeugt die Mails beim ersten Lauf und misst Kaltstart, Blättern, Listen, Suche und Größe. Verglichen wird immer auf demselben Gerät.

Einige absichtlich schwierige Mails ohne Server zeigt dieselbe Version nach
`adb shell am start -n com.hmelj.app.messung/com.hmelj.app.beispiel.MessActivity --es was beispiel`, im Konto „Haus“ unter „Proben“.

## Angriffsmails

`app/src/androidTest/assets/angriffe.json` enthält die Mails aus `test/mail-css-test.mjs`, ungefiltert und in der Fassung, die der Server der App gibt. `MailWebViewTest` zeigt alle und zählt an einem lokalen Server, ob etwas geladen wird.

## Symbole

`scripts/symbole.py` übersetzt `public/images/*.svg` in Vector Drawables.
