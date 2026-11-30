# Swipe Clean Companion (Mac)

A small menu-bar app that lets the Swipe Clean phone app see the photos on this Mac, find copies
of phone photos, and move Mac copies to the Trash.

- **Download for another Mac:** https://aayushmk.github.io/swipe-clean/SwipeCleanCompanion-Mac.zip
  (macOS 13 or newer, Apple-chip or Intel). Unzip, drag **Swipe Clean Companion** to Applications and open it.
  It isn't notarized, so the first time macOS says it can't check it: click **Done**, then go to
  **System Settings → Privacy & Security**, scroll down and click **Open Anyway**.
- **Build:** `./build.sh` → `build/Swipe Clean Companion.app` (open it; it lives in the menu bar) and `dist/SwipeCleanCompanion-Mac.zip`.
- **Pair:** in the phone app tap **Your computer**, pick this Mac, type the 6-digit code from the menu bar.
- **What it shares:** the Photos app library (asks for Photos access once) and any folders you add from
  the menu. Only to phones you paired, only on your local network.
- **Security:** HTTPS with a self-signed certificate made on first launch; the phone pins its SHA-256
  fingerprint (announced over Bonjour and checked on every request). Pairing codes are single-use and
  change every 5 minutes. "Unpair all phones" in the menu revokes every phone.
- **Deleting:** folder files go to the Trash (Put Back works). Photos-library items go to Recently
  Deleted; macOS shows its own confirmation on the Mac.
- **Settings/keys:** `~/Library/Application Support/SwipeCleanCompanion/`.

API (all JSON, `Authorization: Bearer <token>` except `/info` and `/pair`):
`GET /info`, `POST /pair {code,name}`, `GET /items`, `GET /thumb?id=&size=`, `POST /trash {ids}`.
`POST /hash {ids}` → `{hashes: {id: sha256}, missing, cloud: {id: iCloud identifier}}` (SHA-256 of the original file; Photos-library items also report their iCloud Photos identifier, so the phone can tell one synced photo from two real copies). `GET /file?id=` streams the original file (used to play videos on the phone).
A Windows companion can implement the same API.
