# Neue Version veröffentlichen

1. Versionsnummer erhöhen und hochladen:

   ```sh
   npm version 1.2.3
   git push --follow-tags
   ```

2. GitHub testet, baut das Docker-Image, startet es zur Probe und legt einen Entwurf für das Release an
   (`.github/workflows/version.yml`). Bisher sieht niemand etwas davon in der App.
3. Unter „Releases“ den Entwurf öffnen, den Text anpassen und veröffentlichen. Der Text erscheint in der App.
   Danach zeigt auch das Image `latest` auf die neue Version (`release.yml`).

## Einmalig beim ersten Mal

Nach dem ersten Bau das Paket `druckregal` auf GitHub öffentlich schalten (Package settings → Change visibility).
Sonst kann niemand das Docker-Image laden.
