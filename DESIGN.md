# Gestaltung der nativen Android-App

**Gilt nur für die native App unter `android-native/`.** Die Weboberfläche behält ihre eigenen Regeln in `public/css/app.css`. Farben, Schrift und Symbole stammen von dort, Aufbau und Bedienung nicht.

- **Vorlage:** Richtung A „Konten am Daumen“, von Kevin am 31.12.2026 freigegeben. Artefakt (privat): https://claude.ai/artifact/AasiKrjgXaiM5fvUbxNecx
- Das Artefakt zeigt Aufbau und Gewichtung. Bei Maßen, Farben und Texten gilt dieses Dokument. Die Zeichnung enthält einzelne Zwischengrößen, gebaut werden nur die Werte hier.
- Umsetzung mit Material 3 in Jetpack Compose. Gezeichnet für 412 × 892 dp, muss ab 360 dp Breite funktionieren.

## 1. Entscheidungen von Kevin

| Entscheidung | Folge |
|---|---|
| Richtung A | Konten fest unten, Ordner als Blatt darüber |
| Farben und Aufbau erkennbar, Bedienung typisch Android | Farbwerte der Weboberfläche, kein Material You (`dynamicColor` aus) |
| Von rechts nach links archivieren, von links nach rechts löschen | Voreinstellung, beide Seiten wählbar |
| Nach dem Archivieren einer offenen Mail zurück zur Liste | „Nächste Mail öffnen“ ist wählbar |
| App-Sperre | vorhanden, ab Werk aus |
| Start immer im ersten Konto | nicht im zuletzt benutzten |
| Seltene Verwaltung im Browser | Zeilen mit Pfeil-Symbol, siehe Abschnitt 7.9 |

**Festgelegt bei der Abnahme von Etappe 1** (01.01.2027, Projektleitung und Design, nicht von Kevin):

| Festlegung | Abschnitt |
|---|---|
| Mailtext in der Systemschrift, wie die Vorgabe `system-ui` von `messageFont` im Web. Die Schutzregel der Mailansicht bleibt dafür unberührt | 3 |
| Zähler am App-Symbol ab Werk an, mit niedrigster Priorität, abschaltbar | 7.14, 7.16 |
| Mailzeile bleibt 80 dp hoch, mit mehr Luft zwischen den Textzeilen | 7.3 |
| Datum erst ab elf Monaten mit Jahr | 7.3 |
| Dateityp neutral statt rot | 7.7 |
| Bei einer Warnung nur noch der Bilder-Hinweis, der Rest im Menü | 7.7 |

**Festgelegt bei der Abnahme von Etappe 2** (01.01.2027, Projektleitung und Design, nicht von Kevin):

| Festlegung | Abschnitt |
|---|---|
| Betrifft eine Rückfrage mehr Mails als gewählte Zeilen, sagt sie „Unterhaltungen zählen mit allen ihren Mails.“ | 7.19 |
| Auswahlleiste auch bei vier kurzen Möglichkeiten, bei großer Schrift Auswahlpunkte | 7.14 |
| Endgültiges Löschen hat im Dialog einen gefüllten roten Knopf, der Weg in den Papierkorb nicht | 7.18 |
| Gescheitertes steht in der Zustandszeile der Liste | 7.1 |

**Abgelehnt:** Richtung B (Konten in einer Schublade, zwei Tipps bis zum anderen Konto) und Richtung C (Haken an jeder Mail). Wischen nach links für Zurückstellen war ein Vorschlag und ist ersetzt.

## 2. Farben

Drei Regeln:

1. **Blau** heißt antippbar, ausgewählt oder ungelesen. Sonst nirgends.
2. **Gold** gehört nur zu Zurückgestelltem und zum Stern.
3. **Rot** heißt Löschen, Fehler, Warnung oder angefangener Entwurf. Sonst nirgends, auch nicht für hohe Priorität oder Dateitypen. **Grün** heißt Archivieren oder „hat geklappt“.

### 2.1 Werte und Material-Rollen

| Name | Hell | Dunkel | Material-3-Rolle | Verwendung |
|---|---|---|---|---|
| `bg` | `#F4F6FA` | `#0F1217` | `background`, `surface` | Seitengrund, Kopf, Kontoleiste |
| `sf` | `#FFFFFF` | `#171B22` | `surfaceContainerLowest`, `surfaceContainerLow`, `surfaceContainer`, `surfaceContainerHigh`, `surfaceBright` | Listenfläche, Blätter, Dialoge, Suchfeld, Mail |
| `s2` | `#EEF1F7` | `#212732` | `surfaceContainerHighest`, `surfaceVariant`, `surfaceDim` | Chips, Hinweisblock, Browser-Block, Dateityp, Menü im Dunkeln |
| `tx` | `#171B26` | `#E7EAF0` | `onBackground`, `onSurface` | Text |
| `dm` | `#586074` | `#9EA7B8` | `onSurfaceVariant`, `outline` | Zweitzeile, Uhrzeit, Symbole in Zeilen, Feldrahmen |
| `bd` | `#E0E5EE` | `#2A313D` | `outlineVariant` | Trennlinien |
| `ac` | `#3157D5` | `#8FABFF` | `primary` | Hauptknopf, Ungelesen-Punkt, Auswahl |
| `oa` | `#FFFFFF` | `#0D1633` | `onPrimary` | Schrift auf `ac` |
| `as` | `#E2E9FE` | `#25315A` | `primaryContainer`, `secondaryContainer` | aktiver Ordner, Zweitknopf, Mehrfachauswahl |
| `ai` | `#21409F` | `#C9D6FF` | `onPrimaryContainer`, `onSecondaryContainer`, `secondary` | Schrift auf `as`, Textknöpfe |
| `dg` | `#B42318` | `#FF9A90` | `error`, `onErrorContainer` | Fehler, Löschen, „Entwurf“ |
| `od` | `#FFFFFF` | `#3B0905` | `onError` | Schrift auf `dg` |
| `dgs` | `#FDE8E5` | `#43201E` | `errorContainer` | Wischfläche Löschen, Warnblock |
| `bki` | `#6D4A05` | `#F0CD7C` | `tertiary`, `onTertiaryContainer` | Schrift auf Gold |
| `bk` | `#FDF4DF` | `#2C2617` | `tertiaryContainer` | Fläche „Wieder da“ |
| `scr` | `#0F1423`, 45 % | `#000000`, 62 % | `scrim` | hinter Blättern und Dialogen |
| Leiste | `#2B303B` | `#E7EAF0` | `inverseSurface` | Rückgängig-Leiste |
| Leiste Text | `#F3F5FA` | `#171B26` | `inverseOnSurface` | |
| Leiste Knopf | `#A9BFFF` | `#21409F` | `inversePrimary` | |

`onSecondary` ist im Hellen `#FFFFFF`, im Dunkeln `#0D1633`. `onTertiary` ist `sf`. `surfaceTint` durchsichtig setzen und überall `tonalElevation = 0.dp`: Flächen dürfen sich nicht verfärben.

Diese Farben haben keine Material-Rolle und kommen in eine eigene Klasse `HmeljColors` (über `CompositionLocal`):

| Name | Hell | Dunkel | Verwendung |
|---|---|---|---|
| `ok` | `#176B3F` | `#6FD3A0` | Archivieren, geprüfter Absender, „hmelj gefunden“ |
| `onOk` | `#FFFFFF` | `#0A2A1A` | Schrift auf `ok` |
| `okContainer` | `#D9F0E2` | `#173A2A` | Wischfläche Archivieren |
| `star` | `#B57700` | `#EFB52F` | Stern, nur als Symbol |
| `mark` | `#E9CF97` | `#5B4A20` | hinterlegte Suchtreffer, Schrift bleibt `tx` |

Systemleisten sind durchsichtig (Edge-to-Edge). Dunkle Symbole im Hellen, helle im Dunkeln.

### 2.2 Kontofarben

Die Farbe kommt vom Server (`account.color`). Das Quadrat trägt einen weißen Buchstaben, deshalb braucht es 4,5:1. Reicht der Kontrast nicht, alle drei RGB-Werte so oft mit 0,96 malnehmen, bis er reicht. Das Ergebnis gilt für Quadrat und Punkt, hell wie dunkel.

| Vom Server | In der App |
|---|---|
| `#0B57D0`, `#A142F4`, `#D93025`, `#5F6368` | unverändert |
| `#0F9D58` | `#0C854A` |
| `#E37400` | `#B95E00` |
| `#00897B` | `#008376` |
| `#F6BF26` | `#907016` |

### 2.3 Personenfarben

Feste acht Farben, weiße Buchstaben, in hell und dunkel gleich: `#3B6BB0 #84630F #5B5FC7 #A8436F #27737F #A94F2A #8450A8 #566179`. Farbe und Buchstaben exakt wie im Web berechnen (`avatarColor` und `avatarInitials` in `public/js/app.js`), damit dieselbe Person überall gleich aussieht.

## 3. Schrift

**Instrument Sans**, Schnitte 400, 500, 600, 700, in der App mitgeliefert (`res/font`). Die Dateien in `public/fonts` sind `woff2` und auf Android nicht nutzbar: die variable TTF aus dem Google-Fonts-Repository nehmen, Lizenztext aus `public/fonts/OFL-Instrument-Sans.txt` beilegen. Kein Nachladen aus dem Netz.

**Ausnahme Mailtext:** Alles, was die Webansicht zeichnet, steht in der Systemschrift (`system-ui`), auch der Chip „Zitat zeigen“. Grundgröße und Zeile wie `bodyLarge`. Gibt die Mail eine eigene Schrift vor, gilt diese. Betreff, Absender, Hinweise und Anhänge bleiben in Instrument Sans.

Größen in `sp`, Laufweite überall 0.

| Material-Stil | Größe/Zeile | Schnitt | Wofür |
|---|---|---|---|
| `headlineMedium` | 28/32 | 700 | Titel der Listen, Anmeldung |
| `headlineSmall` | 23/28 | 700 | Betreff in der Mail, große Aussage |
| `titleLarge` | 20/26 | 700 | Titel von Unterseiten, Blättern, Dialogen |
| `titleMedium` | 16/20 | 700 | Absender ungelesen, Zwischentitel im Postausgang |
| `bodyLarge` | 16/24 | 400 | Mailtext (nur Größe, Schrift siehe oben), Zeilen in Ordnern und Einstellungen |
| `bodyMedium` | 15/20 | 400 | Betreff in der Mailzeile (ungelesen 700), Hinweise |
| `bodySmall` | 14/19 | 400 | Vorschau, Zweitzeile, Untertitel |
| `labelLarge` | 16/20 | 600 | Knöpfe |
| `labelMedium` | 14/18 | 600 | Tagesüberschrift, Abschnitt, Chips (500) |
| `labelSmall` | 13/17 | 500 | Uhrzeit, Kontoname, Kontoleiste |

- Kleiner als 13 sp nur die Zahl im Zähler (12 sp, 700).
- Abschnittstitel in normaler Schreibweise, nie in Großbuchstaben.
- Betreff in der Mail: höchstens 4 Zeilen, dann antippen zum Aufklappen. In Listen immer eine Zeile mit „…“.
- Zahlen in Tabellen und Fortschritt mit gleich breiten Ziffern (`tnum`).

## 4. Abstände und Formen

Raster 4 dp. Benutzt werden 4, 8, 12, 16, 20, 24, 32.

| Was | Maß |
|---|---|
| Seitenrand für Text | 20 dp |
| Seitenrand für Suchfeld, Schreiben-Knopf, Leiste | 16 dp |
| Seitenrand Anmeldung und Sperre | 24 dp |
| Symbol zu Text in Zeilen | 16 dp |
| Tippfläche | mindestens 48 × 48 dp |

| Form | Radius | Material | Wofür |
|---|---|---|---|
| Kästchen | 8 dp | `extraSmall` | Dateityp, kleines Kontoquadrat (22 dp) |
| klein | 12 dp | `small` | Chips, Anhang, Hinweisblock, Kontoquadrat (10 dp Radius bei 32 dp) |
| mittel | 16 dp | `medium` | Knöpfe, Suchfeld, Eingabefeld, Menü, Einladung, Leiste |
| groß | 24 dp | `large` | obere Ecken der Listenfläche und von „Wieder da“ |
| sehr groß | 28 dp | `extraLarge` | Blätter (oben), Dialoge |
| Schreiben-Knopf | 20 dp bei 64 × 64 dp | | |
| Kreis | | | Personen, Haken, Schalter |

**Quadrat ist ein Konto, Kreis ist eine Person.** Nie mischen.

Schatten nur beim Schreiben-Knopf (3 dp), beim Menü, bei der Rückgängig-Leiste (je 6 dp) und beim Lade-Angebot des ersten Starts. Alles andere trennt sich durch Farbe oder eine 1-dp-Linie in `bd`.

## 5. Symbole

- Quelle sind die Dateien unter `public/images/*.svg` (24er Raster, Linie 1,8, runde Enden). Als Vector Drawable nach `res/drawable/ic_<name>.xml` übernehmen. Keine Material-Symbole dazumischen.
- Größe: 24 dp in Knöpfen und Leisten, 22 dp in Zeilen, 16 dp in der Mailzeile. Farbe in Knöpfen `tx`, in Zeilen `dm`.
- Drei Punkte: `more` um 90 Grad gedreht für Kopfleisten, waagerecht für Ordnerzeilen.
- Neu, im Web nicht vorhanden:

| Name | Pfad |
|---|---|
| `lock` | `M5 11h14v10H5zM8 11V7a4 4 0 0 1 8 0v4` |
| `bookmark` (gemerkte Suche) | `M6 3h12v18l-6-4-6 4z` |
| `swipe` (Wischgesten) | `M8 7l-5 5 5 5M16 7l5 5-5 5M3 12h18` |

Feste Bedeutungen: `archive` Archivieren, `trash` Löschen, `snooze` (Uhr) Zurückstellen und Zeit, `move` Verschieben, `mail-open` Gelesen, `unread` Ungelesen, `spam` Spam, `star`/`star-filled` Markieren, `bell` Nachfassen und Benachrichtigung, `bell-off` stumm, `outbox` Postausgang, `send` Senden, Geplant und Gesendet, `all-inboxes` Alle, `compose` Schreiben und Entwürfe, `shield` geprüfter Absender, `external` verlässt die App, `alert` Fehler, `wifi-off` offline, `arrow-up`/`arrow-down` hohe und niedrige Priorität.

Die Hopfendolde (aus dem App-Symbol) erscheint nur im leeren Posteingang und auf der Sperre.

## 6. Navigation

- **Start:** Posteingang des ersten Kontos.
- **Kontoleiste** ist die einzige Hauptnavigation. Keine Schublade, keine zweite Leiste.
- **Zurück-Geste** schließt der Reihe nach: Menü, Dialog oder Blatt, Mehrfachauswahl, Mail, Ordner (zurück zum Posteingang), dann die App. Ein Kontowechsel ist kein Schritt für „Zurück“. Vorausschauende Zurück-Geste unterstützen.
- **Antippen des aktiven Kontos:** aus einem Ordner zurück zum Posteingang, im Posteingang nach oben rollen.
- Mail, Schreiben, Suche, Einstellungen und die Übersichten sind eigene Seiten ohne Kontoleiste, mit Pfeil links oben. Schreiben hat statt des Pfeils ein Kreuz, der Entwurf bleibt erhalten.
- Die Liste behält ihre Rollposition, wenn man aus einer Mail zurückkommt.
- Bei offener Tastatur sitzt die Werkzeugleiste direkt darüber (`imePadding`).

## 7. Bausteine

### 7.1 Kopf der Mailliste
Feststehend auf `bg`: Titel (`headlineMedium`), darunter die Zustandszeile (`bodySmall`, `dm`), rechts Trichter und drei Punkte. Darunter rollt mit: Suchfeld (52 dp hoch, `sf`, „In Privat suchen“, bei „Alle“ „In allen Konten suchen“), dann „Wieder da“, dann die Liste.

Zustandszeile, genau eine davon. Treffen mehrere zu, geht offline vor, dann Gescheitertes, dann Wartendes:

| Lage | Text |
|---|---|
| normal | „4 ungelesen“, bei 0 „Stand 09:41“ |
| erstes Laden | „Erste Mails kommen gerade an“ |
| offline | Symbol `wifi-off` „Offline, Stand 08:12 · 4 im Postausgang“ (ohne Wartendes nur „Offline, Stand 08:12“) |
| online, aber Wartendes seit über 10 s | „4 im Postausgang“ |
| etwas ist gescheitert | Symbol `alert` (15 dp) in `dg`, Text in `dm`: „1 Aktion hat nicht geklappt“ / „2 Aktionen haben nicht geklappt“ |

Offline, bei Wartendem und bei Gescheitertem öffnet Antippen den Postausgang.

Der Trichter klappt eine Chipzeile auf: Ungelesen, Markiert, Mit Anhang, Nicht archiviert, Mit Unterordnern. Mehrere gleichzeitig möglich. „Mit Unterordnern“ fehlt bei „Alle“. Ist ein Filter an, bleibt der Trichter auf `as`/`ai`, auch wenn die Zeile zugeklappt ist.

Ziehen nach unten gleicht ab (`PullToRefreshBox`).

### 7.2 Kontoleiste
- 100 dp hoch samt Gestenleiste, Grund `bg`, obere Linie `bd`. Bei Tastennavigation 76 dp plus Systemleiste.
- Inhalt: „Alle“, die Konten in Serverreihenfolge, abgetrennt durch eine Linie „Ordner“. „Alle“ entfällt, wenn die Ansicht abgeschaltet ist oder es nur ein Konto gibt.
- Je Eintrag: Fläche 60 × 40 dp (Radius 14), darin Quadrat 32 dp, darunter der Name (`labelSmall`, eine Zeile mit „…“).
- Aktiv: Fläche `as` mit 2-dp-Rand `ac`, Name `tx` in 700.
- Zähler: ungelesene Mails im Posteingang, Grund `tx`, Schrift `sf`, 2-dp-Rand `bg`, ab 100 „99+“. „Alle“ und „Ordner“ haben keinen.
- Passen die Einträge nicht mit je mindestens 60 dp, rollen „Alle“ und die Konten seitlich. „Ordner“ steht rechts fest. Das aktive Konto rollt ins Bild.
- „Ordner“ ist mindestens 68 dp breit, damit der Rahmen frei steht. Alle Namen haben dieselbe Größe und werden gekürzt, nicht verkleinert.
- Bei offenem Ordnerblatt bleibt die Leiste sichtbar und bedienbar, „Ordner“ ist aktiv und zeigt `chevron-down`.

### 7.3 Mailzeile
- Mindestens 80 dp hoch, Rand links 22, rechts 16, oben und unten 8 dp. Zwischen den drei Textzeilen je 2 dp. Personenkreis 44 dp, 12 dp Abstand zum Text, seine Oberkante 10 dp unter dem Zeilenrand. Keine Trennlinie zwischen Mails.
- Zeile 1: Absender (`titleMedium`, gelesen 400), bei Unterhaltungen dahinter die Zahl in `dm`, rechts die Zeit (`labelSmall`, `dm`).
- Zeile 2: Betreff (`bodyMedium`), rechts der Reihe nach „Entwurf“ (rot, angefangene Antwort), Stern, Büroklammer.
- Zeile 3: Vorschau (`bodySmall`, `dm`). Bei „Alle“, Suche und Übersichten rechts Punkt und Kontoname, in Suchtreffern der Ordner.
- Ungelesen: blauer Punkt, 8 dp groß, links vom Kreis auf Höhe seiner Mitte, Absender und Betreff in 700.
- In „Gesendet“ zeigt die Zeile die Empfänger mit „an“.
- Leerer Betreff: „Kein Betreff“ in `dm`.
- Zeiten: heute und gestern `09:38`, diese Woche `Di`, davor bis elf Monate zurück `22.12.`, auch über den Jahreswechsel, älter `04.03.2021`. In der offenen Mail gilt dieselbe Grenze für das Jahr. Tagesüberschriften: Heute, Gestern, Diese Woche, Letzte Woche, danach Monat („November“, „März 2021“).
- **Antippen** öffnet, **lange drücken** beginnt die Mehrfachauswahl (kurzes Vibrieren), **Personenkreis antippen** ebenso.

### 7.4 Wischen

| Aktion | Symbol | Text | Fläche beim Ziehen | Fläche ab der Schwelle |
|---|---|---|---|---|
| Archivieren (ab Werk: rechts nach links) | `archive` | Archivieren | `okContainer`/`ok` | `ok`/`onOk` |
| Löschen (ab Werk: links nach rechts) | `trash` | Löschen | `dgs`/`dg` | `dg`/`od` |
| Gelesen oder ungelesen | `mail-open` oder `unread` | Gelesen / Ungelesen | `as`/`ai` | `ac`/`oa` |
| Zurückstellen | `snooze` | Zurückstellen | `bk`/`bki` | `bki`/`sf` |
| Nichts | | | Zeile gibt höchstens 24 dp nach und federt zurück | |

- Symbol und Text stehen immer an dem Rand, der frei wird. Beim Archivieren also rechts mit dem Symbol außen, beim Löschen links mit dem Symbol außen. Abstand zum Rand 24 dp.
- **Schwelle: 30 % der Zeilenbreite.** Beim Überschreiten springt die Farbe auf kräftig, das Symbol wächst auf 118 %, das Handy vibriert einmal kurz. Loslassen davor macht nichts. Schnelles Schnippen allein löst nichts aus.
- Archivieren und Löschen: Zeile gleitet hinaus, die Lücke schließt sich in 200 ms. Gelesen/ungelesen: Zeile kommt zurück. Zurückstellen: Zeile kommt zurück und das Zeitblatt öffnet sich.
- Die Einstellung gilt nur auf diesem Handy. „Zurückstellen“ kennt der Server als Wischaktion nicht.
- Senkrechtes Rollen hat Vorrang. Die äußeren Randstreifen gehören der Zurück-Geste von Android, das bleibt so.
- Sonderfälle: Im Archiv ist Archivieren aus (wie „Nichts“). Im Papierkorb heißt Löschen „Endgültig löschen“ und fragt nach. In Entwürfen ist Archivieren aus. Zurückstellen ist in Entwürfen, Papierkorb und Spam aus. Während der Mehrfachauswahl und in Zurückgestellt, Geplant, Nachfassen und Postausgang wird nicht gewischt.
- Eine zusammengefasste Unterhaltung wird als Ganzes bewegt.
- Für TalkBack und Schalterbedienung beide Aktionen als `customActions` an der Zeile anbieten, dazu Zurückstellen und Markieren.

### 7.5 „Wieder da“
Eigene goldene Fläche (`bk`, Radius 24 oben) zwischen Suchfeld und Liste, die Listenfläche überlappt sie unten um 16 dp. Kopfzeile: `snooze`, „Wieder da“ in 700, „bleibt hier, bis du es abhakst“ (alles `bki`). Darunter normale Mailzeilen ohne Tagesüberschrift. Zeile 3 beginnt mit „zurück seit 08:00“ (älter: „zurück seit gestern“, „zurück seit 22.12.“).

Rechts ein Haken im Kreis (44 dp, Rand 1,5 dp `bki`, Tippfläche 50 dp). Er **nimmt nur die Markierung weg**, die Mail rückt an ihr Datum. Leiste: „Abgehakt, steht jetzt beim 17.12.“ mit Rückgängig. Archivieren, Löschen und erneutes Zurückstellen beenden den Zustand ebenfalls. Der Bereich bleibt bei jedem Filter sichtbar und fehlt ganz, wenn er leer ist. Ab vier Mails zeigt er drei und „2 weitere zeigen“.

### 7.6 Ordnerblatt
- `ModalBottomSheet`-Aussehen, endet aber über der Kontoleiste und reicht nach oben bis 92 dp. Der Schleier liegt nur über der Liste.
- Kopf: Kontoquadrat, Name, Adresse, rechts Einstellungen (`settings`).
- Darunter zweispaltig die Übersichten: Zurückgestellt, Geplant, Nachfassen, Postausgang, je mit Zahl. Sie gelten für alle Konten. Die Zahl steht 8 dp hinter dem Namen. Ist das Blatt schmal oder die Schrift groß, stehen die Übersichten untereinander. Im Querformat stehen alle vier in einer Zeile und „Ordner finden“ oben neben dem Kontonamen.
- Dann der Ordnerbaum. Zeile 48 dp, je Ebene 26 dp Einzug, ab Ebene 5 kein weiterer. Symbol je Ordnerart. Pfeil vor dem Symbol klappt auf, seine Tippfläche ist 48 dp breit und reicht über das Ordnersymbol. Der Name öffnet den Ordner. Zahl = ungelesen, bei Entwürfen alle.
- Aktiver Ordner: `as`/`ai`, 700, Radius 14, 8 dp Rand.
- Drei Punkte je Ordner: Als gelesen markieren, Mit Unterordnern als gelesen markieren, Benachrichtigungen aus/an, Leeren (nur Papierkorb und Spam, sonst „Alle Mails löschen“), Ordner verwalten (Browser).
- „Benachrichtigungen aus“ öffnet ein Blatt mit Dauer (30 Minuten bis morgen früh). Ein stummer Ordner trägt `bell-off` (16 dp, `dm`) in der Zeile und zeigt im Menü „Stumm bis …“.
- Papierkorb leeren löscht endgültig. Spam leeren legt in den Papierkorb. Beides fragt vorher.
- Ausgeblendete Ordner: letzte Zeile „5 ausgeblendete Ordner“ zum Aufklappen.
- Unten fest „Ordner finden“. Beim Tippen steht der Weg als Zweitzeile, Treffer sind mit `mark` hinterlegt.
- Bei „Alle“: Alle Eingänge, Alle gesendeten, darunter die Konten als Zeilen. Antippen wechselt zu den Ordnern dieses Kontos.
- **Verschieben** benutzt dieselbe Suche als eigenes Blatt über der ganzen Höhe, mit „Zuletzt benutzt“ zuerst.

### 7.7 Mail und Unterhaltung
- Kopfleiste: Zurück, Stern, drei Punkte. Dann Betreff, Absender mit Schild und Aufklapp-Pfeil (zeigt Empfänger und Prüfergebnis), Anhänge, Hinweisblöcke, Text.
- **Aktionsleiste unten** (92 dp samt Gestenleiste): Knopf Antworten als eine Fläche, 52 dp hoch, Radius 16. Darin trennt eine feine Linie (1 × 28 dp, `onPrimary` mit 35 %) rechts den Pfeil ab, 48 dp breit. Daneben Archivieren, Zurückstellen, Löschen. Bei mehreren Beteiligten steht „Allen antworten“ auf dem Hauptteil. Der Pfeil öffnet ein Blatt mit Antworten, Allen antworten, Weiterleiten.
- Menü: Verschieben, Als ungelesen markieren, Als Spam melden (im Spam „Kein Spam“), In der Mail suchen, Textgröße, bei dunkler Darstellung „Original zeigen“, „Bilder von example.net immer laden“ (nur wenn Bilder gesperrt sind oder gerade angezeigt wurden und der Server nur vertrauten Absendern erlaubt), Linie, Im Browser öffnen.
- „Original zeigen“ stellt die Mail auf eine weiße Fläche mit Radius 12 und 12 dp Innenabstand. „In der Mail suchen“ zeigt sie ebenso, damit die Treffer auch im Dunkeln lesbar sind.
- Gesperrte Bilder: An ihrer Stelle steht der Alternativtext (14 px, `dm`), nie das Zeichen für ein kaputtes Bild. Ohne Alternativtext bleibt die Stelle leer.
- Hat ein anderes Gerät die offene Mail verschoben oder gelöscht, steht über dem Betreff ein Block in `s2`: „Inzwischen verschoben. Diese Mail liegt jetzt in „Reisen“.“ Die Mail bleibt lesbar.
- **Unterhaltung:** neueste und alle ungelesenen Mails offen, ältere als Zeile von 68 dp. Unter dem Betreff „4 Mails mit Nora, Lasse und dir“. Ab sechs Mails sind erste und letzte zwei sichtbar, dazwischen „11 weitere Mails zeigen“. Beim Öffnen steht die neueste im Bild. Eigene Mails heißen „Du“. Jede offene Mail hat eigene drei Punkte (nur diese Mail antworten, weiterleiten, löschen, im Browser öffnen).
- Die Aktionsleiste gilt für die ganze Unterhaltung, die Leiste sagt das: „Unterhaltung mit 4 Mails archiviert“.
- Zitate sind eingeklappt, Chip „Zitat zeigen“.
- Anhänge: seitlich rollende Reihe, 56 dp hoch, Typ, Name, Größe. Das Feld mit dem Typ ist immer `s2` mit Schrift `dm`, nie rot. `check` = auf dem Handy, `download` = lädt beim Antippen. Lange drücken: Öffnen, Teilen, Speichern.
- **Hinweisblock** (`s2`, Radius 12, mindestens 48 dp, Symbol, Text, ein Knopf) für: „3 Bilder nicht geladen“ [Anzeigen], „Newsletter“ [Abbestellen], „Der Absender möchte eine Lesebestätigung“ [Senden]. Höchstens zwei gleichzeitig, der Rest im Menü. Steht ein Warnblock da, bleibt nur der Bilder-Hinweis, Abbestellen und Lesebestätigung rücken ins Menü: Die App soll bei einer verdächtigen Mail nicht zum Antworten einladen.
- **Warnblock** (`dgs`, Schrift `tx`, Symbol `alert` in `dg`) steht vor allen anderen: „Der Absender ist nicht echt bestätigt. Sei vorsichtig mit Links und Anhängen.“ und „Der Name passt nicht zur Adresse. Sonst schreibt dir diese Person von …“ [Absender ist in Ordnung]. Der Schild für die geprüfte Adresse fehlt dann, er sähe neben der Warnung wie eine Entwarnung aus.
- Einladung: Block in `as`, Datum in `titleLarge`, drei Knöpfe Zusagen, Vielleicht, Absagen. Nach der Antwort bleibt die gewählte Antwort gefüllt. Offline sind die Knöpfe aus, darunter „Geht nur mit Verbindung“.

### 7.8 Rückgängig-Leiste
- 16 dp Rand, mindestens 52 dp hoch, 12 dp über der Kontoleiste oder Aktionsleiste. Der Schreiben-Knopf rückt nach oben, zwischen beiden bleiben 12 dp (`Scaffold` macht das von selbst, wenn beide Plätze benutzt werden).
- Dauer 8 Sekunden, mit TalkBack länger (`calculateRecommendedTimeoutMillis`). Sie bleibt beim Wechsel in die Liste und beim Kontowechsel stehen.
- Gleiche Aktion mehrmals hintereinander: Sie zählt hoch, Rückgängig nimmt alles zurück. Andere Aktion: neue Leiste.
- Solange sie zu sehen ist, wirkt auch der Knopf. Das Lade-Angebot des ersten Starts wartet, bis sie weg ist.
- Bei „Wird gesendet“ läuft sie so lange, wie in den Einstellungen gewählt. Rückgängig öffnet die Mail wieder zum Schreiben.

| Aktion | Text |
|---|---|
| Archivieren | Archiviert / 2 Mails archiviert |
| Löschen | In den Papierkorb gelegt / 2 Mails in den Papierkorb gelegt |
| Endgültig löschen | Wird endgültig gelöscht / 2 Mails werden endgültig gelöscht (ohne Rückgängig) |
| Unterhaltung | Unterhaltung mit 9 Mails archiviert, das Verb in der Einzahl: „… wird endgültig gelöscht“ |
| Abhaken | Abgehakt, steht jetzt beim 17.12. / bei „Heute“ |
| Verschieben | Verschoben nach „Reisen“ |
| Spam | Als Spam gemeldet |
| Zurückstellen | Zurückgestellt bis Fr, 08:00 |
| Senden | Wird gesendet (offline: Geht raus, sobald der Server da ist) |
| Später senden | Geplant für Fr, 08:00 |

### 7.9 Zeilen, die im Browser öffnen
Normale Zeile mit Symbol links und `external` rechts (18 dp, `dm`). Der Pfeil heißt immer: Hier verlässt du die App, auch zu den Einstellungen von Android. In den Einstellungen stehen sie gesammelt auf `s2` unter „Öffnet im Browser“ mit dem Satz „Der Browser hat eine eigene Anmeldung.“ Geöffnet wird im normalen Browser, nicht in einem Fenster der App. Offline: Zeile bleibt, Antippen zeigt „Dafür brauchst du eine Verbindung“.

### 7.10 Postausgang
Eigene Seite, Einträge in Reihenfolge der Ausführung, mindestens 68 dp, Trennlinie dazwischen.

- **Gescheitertes** steht oben: `alert`, Titel „Verschieben hat nicht geklappt“, Grund in `dg`, dann was jetzt gilt („… liegt wieder im Posteingang“), dann zwei Knöpfe: Ausweg und „Verstanden“. Braucht der Ausweg eine Wahl (zum Beispiel einen Ordner), geht der Eintrag erst weg, wenn sie getroffen ist.
- **Wartet:** Symbol der Aktion, Titel, Betroffene, Kreuz zum Zurücknehmen. Eine Mail lässt sich antippen und weiter bearbeiten.
- Unten fest „Jetzt versuchen“. Läuft gerade ein Versuch, steht dort „Wird versucht …“ und der Knopf ist aus. Antwortet der Server nicht, sagt das die Leiste: „Der Server ist nicht erreichbar. Es geht von selbst weiter, sobald er antwortet.“
- Zurücknehmen stellt den alten Zustand sofort wieder her.

### 7.11 Übersichten
Seitenkopf mit Zurück, Titel, einer Zustandszeile, darunter die Listenfläche.

- **Zurückgestellt:** nach dem Tag der Rückkehr gruppiert, die Zeit in `bki` 700. Uhr-Knopf je Zeile öffnet das Blatt mit „Jetzt zurückholen“ und den festen Zeiten.
- **Geplant:** Gescheitertes oben wie im Postausgang. Zeile antippen öffnet zum Bearbeiten, drei Punkte: Zeit ändern, Jetzt senden, Bearbeiten, Nicht senden (bleibt als Entwurf).
- **Nachfassen:** oben „Noch keine Antwort“ mit „Nachfragen“ (öffnet eine Antwort), „Erneut erinnern“ und Haken für erledigt. Darunter „Wartet auf Antwort“ mit Kreuz „Nicht mehr erinnern“.

### 7.12 Schreiben
- Felder Von (Konto oder Identität), An, Betreff, je 54 dp. „Cc, Bcc“ klappt auf. Vorschläge erscheinen als Liste unter dem Feld.
- Signatur und Zitat sind Blöcke mit 3-dp-Linie links, sie lassen sich nur entfernen oder aufklappen.
- Werkzeugleiste über der Tastatur: Formatieren, Anhang (Dateien, Fotos, Kamera), Vorlage, rechts Später senden und **Senden**. „Formatieren“ tauscht sie gegen Fett, Kursiv, Unterstrichen, Liste, Nummerierung, Link, Zitat und ein Kreuz.
- Drei Punkte öffnen „Optionen für diese Mail“: Priorität (Niedrig, Normal, Hoch), Erinnern, wenn niemand antwortet (Nein, 1, 2, 3, 5, 7 Tage), Lesebestätigung, Vorlage, Signatur, Entwurf verwerfen. Abweichungen vom Normalen stehen als Chips mit Kreuz unter dem Betreff.
- Anhänge stehen als Reihe unter dem Betreff, mit Größe und Kreuz.
- Schließen sichert still. Danach kurz „Als Entwurf gesichert“, Knopf „Verwerfen“. Ein leerer Entwurf wird nicht gesichert.

### 7.13 Suche
Leeres Feld: oben „Gemerkt“ (Name, Suchtext, Zahl der ungelesenen Treffer), darunter „Zuletzt gesucht“ (höchstens 8, nur auf diesem Handy). Treffer erscheinen beim Tippen ab zwei Zeichen, 150 ms verzögert. Kopf der Treffer: „38 Treffer auf dem Handy“ und „Merken“. Letzte Zeile: „Auf dem Server weitersuchen“, nur wenn noch nicht alles gespeichert ist.

### 7.14 Einstellungen
- Hat eine Auswahl einen eigenen Abschnittstitel, steht sie direkt auf der Seite:
  - **Leiste** bei zwei bis vier kurzen Möglichkeiten (Farbschema, Textgröße, Senden zurücknehmen). Grund `s2`, Felder gleich breit, mindestens 48 dp hoch, gewählt `ac`/`oa`. Kein Wort wird getrennt.
  - **Auswahlpunkte** untereinander bei längeren Namen (App-Sperre), ab fünf Möglichkeiten (Wischgesten, dort mit Vorschau) und statt jeder Leiste ab 130 % Schriftgröße.
- Ist sie eine Zeile unter mehreren, steht der Wert rechts, ab 130 % Schriftgröße darunter. Antippen öffnet einen Dialog mit Auswahlpunkten und „Fertig“. Dort ist auch Platz für einen erklärenden Satz und die vollen Namen.
- Änderungen wirken sofort, es gibt kein „Speichern“.
- Was der Server für alle Geräte führt, trägt die Zweitzeile „Gilt auch am Desktop“.

| Seite | Inhalt (Voreinstellung) |
|---|---|
| Darstellung | Farbschema (Wie Android), Helle Mails abdunkeln (an), Unterhaltungen zusammenfassen, „Alle Eingänge“ zeigen, Tagesüberschriften (alle drei vom Server), Zähler am App-Symbol (an), Schriftgröße (führt zu Android) |
| Wischgesten | Von rechts nach links (Archivieren), Von links nach rechts (Löschen) |
| Lesen | Nach dem Archivieren oder Löschen (Zurück zur Liste), Textgröße in Mails (Normal; 14, 16, 19, 22 sp), Als gelesen markieren (vom Server: Sofort, Nach 2 Sekunden, Nur von Hand), Bilder aus dem Internet (vom Server), Unterhaltung ganz aufklappen, Absender prüfen, „Abbestellen“ bei Newslettern |
| Schreiben | Senden zurücknehmen (Aus, 10, 20, 30 s), Nachfragen bei fehlendem Betreff, fehlendem Anhang, wegfallenden Empfängern (an), Zitat beim Antworten (Unter dem Text, Über dem Text, Ohne), Immer Lesebestätigung anfordern (aus) |
| Benachrichtigungen | Zustand, Konten, stumme Ordner, Betreff und Vorschau zeigen (an), Ton und Vibration (Android), Ruhezeiten (Browser), Testbenachrichtigung |
| Offline und Speicher | Fortschritt, Umfang je Konto, Anhänge, Platz, Startzeit |
| App-Sperre | Schalter (aus), Sperren nach dem Verlassen (Sofort, 1, 5, 15 Minuten) |

Steht am Server ein Wert, den die App nicht anbietet (zum Beispiel 45 Sekunden), zeigt sie ihn als zusätzliche gewählte Möglichkeit.

### 7.15 App-Sperre
Das Entsperren zeichnet Android (`BiometricPrompt` mit Geräte-PIN). Dahinter steht die Sperrseite: Dolde, „hmelj ist gesperrt“, „Neue Mails kommen weiter an.“, Knopf „Entsperren“. Keine Namen, keine Zahlen. Bei Rückkehr fragt die App sofort, nach Abbruch erst auf Antippen. Ist die Sperre an, ist der Inhalt in der App-Übersicht verdeckt. Hat das Handy keine Bildschirmsperre, ist der Schalter aus und darunter steht „Richte zuerst eine Bildschirmsperre in Android ein“.

### 7.16 Benachrichtigungen
Je Mail eine, gruppiert nach Konto. Titel: Absender. Text: Betreff, ausgeklappt mit Vorschau. Kontoname als Unterzeile. Knöpfe: Archivieren, Gelesen, Löschen. Mit App-Sperre oder abgeschalteter Vorschau: „Neue Mail in Privat“ ohne weiteren Inhalt. Die Knöpfe bleiben, nur „Löschen“ fehlt dann.

Der Zähler am App-Symbol braucht eine eigene stille Benachrichtigung („51 ungelesene Mails“). Sie hat die niedrigste Priorität und ist ab Werk an. Der Schalter dafür steht unter Darstellung (7.14). Ist er aus, verschwindet auch sie.

### 7.17 Anmeldung
Serveradresse, dann „Mit SSO anmelden“ (Hauptknopf), „oder“, Benutzername und Passwort mit „Mit Passwort anmelden“ (Zweitknopf). Die Knöpfe sind erst aktiv, wenn „hmelj gefunden“ dasteht. Der zweite Faktor ist eine eigene Seite mit einem Feld, Zifferntastatur und automatischem Absenden nach sechs Ziffern. Danach fragt der erste Start „Alle Mails aufs Handy laden?“.

### 7.18 Knöpfe, Chips, Schalter
- Je Seite ein gefüllter Hauptknopf (`ac`). Zweitknopf `as`/`ai`, dritter als reiner Text in `ai`. Höhe 48, über die volle Breite 52 bis 56 dp.
- Gefahr: Text in `dg`. Ein gefüllter roter Knopf (`dg`/`od`, 48 dp) steht nur in Dialogen, in denen etwas ausschließlich oder teilweise endgültig gelöscht wird. „Löschen“ in den Papierkorb bleibt Text.
- Chips 40 dp hoch, Tippfläche 48. Aus `s2`/`tx`, an `ac`/`oa`.
- Schalter 52 × 32 dp, die ganze Zeile ist antippbar.
- **Dialoge** nur für Fragen, die nicht rückgängig zu machen sind, oder für eine Auswahl. Der Knopf nennt die Folge: „Endgültig löschen“, nicht „OK“. Sie sind mindestens 336 dp breit, damit beide Knöpfe nebeneinander stehen.

### 7.19 Mehrfachauswahl und Listenmenü
- Kopf wird `as` bis unter die Statusleiste: Kreuz, „3 ausgewählt“, „Alle 9“ (alles im Ordner, auch nicht Geladenes), drei Punkte. Gewählte Zeilen auf `as`, der Personenkreis wird zum Haken auf `ac`. Das Blau reicht hinter Suchfeld und Chips bis an die obere Kante der Liste. Der Kopf wächst mit der Schriftgröße nur bis zum 1,3-Fachen.
- Unten ersetzt eine Leiste mit fünf Aktionen die Kontoleiste (gleiche Höhe): Archivieren, Später, Verschieben, Gelesen (oder Ungelesen, wenn alle gelesen sind), Löschen. Unter den drei Punkten: Markieren, Als Spam melden. In Archiv und Spam steht statt Archivieren „Posteingang“ bzw. „Kein Spam“. Die Knöpfe sind so breit wie ihr Text (mindestens 56 dp), der Rest verteilt sich dazwischen. Alle Beschriftungen haben dieselbe Größe, 13 bis 16 sp, je nach Platz.
- Der Schreiben-Knopf ist währenddessen weg. Nach einer Aktion endet die Auswahl.
- Ab 500 Mails fragt die App vorher nach („812 Mails archivieren?“). Der Server erledigt es als Aufgabe, der Fortschritt steht im Postausgang. Die Auswahl zählt Zeilen, die Rückfrage Mails. Sind es mehr Mails als Zeilen, steht dabei „Unterhaltungen zählen mit allen ihren Mails.“
- Drei Punkte der Mailliste: Mails auswählen, Alles als gelesen, Ordner stummschalten (oder wieder melden), Jetzt abgleichen. In Papierkorb und Spam zusätzlich Leeren.

### 7.20 Zeitblatt
Ein Blatt für Zurückstellen, Zeit ändern und Später senden: Titel, ein Satz, Zeilen mit Symbol, Name und Zeitpunkt rechts, Linie, „Datum und Uhrzeit wählen“ (Material-Auswahl für Tag, dann Uhrzeit).

- Zurückstellen: Heute später (in 3 Stunden, nur bis 19 Uhr), Morgen früh 08:00, Am Wochenende (Sa 08:00), Nächste Woche (Mo 08:00).
- Später senden: Heute später, Morgen früh 08:00, Morgen Nachmittag 13:00, Montag früh 08:00. Offline geplant: Satz „Der Server übernimmt, sobald er wieder da ist. Bis dahin steht sie im Postausgang.“
- In beiden gilt: Fällt eine Zeit mit einer anderen zusammen, entfällt die zweite.
- Zeit ändern: Der Betreff ist der Titel, darunter „Kommt bisher morgen um 08:00 Uhr zurück.“

## 8. Wortwahl

- Du. Kurze Hauptsätze, aus Sicht des Nutzers. Knöpfe sagen, was passiert.
- Uhrzeit `08:00`, mit Tag `Fr, 08:00`, ausgeschrieben „Montag, 4. Januar, 08:00 Uhr“. Zahlen mit Punkt: 41.280. Größen: 1,8 MB.
- Keine Ausrufezeichen, keine Entschuldigungen, keine Fehlernummern im Haupttext. Technisches steht unter „Einzelheiten“.
- Kleingeschrieben: hmelj.

| So | Nicht so |
|---|---|
| Mail | Nachricht, E-Mail |
| Wieder da | Aus der Zurückstellung zurück |
| Zurückstellen, Zurückgestellt | Schlummern, Snooze |
| Markieren (Stern) | Favorit, Flag |
| Postausgang | Outbox, Warteschlange |
| Geplant | Zeitversetzt |
| Nachfassen | Wiedervorlage |
| Merken, Gemerkt (Suche) | Speichern |
| Papierkorb | Gelöscht |
| auf dem Handy | im Cache, lokal |
| Abgleichen | Synchronisieren |
| Offline | Keine Internetverbindung |

## 9. Offline, Fehler, leere Zustände

### 9.1 Offline
1. Jede Aktion wirkt sofort und sieht genauso aus wie online. Kein Dialog, keine rote Farbe, kein Ladekreis.
2. Der einzige Hinweis ist die graue Zustandszeile. Antippen öffnet den Postausgang. Sie erscheint erst nach 5 Sekunden ohne Verbindung, damit sie nicht flackert.
3. Offline heißt „der Server antwortet nicht“, nicht nur „kein Netz“.
4. Was nur online geht (Einladung, Serversuche, alles im Browser), bleibt sichtbar und sagt beim Antippen warum.

### 9.2 Laden
- Gespeichertes erscheint sofort. Graue Platzhalterzeilen nur beim allerersten Start. Kein Ladekreis über einer ganzen Seite.
- Mail ohne gespeicherten Text: Kopf sofort, darunter drei graue Zeilen, nach 10 Sekunden der Hinweis aus der Tabelle.

### 9.3 Fehler
Reihenfolge immer: was ist passiert, was gilt jetzt, was kannst du tun. Der Fehler steht dort, wo er entstanden ist. Eine Aktion, die endgültig scheitert, wird sichtbar zurückgenommen und steht im Postausgang. Zusätzlich einmalig eine Leiste „Verschieben hat nicht geklappt“ [Ansehen].

| Lage | Text | Ausweg |
|---|---|---|
| Sitzung abgelaufen (Block über der Liste) | Bitte neu anmelden. Neue Mails warten auf dem Server. Alles Gespeicherte bleibt hier. | Anmelden |
| Mailtext fehlt | Der Text ist noch nicht auf dem Handy. Er lädt, sobald der Server wieder da ist. Archivieren und Verschieben geht trotzdem. | |
| Anhang lädt nicht | Der Anhang ist nicht auf dem Handy und der Server antwortet nicht. | Erneut versuchen |
| Senden gescheitert | Nicht gesendet: (Betreff). (Grund) | Bearbeiten |
| Handy voll | Laden angehalten, das Handy ist fast voll. Schon Gespeichertes bleibt. | Speicher ansehen |
| Server nicht gefunden | Unter dieser Adresse antwortet kein hmelj. Prüfe die Schreibweise. | |
| Anmeldung falsch | Benutzername oder Passwort stimmt nicht. | |
| Code falsch | Der Code passt nicht. Nimm den nächsten. | |
| Android bremst | Neue Mails kommen vielleicht zu spät. Android darf hmelj schlafen legen, um Akku zu sparen. | Akkusparen ausnehmen |

### 9.4 Leer
Mitte oben, `titleLarge` und ein Satz. Die Dolde nur im Posteingang, sonst das Symbol der Ansicht in 40 dp, `dm`.

| Ansicht | Titel | Satz |
|---|---|---|
| Posteingang | Nichts mehr offen | Als Nächstes kommt am Montag um 08:00 Uhr „…“ zurück. [Zurückgestellte ansehen] (ohne Zurückgestelltes entfällt beides) |
| Ordner | Dieser Ordner ist leer | |
| Filter an | Keine Mail passt zum Filter | [Filter ausschalten] |
| Zurückgestellt | Nichts zurückgestellt | Mit der Uhr schickst du eine Mail auf später. |
| Geplant | Nichts geplant | Beim Schreiben findest du „Später senden“ neben dem Sendeknopf. |
| Nachfassen | Nichts nachzufassen | Beim Schreiben kannst du dich erinnern lassen, wenn niemand antwortet. |
| Postausgang | Alles erledigt | Hier steht, was noch auf den Server wartet. |
| Suche | Nichts gefunden | [Auf dem Server weitersuchen], nur wenn noch nicht alles gespeichert ist |
| Vorlagen | Noch keine Vorlagen | [Im Browser anlegen] |

## 10. Bewegung

- Zeile verschwindet oder rückt nach: 200 ms. Blatt: Standard von Material 3. Seitenwechsel: 250 ms seitlich, der Kontowechsel ohne Bewegung.
- Vibrieren nur an der Wischschwelle und beim Beginn der Auswahl.
- Bei „Animationen entfernen“ in Android entfallen alle Übergänge. Die Farbstufen beim Wischen bleiben.

## 11. Barrierefreiheit

- Text mindestens 4,5:1, Symbole und Rahmen mindestens 3:1, in hell und dunkel. Die Tabellenwerte in Abschnitt 2 erfüllen das. Neue Paare prüfen.
- Farbe ist nie das einzige Zeichen: Wischen hat Symbol, Text und Seite. Ungelesen hat Punkt und fette Schrift. Konten haben Buchstaben und Namen.
- Schriftgröße von Android bis 200 %: Zeilen wachsen in der Höhe, nichts wird abgeschnitten. Ab 130 % rutscht in der Mailzeile die Zeit unter den Absender, im Kopf einer offenen Mail unter die Empfänger, in der Kontoleiste wächst nur der Name bis 16 sp. Aus Auswahlleisten werden dann Auswahlpunkte (7.14).
- TalkBack liest eine Mailzeile als eins: „Ungelesen. Nora Stein. Silvester: wer bringt was mit? 4 Mails. Heute 09:38. Mit Anhang.“ Aktionen stehen im Aktionsmenü. Der Haken bei „Wieder da“ ist ein eigenes Element: „Abhaken: (Betreff)“.
- Alle reinen Symbolknöpfe haben einen Namen, Konten „Privat, 4 ungelesen, ausgewählt“. Tagesüberschriften sind als Überschrift markiert. Die Rückgängig-Leiste wird angesagt.
- Alles, was über lange Drücken oder Wischen geht, gibt es auch als Knopf oder Menüpunkt.
- Querformat: gleicher Aufbau, Kontoleiste nur mit Quadraten (56 dp hoch). Beim Drehen bleiben Rollposition, Eingaben und offene Blätter erhalten.
