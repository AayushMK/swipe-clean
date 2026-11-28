# Swipe Clean Companion for Windows

Lets the Swipe Clean phone app (iPhone or Android) see the photos on a Windows PC, find photos that are on both the phone and the PC, and send the extra copies to the PC's Recycle Bin.

Nothing is uploaded anywhere. Photos only travel over your home Wi-Fi, between this PC and the phones you pair with it.

It speaks the same protocol as the Mac companion ([../companion-mac/README.md](../companion-mac/README.md)), so the phone app works with both without changes.

## Download for a PC (no install)

**Download:** https://aayushmk.github.io/swipe-clean/SwipeCleanCompanion-Windows.zip

`./build-windows.sh` (run on a Mac or Linux) makes `dist/SwipeCleanCompanion-Windows.zip`, about 51 MB. It carries Windows' own `node.exe` (the official nodejs.org build, checked against its SHA-256 list) and the Windows build of sharp. On the PC:

1. Unzip it anywhere and double-click **Start Swipe Clean Companion**. The file isn't signed, so Windows SmartScreen may warn first: click **More info**, then **Run anyway**.
2. Allow it on **Private networks** when Windows Firewall asks.
3. The pairing page opens in the browser.

## Run it from source

You need [Node.js](https://nodejs.org) 20 or newer.

```bat
cd companion-windows
npm install
npm start
```

A page opens in your browser at http://localhost:8788. It shows:

- the 6-digit pairing code (single use, changes every 5 minutes),
- the folders the phone can see (Pictures and OneDrive\Pictures to start with; **Add a folder** opens the Windows folder picker),
- the phones that are paired, and **Unpair all phones**.

The first time it runs, Windows Firewall asks whether Node.js may use the network. Allow it on **Private networks**, or the phone can't find the PC.

Keep the window open while you use the phone app.

## Pair a phone

1. In Swipe Clean, tap **Your computer** on the home screen.
2. Keep the phone on the same Wi-Fi as the PC.
3. Tap the PC's name under **Connect another computer** and type the code from the page.

After that, **Browse photos** shows the PC's photos, and **Find copies** lists photos that are on both. Extra copies on the PC start selected. **Delete selected copies** sends them to the Recycle Bin, so you can still restore them there.

## How it works

- HTTPS on port 8787 with a self-signed certificate made on first run. The phone remembers the certificate's SHA-256 fingerprint when it pairs and refuses any other certificate later.
- Announced on the local network over Bonjour/mDNS as `_swipeclean._tcp`, with the fingerprint in the TXT record.
- Photos come from the chosen folders, scanned recursively. Capture dates and picture sizes come from EXIF (exifr) and are cached. Thumbnails are made with sharp.
- **Find identical copies** asks for SHA-256 fingerprints (`POST /hash`) of files whose size also exists on the other device; equal fingerprints mean byte-for-byte identical files. Fingerprints are cached with each file's size and modified time. Files under an `iCloud Photos` folder are marked as synced and left out, since deleting one deletes it from iCloud too.
- `GET /file?id=` streams the original file, so the phone can play this PC's videos.
- Deleting uses Windows' own Recycle Bin (`Microsoft.VisualBasic.FileIO.FileSystem.DeleteFile` with `SendToRecycleBin`), so files can be restored.
- Settings, the certificate, paired phones (only a hash of each token is stored) and `companion.log` are in `%APPDATA%\SwipeCleanCompanion`.

## Settings for testing

| Variable | Default | What it does |
| --- | --- | --- |
| `SWIPECLEAN_PORT` | 8787 | Port the phone connects to |
| `SWIPECLEAN_UI_PORT` | 8788 | Port of the local pairing page |
| `SWIPECLEAN_NAME` | the PC's name | Name shown on the phone |
| `SWIPECLEAN_NO_BROWSER` | (unset) | Set to `1` to skip opening the browser |
| `SWIPECLEAN_TEST_CODE` | (unset) | A fixed pairing code that never expires. For testing only |

It also runs on a Mac, for testing. There, settings go in `~/.swipeclean-companion-windows` and deletes go to the Trash. To run it next to the Mac companion, give it other ports:

```bash
SWIPECLEAN_PORT=8790 SWIPECLEAN_UI_PORT=8791 SWIPECLEAN_NAME=Test-PC npm start
```
