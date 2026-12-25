# Benachrichtigungen einrichten

Hmelj meldet neue Mails auch dann, wenn es geschlossen ist. Am Server musst du dafür nichts einstellen.

**So geht es überall:** *Einstellungen → Benachrichtigungen → Einschalten*, danach *Testbenachrichtigung senden*. Oben auf der Seite steht immer, ob das Gerät benachrichtigt wird und wenn nicht, warum.

Das gilt pro Gerät. Schalte es also auf jedem Gerät einmal ein.

## Browser am Computer

| Browser | Was du tust |
|---|---|
| Chrome, Edge, Firefox | *Einschalten* tippen und die Frage des Browsers mit *Zulassen* beantworten |
| Safari (macOS 13 oder neuer) | wie oben |

- Hmelj muss unter einer **https**-Adresse geöffnet sein. Über `http://192.168…` erlaubt kein Browser Benachrichtigungen.
- Der Browser muss laufen. Ein offenes Hmelj-Fenster braucht es nicht.
- Windows: *Einstellungen → System → Benachrichtigungen* muss für den Browser an sein. macOS: *Systemeinstellungen → Mitteilungen*.

## iPhone und iPad (ab iOS 16.4)

1. Hmelj in Safari öffnen.
2. *Teilen* → *Zum Home-Bildschirm*.
3. Hmelj über das neue Symbol öffnen, dann *Einstellungen → Benachrichtigungen → Einschalten*.

In Safari selbst geht es nicht, das gibt Apple so vor.

## Android-App (empfohlen für Android)

Die App hält selbst eine Verbindung zu deinem Server. Du brauchst kein Firebase und kein Google-Konto.

1. App öffnen und anmelden. Sie fragt beim ersten Mal nach der Erlaubnis für Benachrichtigungen: *Zulassen*.
2. Die Frage nach der Hintergrundaktivität ebenfalls mit *Zulassen* beantworten. Sonst darf Android die App schlafen legen.
3. In der App *Einstellungen → Benachrichtigungen → Testbenachrichtigung senden*.

Android verlangt für so eine Verbindung eine dauerhafte Benachrichtigung („Verbindung im Hintergrund“). Sie ist lautlos. Mit *Ausblenden* kommst du direkt zum Schalter dafür. Mails kommen danach trotzdem an.

Reißt die Verbindung ab (Netzwechsel, Neustart von Telefon oder Server), baut die App sie selbst wieder auf und holt Verpasstes nach.

### Wenn der Hersteller die App beendet

Manche Hersteller beenden Apps zusätzlich zu Android selbst. Dann kommen Mails verspätet, spätestens aber etwa alle 15 Minuten. Die Namen der Menüs unterscheiden sich je nach Version etwas:

| Hersteller | Einstellung |
|---|---|
| Samsung | *Einstellungen → Akku → Grenzen der Hintergrundnutzung → Apps, die nie in den Standby gehen*: Hmelj hinzufügen |
| Xiaomi, Redmi, Poco | *Einstellungen → Apps → Hmelj*: *Autostart* an, *Energiesparen* auf *Keine Einschränkungen* |
| Huawei, Honor | *Einstellungen → Akku → App-Start*: Hmelj *manuell verwalten*, alle drei Schalter an |
| Oppo, OnePlus, Realme | *Einstellungen → Apps → Hmelj → Akkunutzung*: *Hintergrundaktivität zulassen*, *Autostart zulassen* |
| Vivo | *Einstellungen → Akku → Hoher Hintergrundverbrauch*: Hmelj erlauben, dazu *Autostart* |
| Google Pixel und andere | *Einstellungen → Apps → Hmelj → Akkunutzung der App*: *Uneingeschränkt* |

Weitere Geräte: [dontkillmyapp.com](https://dontkillmyapp.com).

## Wann es still bleibt

*Einstellungen → Ruhezeiten*: Zeiten und Wochentage pro Konto, auf Wunsch pro Ordner. Einen Ordner schaltest du mit Rechtsklick oder langem Drücken → *Stummschalten* vorübergehend stumm.

## Wenn nichts ankommt

Sende eine Testbenachrichtigung. Neben jedem Gerät steht dann, was daraus geworden ist:

| Meldung | Bedeutung |
|---|---|
| Auf diesem Gerät angekommen | Der Browser hat die Meldung an das System übergeben. Ist trotzdem nichts zu sehen, hält das System sie zurück: Benachrichtigungen für den Browser erlauben und „Nicht stören“ oder den Fokus ausschalten. Den genauen Weg zeigt Hmelj unter dem Gerät. |
| Auf diesem Gerät angezeigt (App) | Alles in Ordnung. Fehlt nur eine bestimmte Mail, sind Ruhezeit oder ein stummer Ordner der wahrscheinlichste Grund. |
| Vom Push-Dienst angenommen, aber vom Gerät nicht bestätigt | Das Gerät ist aus, offline, oder der Browser läuft nicht. Sonst die Benachrichtigungen im Betriebssystem prüfen („Nicht stören“, Fokus). Über Firebase steht das immer hier, weil die App es dann nicht zurückmeldet. |
| Nicht verbunden (App) | App öffnen. Passiert es öfter, die Hintergrundaktivität erlauben (siehe oben). |
| Nicht zugestellt: Der Server erreicht den Push-Dienst nicht | Der Server braucht ausgehende https-Verbindungen, zum Beispiel zu `fcm.googleapis.com`, `updates.push.services.mozilla.com` und `web.push.apple.com`. |
| Muss neu angemeldet werden | Hmelj auf dem Gerät einmal öffnen. |

- **Browser blockiert:** Auf das Symbol links neben der Adresse klicken, Benachrichtigungen erlauben, Seite neu laden.
- **App hinter einem Proxy:** Der Proxy darf `/api/device/stream` nicht puffern und eine stille Verbindung nicht vor 60 Sekunden trennen. Der Server schickt alle 45 Sekunden ein Lebenszeichen.
- **Gerät verloren:** In der Geräteliste entfernen. Es bekommt sofort nichts mehr. Ist dort noch jemand angemeldet, trägt es sich beim nächsten Öffnen von Hmelj aber wieder ein. Ändere deshalb zusätzlich dein Passwort, das meldet alle Geräte ab.

## Firebase statt eigener Verbindung (optional)

Nur nötig, wenn dich die dauerhafte Benachrichtigung stört oder ein Hersteller die Verbindung ständig beendet. Die Nachrichten laufen dann über Google, mit Absender, Betreff und Vorschau.

1. In der [Firebase-Konsole](https://console.firebase.google.com) ein Projekt anlegen (Analytics braucht es nicht).
2. Dort eine Android-App mit dem Paketnamen `com.hmelj.app` hinzufügen und `google-services.json` herunterladen.
3. *Projekteinstellungen → Dienstkonten → Neuen privaten Schlüssel generieren*. Diese Datei als `fcm-service-account.json` in das Datenverzeichnis des Servers legen (`DATA_DIR`) und Hmelj neu starten. Sie ist geheim und gehört nicht ins Git.
4. Die App mit `google-services.json` neu bauen: lokal nach `Android/app/` legen, oder für GitHub Actions als Secret hinterlegen:
   `base64 -w0 google-services.json | gh secret set GOOGLE_SERVICES_JSON -R tech-kev/hmelj`
5. Neue App installieren und öffnen. Sie wechselt von selbst zu Firebase und beendet ihre eigene Verbindung. Doppelt kommt nichts an.

## Für den Betrieb

- Den Schlüssel für Web Push erzeugt der Server beim ersten Start und legt ihn in `DATA_DIR/vapid.json` ab. Die Datei gehört in die Datensicherung. Geht sie verloren, meldet sich jeder Browser beim nächsten Öffnen neu an.
- Eigene Schlüssel über `VAPID_PUBLIC_KEY` und `VAPID_PRIVATE_KEY` haben Vorrang.
- `PUSH_TTL_SECONDS` bestimmt, wie lange ein Push-Dienst eine Nachricht für ein nicht erreichbares Gerät aufhebt (Standard: 15 Minuten, bei Telefonen 4 Stunden).
