# CalDAV Sync

Electron desktop CalDAV client for Linux (AppImage). Repo: [Kobelly/caldav-sync](https://github.com/Kobelly/caldav-sync).

## Features

- Connect with server URL, username, and password (app passwords supported)
- Day / work-week / week / month views with local cache + background sync
- Create / edit / delete / duplicate events (CalDAV write-back, optimistic queue)
- Tags, working hours, search, ICS export
- Recurring events (this occurrence vs series)
- Credentials stored locally via `electron-store`

## Install on CachyOS

### Recommended (GitHub updates)

In **CachyOS Package Installer** → AppImage → **From GitHub…** and paste:

```text
https://github.com/Kobelly/caldav-sync
```

The installer downloads the newest release AppImage and will offer updates when a newer GitHub Release appears.

### Local file

You can drag a downloaded `.AppImage` onto the AppImage page. That copies it to `~/Applications` and adds a menu entry.

- **CachyOS Package Installer** only watches GitHub for newer releases when the app was added with **From GitHub…**.
- Drag-installed builds can still update via **Settings → Updates** in the app (uses GitHub Releases + `latest-linux.yml`).

Release assets: [github.com/Kobelly/caldav-sync/releases](https://github.com/Kobelly/caldav-sync/releases)

Publish from a clean tree: `npm run publish:github`

## Sync notes

Editing (detail Save, drag, tags) syncs to the server when CalDAV is connected. Creates use `PUT` on the primary calendar; updates/deletes use the event `href` with `If-Match` when an etag is known.

- **412 Precondition Failed**: someone else changed the event — refresh and retry.
- Local edits queue in the background; the UI is not blocked on the server.
- Recurring: **This event** writes a `RECURRENCE-ID` exception (or `EXDATE` on delete); **All events** updates/deletes the series master.

## Auth notes

This client uses **HTTP Basic** auth only.

- Prefer an **app password** when the server supports it (Nextcloud, iCloud, etc.).
- **DavMail / Exchange**: DavMail often speaks NTLM to Exchange. Failed logins can lock the AD account. If you see `401` / NTLM failures, unlock the account in AD and verify DavMail accepts Basic from this app.

## Development

```bash
cd ~/Projects/caldav-client
npm install
npm run dev
```

| Command | Description |
|---------|-------------|
| `npm run dev` | Dev mode with Vite HMR |
| `npm run build` | Production build + Linux AppImage |
| `npm run release` | Typecheck + AppImage build |
| `npm run publish:github` | Build AppImage and publish GitHub Release |
| `npm start` | Preview the production renderer build |

AppImage output lands in `release/` as `caldav-sync-<version>-x86_64.AppImage`.

## CalDAV URL examples

- **Nextcloud**: `https://cloud.example.com/remote.php/dav`
- **Baikal / DAViCal**: your DAV root URL
- **iCloud**: `https://caldav.icloud.com` (app-specific password)

## Stack

Electron · electron-vite · TypeScript · tsdav · ical.js · electron-store
