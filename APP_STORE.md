# Submitting Swipe Clean to the App Store

Everything in the Xcode project is ready: privacy manifest, export compliance, iPhone-only, portrait-only, version 1.0 (build 1). A Release archive builds cleanly.

## 1. Before you open Xcode

- [ ] Paid Apple Developer Program membership ($99/year).
- [ ] `git pull`, then `npm install` and `npm run sync`.
- [ ] Open `ios/App/App.xcodeproj` → target **App** → **Signing & Capabilities** → set **Team** to your team.
- [ ] **Bundle ID:** the project uses `com.aayushmk.swipeclean`. It's already registered to Aayush's personal team, so App Store Connect may say it's taken. If so, change it to your own ID, for example `com.<yourname>.swipeclean`, in Signing & Capabilities. Nothing else in the code depends on it.

## 2. Create the app in App Store Connect

App Store Connect → Apps → **+** → New App

| Field | Value |
|---|---|
| Platform | iOS |
| Name | Swipe Clean (if it's taken: "Swipe Clean: Photo Cleaner") |
| Primary language | English (U.S.) |
| Bundle ID | the one from step 1 |
| SKU | swipeclean-ios |

## 3. Upload the build

1. In Xcode, select **Any iOS Device (arm64)**, then **Product → Archive**.
2. In the Organizer, choose **Distribute App** → **App Store Connect** → **Upload**.
3. Wait about 10–30 minutes for processing. Export compliance is already answered in `Info.plist`, so the build won't ask about encryption.
4. Install it through **TestFlight** and try it once on a real phone before you submit.

For the next upload, raise **Build** (1 → 2 …) in the target's General tab.

## 4. Store listing (ready to paste)

**Subtitle** (30 characters max)
> Swipe to clean your camera roll

**Promotional text**
> Thousands of photos, a few minutes a day. Swipe right to keep, left to delete, and get your storage back.

**Description**
> Swipe Clean turns clearing out your camera roll into something you can do in a few minutes a day.
>
> Swipe right to keep a photo, left to let it go. Changed your mind? Everything you delete waits in the app's bin for 10 days, so you can undo.
>
> Swipe Clean also finds the photos that waste the most space:
> • Duplicates and near-identical shots: keep the best one, clear the rest
> • Biggest first: the videos and photos taking up the most room
> • People: your photos grouped by who's in them, worked out on your phone
> • A daily goal and reminders to keep you going
>
> Got photos on your computer too? Install the free Swipe Clean Companion on your Mac or Windows PC to find copies between your phone and computer and clean up both.
>
> Private by design: no account, no ads, no tracking. Your photos never leave your devices.

**Keywords** (100 characters max)
> photo,cleaner,duplicate,delete,storage,swipe,gallery,camera roll,cleanup,space,video,organize

| Field | Value |
|---|---|
| Category | Photo & Video (secondary: Utilities) |
| Support URL | https://github.com/AayushMK/swipe-clean/issues |
| Marketing URL | https://aayushmk.github.io/swipe-clean/ |
| Privacy Policy URL | https://aayushmk.github.io/swipe-clean/privacy.html |
| Copyright | 2026 *your name* |
| Price | Free |
| Age rating | Answer "None" to everything → 4+ |

The listing must not mention Android or the web app; Apple rejects references to other platforms.

## 5. App Privacy ("nutrition label")

App Store Connect → App Privacy → **Data Not Collected**. Nothing is sent to any server. The only connection is to the user's own computer on their own Wi-Fi, which Apple doesn't count as collection.

## 6. Screenshots

Required: **6.9-inch iPhone**, 1320 × 2868 (or 1290 × 2796), at least 3, up to 10. A 6.9" simulator (iPhone 17 Pro Max) gives the right size with ⌘S. Suggested shots:

1. The swipe screen, mid-swipe
2. Duplicates
3. Biggest first
4. The photo grid
5. People
6. The daily goal

The app is iPhone-only, so no iPad screenshots are needed.

## 7. Notes for App Review

> Swipe Clean helps users delete unwanted photos. No account or login is needed.
>
> To test: allow full photo library access, then swipe right to keep and left to delete. Deleted photos go to the in-app bin; "Delete all now" in the bin asks iOS to delete them, and iOS shows its own confirmation.
>
> The Local Network permission is used only for the optional Swipe Clean Companion app on the user's Mac/PC (free download from our website). The rest of the app works without it.
>
> Background refresh is used only for the optional "Only on days I take lots of photos" reminder setting: it counts photos taken that day, on the device, to decide whether to show a local notification.
>
> All processing (duplicate detection, face grouping) happens on the device. No data is collected.

Tip: use a test phone with plenty of photos, including some duplicates, so the reviewer sees the features working.

## 8. Submit

Choose the build → **Add for Review** → **Submit**. Choose manual release if you want to pick the launch day.

After it's live, update the iPhone card on the website (`site/index.html`, the "Coming to the App Store" section) with the App Store link and redeploy with `npm run deploy`.
