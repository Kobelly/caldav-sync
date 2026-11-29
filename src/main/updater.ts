import { app, BrowserWindow } from 'electron'
import { autoUpdater, type UpdateInfo } from 'electron-updater'
import type { AppUpdateInfo, CaldavSettings, UpdateCheckResult } from '../shared/types'
import { getSettings, saveSettings } from './store'

let initialized = false
let checking: Promise<UpdateCheckResult> | null = null
let getMainWindow: (() => BrowserWindow | null) | null = null

function mapUpdateInfo(info: UpdateInfo): AppUpdateInfo {
  return {
    version: info.version,
    releaseName: info.releaseName,
    releaseNotes:
      typeof info.releaseNotes === 'string'
        ? info.releaseNotes
        : Array.isArray(info.releaseNotes)
          ? info.releaseNotes.map((n) => (typeof n === 'string' ? n : n.note)).join('\n')
          : null,
    releaseDate: info.releaseDate
  }
}

function applyUpdaterPrefs(settings: CaldavSettings = getSettings()): void {
  autoUpdater.autoDownload = Boolean(settings.autoDownloadUpdates)
  autoUpdater.autoInstallOnAppQuit = true
  autoUpdater.allowPrerelease = Boolean(settings.allowPrereleaseUpdates)
  autoUpdater.allowDowngrade = false
}

function send(channel: string, payload?: unknown): void {
  const win = getMainWindow?.()
  if (!win || win.isDestroyed()) return
  win.webContents.send(channel, payload)
}

export function getAppVersion(): string {
  return app.getVersion()
}

export function initAutoUpdater(windowGetter: () => BrowserWindow | null): void {
  if (initialized) return
  initialized = true
  getMainWindow = windowGetter

  autoUpdater.setFeedURL({
    provider: 'github',
    owner: 'Kobelly',
    repo: 'caldav-sync'
  })
  applyUpdaterPrefs()

  autoUpdater.on('checking-for-update', () => {
    send('updater:checking')
  })

  autoUpdater.on('update-available', (info) => {
    send('updater:available', mapUpdateInfo(info))
  })

  autoUpdater.on('update-not-available', () => {
    send('updater:not-available', { currentVersion: getAppVersion() })
  })

  autoUpdater.on('download-progress', (progress) => {
    send('updater:progress', {
      percent: progress.percent,
      transferred: progress.transferred,
      total: progress.total,
      bytesPerSecond: progress.bytesPerSecond
    })
  })

  autoUpdater.on('update-downloaded', (info) => {
    send('updater:downloaded', mapUpdateInfo(info))
  })

  autoUpdater.on('error', (err) => {
    send('updater:error', err instanceof Error ? err.message : String(err))
  })
}

export function refreshUpdaterPrefs(): void {
  applyUpdaterPrefs()
}

export async function checkForUpdates(): Promise<UpdateCheckResult> {
  const currentVersion = getAppVersion()
  if (!app.isPackaged && process.env.CALDAV_FORCE_UPDATER !== '1') {
    return { status: 'dev-disabled', currentVersion }
  }

  if (checking) return checking

  applyUpdaterPrefs()
  checking = (async () => {
    try {
      const result = await autoUpdater.checkForUpdates()
      saveSettings({ lastUpdateCheckAt: Date.now() })
      const info = result?.updateInfo
      if (result?.isUpdateAvailable && info) {
        return {
          status: 'available',
          update: mapUpdateInfo(info),
          currentVersion
        }
      }
      return { status: 'not-available', currentVersion }
    } catch (err) {
      return {
        status: 'error',
        message: err instanceof Error ? err.message : String(err),
        currentVersion
      }
    } finally {
      checking = null
    }
  })()

  return checking
}

export async function downloadUpdate(): Promise<AppUpdateInfo> {
  if (!app.isPackaged && process.env.CALDAV_FORCE_UPDATER !== '1') {
    throw new Error('Updates are only available in packaged builds')
  }
  applyUpdaterPrefs()
  // Ensure we know what to download
  const checked = await autoUpdater.checkForUpdates()
  if (!checked?.isUpdateAvailable || !checked.updateInfo) {
    throw new Error('No update available to download')
  }
  // Force download even if autoDownload is false
  const wasAuto = autoUpdater.autoDownload
  autoUpdater.autoDownload = true
  try {
    await autoUpdater.downloadUpdate()
  } finally {
    autoUpdater.autoDownload = wasAuto
  }
  return mapUpdateInfo(checked.updateInfo)
}

export function quitAndInstallUpdate(): void {
  autoUpdater.quitAndInstall(false, true)
}
