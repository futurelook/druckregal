# Druckregal

[English](README.md)

Webapp zum Verwalten von 3D-Druck-Dateien.

- 3D-Vorschau für STL, OBJ, 3MF und G-Code (Schicht für Schicht), Vorschaubilder automatisch
- Ordner, Tags, Notizen, Suche und Filter
- Mehrere Dateien auf einmal verschieben, taggen, einreihen oder löschen
- Warteschlange mit Druckzeit und Filamentbedarf
- Papierkorb, Einkaufsliste für Filament, Herkunft je Modell (Link, Ersteller, Lizenz)
- Statistik: Drucke, Filament, Druckzeit, Kosten und Fehlerquote
- Druck-Historie mit Drucker, Material, Verbrauch, Dauer, Ergebnis und Fotos
- Druckzeit, Filamentverbrauch und Schichthöhe automatisch aus G-Code und 3MF
- Projekte: STL, 3MF und G-Code eines Modells als ein Eintrag mit gemeinsamer Historie
- Filamentlager mit Restmenge, Kosten je Druck und bis zu 4 Fotos je Spule
- Erinnerung, wenn eine Spule wieder in den Trockner sollte
- Drucker-Anbindung: Status, Hochladen und Druckstart für Bambu Lab, Klipper und OctoPrint
- Upload per Drag & Drop **und** Einlesen vorhandener Ordner
- Weitere Typen (STEP, BGCode, SCAD, F3D) werden verwaltet, aber nicht in 3D angezeigt
- Oberfläche auf Deutsch und Englisch, umschaltbar ganz unten auf der Seite

![Dateien](docs/dateien.png)

| 3D-Vorschau und Drucke | Statistik | Filament |
|---|---|---|
| ![Vorschau](docs/vorschau.png) | ![Statistik](docs/statistik.png) | ![Filament](docs/filament.png) |

## Installieren

| | Geeignet für | Aktualisieren |
|---|---|---|
| [Mit Docker](#mit-docker) | NAS, Heimserver, Raspberry Pi (64 Bit) | ein Befehl |
| [Ohne Docker](#ohne-docker) | Windows, macOS, Linux | Knopf in der App |

### Mit Docker

Einen Ordner anlegen, die Datei [docker-compose.yml](docker-compose.yml) hineinlegen und dort ausführen:

```sh
docker compose up -d
```

Dann `http://<server>:8080` öffnen. Die Ordner `library` und `data` entstehen neben der Datei.

**Arcane, Portainer und ähnliche:** ein neues Projekt (Stack) anlegen, den Inhalt von `docker-compose.yml` einfügen und
starten. Statt `./library` und `./data` am besten volle Pfade wie `/opt/druckregal/library` eintragen, dann findest du die
Ordner leicht wieder.

Eigene Pfade, Passwort und Benutzer lassen sich in einer Datei `.env` neben `docker-compose.yml` setzen:

```ini
LIBRARY_PATH=/mnt/3d-dateien
DATA_PATH=/opt/druckregal/data
APP_PASSWORD=hier-ein-passwort
PUID=1000
PGID=1000
TZ=Europe/Berlin
```

Die App läuft als Benutzer PUID:PGID, den eigenen zeigt der Befehl `id`. Beim Start übergibt der Container diesem Benutzer
den Datenordner und, falls er root gehört, den Bibliotheksordner selbst. Vorhandene Dateien in der Bibliothek bleiben unverändert.
Steht im Log, dass Druckregal in einen Ordner nicht schreiben darf (häufig bei NAS-Freigaben), steht der passende Befehl dabei.
Enthält deine Compose-Datei noch eine Zeile `user:` (bis Version 1.2.0), werden die Rechte nur geprüft, nicht geändert.

Mit gesetztem `APP_PASSWORD` fragt der Browser nach einer Anmeldung
(Benutzername beliebig). Ohne Passwort kann jeder im Heimnetz die App benutzen. Nicht ohne HTTPS ins Internet stellen.

Aktualisieren:

```sh
docker compose pull
docker compose up -d
```

### Ohne Docker

1. [Node.js](https://nodejs.org) in Version 24 oder neuer installieren.
2. Unter [Releases](https://github.com/futurelook/druckregal/releases/latest) „Source code (zip)“ laden und entpacken.
3. In diesem Ordner ein Terminal öffnen und ausführen:

```sh
npm install --omit=dev
npm start
```

Dann `http://localhost:8080` öffnen. Die App läuft, solange das Terminal offen ist, und ist nur auf diesem Rechner
erreichbar. Fürs Heimnetz die Umgebungsvariable `HOST=0.0.0.0` setzen, am besten zusammen mit `APP_PASSWORD`.
Die Dateien liegen in `library`, die Datenbank in `data`.

## Gut zu wissen

- Die Bibliothek wird alle 10 Minuten und über „Neu einlesen“ eingelesen.
- Verschobene oder umbenannte Dateien werden am Inhalt erkannt, Tags und Historie bleiben.
- Neue Ordner legst du über „Neuer Ordner“ an, Unterordner mit Schrägstrich (`Haushalt/Küche`).
  Uploads landen im gerade gewählten Ordner.
- **Ordner umbenennen oder löschen:** Ordner links wählen. Beim Umbenennen kannst du ihn auch verschieben (`Neu/Küche`).
  Liegen darin Dateien, die Druckregal nicht kennt, wird der Ordner nicht gelöscht.
- **Warteschlange:** „Gedruckt“ trägt ein Exemplar in die Historie ein. Die Spulen werden in der Reihenfolge der Liste
  verplant.
- „Löschen“ legt die Datei in den Papierkorb (`data/trash`), Tags und Historie bleiben. Erst „Endgültig löschen“ entfernt beides.
- **Herkunft:** Ersteller und Lizenz liest die App aus 3MF-Dateien (z. B. von MakerWorld). Eigene Angaben gelten für das ganze Projekt.
- **Backup:** Im Reiter „Backup“ ein oder mehrere Ziele eintragen (Festplatte, NAS, Ordner von OneDrive oder Google
  Drive für Desktop). Gesichert wird täglich, solange die App läuft; Zugangscodes der Drucker sind nicht enthalten.
  Jede Installation braucht ihr eigenes Ziel. Auf einem neuen Rechner dasselbe Ziel eintragen und „Wiederherstellen“.
  Mit Docker muss das Ziel als weiteres Volume eingebunden sein, z. B. `/mnt/nas/backup:/backup`.

## Updates

Druckregal fragt einmal am Tag bei GitHub nach, ob es eine neue Version gibt, und zeigt dann oben einen Hinweis. Dabei
werden keine Daten aus der App übertragen. Abschalten lässt sich das ganz unten unter „Version und Updates“.

- **Ohne Docker:** „Jetzt aktualisieren“ sichert die Datenbank (`data/druckregal.db.vor-update-…`), tauscht die
  Programmdateien aus und startet neu. Startet die neue Version nicht, kommt die alte samt Datenbank zurück.
- **Docker oder Git:** Die App zeigt nur den Hinweis und die nötigen Befehle.

## Druckdaten, Projekte, Filament

- **Druckdaten** stammen aus dem Slicer. Cura nennt nur die Filamentlänge; das Gewicht wird dann mit 1,75 mm
  Durchmesser geschätzt und mit „ca.“ gekennzeichnet (ohne Materialangabe wie PLA).
- **Projekte** bündelst du in der Dateiansicht; Dateien mit ähnlichem Namen werden vorgeschlagen. Die Dateien
  bleiben an ihrem Platz. Tags und Notizen gehören weiter zur einzelnen Datei.
- **Filament:** Der Rest einer Spule sinkt mit jedem Druck, dem sie zugeordnet ist, auch bei „Läuft / offen“.
  Nach einem Fehldruck den Verbrauch im Eintrag anpassen. Den Rest kannst du jederzeit von Hand setzen.
- **Gewicht anpassen:** Rest direkt eingeben oder die Spule wiegen. Mit hinterlegtem Leergewicht rechnet die App den
  Rest aus. „Gleiche Spule nochmal“ legt eine weitere Spule derselben Sorte an, leere Spulen kommen ins Archiv.
- **Fotos:** Das vorderste Foto ist das Titelbild in der Spulenliste, mit „‹“ rückt ein Foto nach vorn. Am Handy öffnet
  „Foto aufnehmen“ gleich die Kamera.
- **Trocknung:** „Getrocknet“ in der Spulenansicht merkt sich das Datum. Mit einer Frist in Tagen zeigt die Spulenliste,
  welche Spulen fällig sind; ohne Datum zählt die Frist ab dem Anlegen der Spule.
- **Etiketten** (70 × 30 mm) tragen einen QR-Code, der die Spule öffnet. Trag dafür die Adresse ein, unter der die App
  im Heimnetz erreichbar ist; `localhost` funktioniert auf dem Handy nicht.
- Die App gleicht sich nicht mit Spoolman ab. Pflege den Bestand nur an einer Stelle.
- Vor einer Umstellung der Datenbank legt die App eine Kopie an (`data/druckregal.db.vor-version-…`).

## Drucker einrichten

Im Reiter „Drucker“ hinzufügen. Der Server muss den Drucker im Netzwerk erreichen. Am besten die IP-Adresse
eintragen, Namen wie `octopi.local` funktionieren im Docker-Container meist nicht.

| Typ | Nötig | Sendet |
|---|---|---|
| Bambu Lab | IP-Adresse, Seriennummer, Zugangscode, SD-Karte | geslicte 3MF (`.gcode.3mf`) |
| Klipper | Moonraker-Adresse, z. B. `http://192.168.1.50:7125` | G-Code |
| OctoPrint | Adresse und API-Schlüssel | G-Code |

- Gesendet wird nur, wenn der Drucker frei ist. Ein gestarteter Druck landet als „Läuft / offen“ in der
  Historie; das Ergebnis trägst du danach selbst ein.
- **Bambu:** Neuere Firmware nimmt Druckbefehle nur im LAN-Modus mit Entwicklermodus an. Der LAN-Modus trennt
  den Drucker von der Bambu-Cloud und der Handy-App.
- **AMS:** Fächer in der Reihenfolge der Filamente im Projekt angeben, `0` für unbenutzte. Leer = externe Spule.
- Zugangscodes liegen unverschlüsselt in der Datenbank im Datenordner. Wer die App öffnen kann, kann auch
  drucken, daher am besten `APP_PASSWORD` setzen.

## Tests

```sh
npm test
```

Wie eine neue Version entsteht, steht in [docs/VEROEFFENTLICHEN.md](docs/VEROEFFENTLICHEN.md).

## Lizenz

[MIT](LICENSE)
