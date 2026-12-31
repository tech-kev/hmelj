#!/usr/bin/env bash
# Misst die App mit vielen erzeugten Mails (Build-Typ „messung“, so schnell wie Release).
#
#   ANDROID_SERIAL=emulator-5578 scripts/messen.sh [Anzahl Mails]
#
# Die Mails werden nur beim ersten Lauf erzeugt. Neu füllen: App vorher deinstallieren.
# Werte vom Emulator taugen zum Vergleich untereinander, nicht als Aussage über ein Handy.
set -euo pipefail
cd "$(dirname "$0")/.."

COUNT=${1:-200000}
APP=com.hmelj.app.messung
APK=app/build/outputs/apk/messung/app-messung.apk
: "${ANDROID_SERIAL:?ANDROID_SERIAL setzen, damit kein fremdes Gerät getroffen wird}"
export ANDROID_SERIAL

# Startet die Aufgabe und wartet auf ihr FERTIG im Log.
task() {
  adb logcat -c
  adb shell am start -W -n "$APP/com.hmelj.app.beispiel.MessActivity" --es was "$1" --ei zahl "$COUNT" >/dev/null
  until adb logcat -d -s HmeljMessung:I -v raw | grep -q '^FERTIG'; do sleep 3; done
  adb logcat -d -s HmeljMessung:I -v raw | grep -vE '^[0-9]+ Mails|^-'
}

installed=$(adb shell pm list packages "$APP")
adb install -r "$APK" >/dev/null
[ -n "$installed" ] || task fuellen
# Wie nach einer Installation aus dem Store samt Baseline Profile, nicht im schnellsten Zustand.
adb shell cmd package compile -m speed-profile -f "$APP" >/dev/null
task messen

echo "== Kaltstart, 11 Läufe, der erste zählt nicht"
times=()
for i in $(seq 0 10); do
  adb shell am force-stop "$APP"
  sleep 2
  adb logcat -c
  first=$(adb shell am start -W -n "$APP/com.hmelj.app.MainActivity" | sed -n 's/^TotalTime: //p' | tr -d '\r')
  sleep 2
  full=$(adb logcat -d -s ActivityTaskManager:I | sed -n "s/.*Fully drawn .*$APP[^:]*: +\(.*\)ms.*/\1/p" | tail -1 | sed 's/s/ * 1000 + /')
  full=$((${full:-0}))
  echo "erstes Bild $first ms, Liste sichtbar $full ms"
  [ "$i" = 0 ] || times+=("$full")
done
printf '%s\n' "${times[@]}" | sort -n | sed -n '5p;6p' | paste -sd' ' | awk '{print "ERGEBNIS Kaltstart bis zur Liste: Median " ($1+$2)/2 " ms"}'

echo "== Blättern, 40 schnelle Wischer"
read -r width height < <(adb shell wm size | tail -1 | sed 's/.*: //; s/x/ /' | tr -d '\r')
adb shell dumpsys gfxinfo "$APP" reset >/dev/null
for _ in $(seq 40); do
  adb shell input swipe $((width / 2)) $((height * 7 / 10)) $((width / 2)) $((height * 3 / 10)) 150
done
frames=$(adb shell dumpsys gfxinfo "$APP")
# Auf langsamen Geräten wird aus einem Wischer ein Antippen. Dann wäre eine Mail gemessen und nicht die Liste.
if adb exec-out uiautomator dump /dev/tty | grep -q 'resource-id="mailliste"'; then
  grep -E "Total frames|Janky frames:|[0-9]th percentile" <<<"$frames" | sort -u
else
  echo "UNGÜLTIG: Die Liste ist nicht mehr zu sehen"
fi
echo "== Speicher"
adb shell dumpsys meminfo "$APP" | grep -E "TOTAL PSS" || true
