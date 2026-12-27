# Druckregal

[Deutsch](README.de.md)

A self-hosted web app for managing your 3D printing files. The name is German for “print shelf”.

- 3D preview for STL, OBJ, 3MF and G-code (layer by layer), with automatic thumbnails
- Folders, tags, notes, search and filters
- Move, tag, queue or delete several files at once
- Print queue with print time and filament needed
- Trash, filament shopping list, origin of each model (link, creator, license)
- Statistics: prints, filament, print time, cost and failure rate
- Print history with printer, material, usage, duration, result and photos
- Print time, filament usage and layer height read automatically from G-code and 3MF
- Projects: the STL, 3MF and G-code of one model as a single entry with a shared history
- Filament inventory with remaining amount, cost per print and up to 4 photos per spool
- Reminder when a spool should go back into the dryer
- Printer connection: status, upload and print start for Bambu Lab, Klipper and OctoPrint
- Upload by drag and drop **and** scanning of existing folders
- Other types (STEP, BGCode, SCAD, F3D) are managed but not shown in 3D
- Interface in English and German, switchable at the bottom of the page

The printer connection has only been tested with simulated printers so far. Feedback is welcome.

![Files](docs/en/dateien.png)

| 3D preview and prints | Statistics | Filament |
|---|---|---|
| ![Preview](docs/en/vorschau.png) | ![Statistics](docs/en/statistik.png) | ![Filament](docs/en/filament.png) |

<a name="installieren"></a>

## Installation

| | Good for | Updating |
|---|---|---|
| [With Docker](#with-docker) | NAS, home server, Raspberry Pi (64-bit) | one command |
| [Without Docker](#without-docker) | Windows, macOS, Linux | a button in the app |

### With Docker

Create a folder, put [docker-compose.yml](docker-compose.yml) in it and run there:

```sh
docker compose up -d
```

Then open `http://<server>:8080`. The folders `library` and `data` are created next to the file.

**Arcane, Portainer and similar:** create a new project (stack), paste the contents of `docker-compose.yml` and start it.
Replace `./library` and `./data` with full paths such as `/opt/druckregal/library` so you can find the folders easily.

You can set your own paths, password, user and time zone in a file called `.env` next to `docker-compose.yml`:

```ini
LIBRARY_PATH=/mnt/3d-files
DATA_PATH=/opt/druckregal/data
APP_PASSWORD=choose-a-password
PUID=1000
PGID=1000
TZ=Europe/London
```

The app runs as the user PUID:PGID; the `id` command shows yours. At startup, the container gives this user the data folder
and, if it belongs to root, the library folder itself. Files already in your library are left unchanged.
If the log says that Druckregal cannot write to a folder (common with NAS shares), it also shows the command that fixes it.
If your compose file still contains a `user:` line from version 1.2.0 or older, permissions are only checked, not changed.

With `APP_PASSWORD` set, the browser asks for a login (any user name works).
Without a password, anyone on your home network can use the app. Do not expose it to the internet without HTTPS.

To update:

```sh
docker compose pull
docker compose up -d
```

### Without Docker

1. Install [Node.js](https://nodejs.org) version 24 or newer.
2. Under [Releases](https://github.com/futurelook/druckregal/releases/latest), download “Source code (zip)” and unpack it.
3. Open a terminal in that folder and run:

```sh
npm install --omit=dev
npm start
```

Then open `http://localhost:8080`. The app runs as long as the terminal is open and can only be reached from this
computer. To use it on your home network, set the environment variable `HOST=0.0.0.0`, ideally together with
`APP_PASSWORD`. Files are stored in `library`, the database in `data`.

## Good to know

- The library is scanned every 10 minutes and whenever you click “Rescan”.
- Moved or renamed files are recognized by their content, so tags and history are kept.
- Create folders with “New folder”, and subfolders with a slash (`Household/Kitchen`).
  Uploads go into the folder that is currently selected.
- **Renaming or deleting a folder:** select it on the left. Renaming can also move it (`New/Kitchen`).
  If it contains files Druckregal does not know, the folder is not deleted.
- **Queue:** “Printed” logs one copy in the history. Spools are allocated in the order of the list.
- “Delete” moves a file to the trash (`data/trash`) and keeps its tags and history. Only “Delete permanently” removes both.
- **Origin:** creator and license are read from 3MF files (e.g. from MakerWorld). What you enter yourself applies to the
  whole project.
- **Backup:** add one or more destinations in the “Backup” tab (hard drive, NAS, a OneDrive or Google Drive for desktop
  folder). Backups run daily while the app is running; printer access codes are not included. Each installation needs its
  own destination. On a new computer, add the same destination and click “Restore”.
  With Docker, the destination has to be mounted as an additional volume, e.g. `/mnt/nas/backup:/backup`.
- Prices are shown in euros.

## Updates

Once a day, Druckregal asks GitHub whether there is a new version and then shows a notice at the top. No data from the
app is transmitted. You can turn this off at the bottom of the page under “Version and updates”.

- **Without Docker:** “Update now” backs up the database (`data/druckregal.db.vor-update-…`), replaces the program files
  and restarts. If the new version does not start, the old one comes back together with its database.
- **Docker or Git:** the app only shows the notice and the commands you need.

## Print data, projects, filament

- **Print data** comes from the slicer. Cura only states the filament length; the weight is then estimated for a diameter
  of 1.75 mm and marked “approx.” (without a material such as PLA).
- **Projects** are bundled in the file view; files with similar names are suggested. The files stay where they are.
  Tags and notes still belong to the individual file.
- **Filament:** the remaining amount goes down with every print assigned to a spool, including “Running / open”.
  After a failed print, correct the usage in its entry. You can set the remaining amount by hand at any time.
- **Adjust weight:** enter the remaining amount or weigh the spool. If the empty weight is known, the app works out the
  rest. “Add another like this” adds a further spool of the same kind; empty spools go to the archive.
- **Photos:** the first photo is the cover in the spool list; “‹” moves a photo forward. On a phone, “Take photo” opens the
  camera right away.
- **Drying:** “Dried” in the spool view stores the date. With an interval in days, the spool list shows which spools are
  due; without a date, the interval counts from the day the spool was added.
- **Labels** (70 × 30 mm) carry a QR code that opens the spool. Enter the address at which the app can be reached on your
  home network; `localhost` does not work on a phone.
- The app does not sync with Spoolman. Keep your inventory in one place only.
- Before changing the database format, the app makes a copy (`data/druckregal.db.vor-version-…`).

## Setting up printers

Add them in the “Printers” tab. The server must be able to reach the printer on the network. It is best to enter the IP
address, as names like `octopi.local` usually do not work inside a Docker container.

| Type | Required | Sends |
|---|---|---|
| Bambu Lab | IP address, serial number, access code, SD card | sliced 3MF (`.gcode.3mf`) |
| Klipper | Moonraker address, e.g. `http://192.168.1.50:7125` | G-code |
| OctoPrint | address and API key | G-code |

- Files are only sent when the printer is free. A started print appears in the history as “Running / open”; you enter the
  result yourself afterwards.
- **Bambu:** recent firmware only accepts print commands in LAN mode with developer mode. LAN mode disconnects the printer
  from the Bambu cloud and the mobile app.
- **AMS:** list the slots in the order of the filaments in the project, `0` for unused ones. Empty = external spool.
- Access codes are stored unencrypted in the database in the data folder. Anyone who can open the app can also print, so
  it is best to set `APP_PASSWORD`.

## Tests

```sh
npm test
```

How a new version is made is described in [docs/VEROEFFENTLICHEN.md](docs/VEROEFFENTLICHEN.md) (German). Translations are
in [public/en.js](public/en.js).

## License

[MIT](LICENSE)
