import { app, BrowserWindow, ipcMain, Menu, nativeImage } from 'electron'
import { existsSync } from 'fs'
import { join } from 'path'
import {
  getSettings,
  saveSettings,
  saveAccount,
  removeAccount,
  CaldavSettings,
  CaldavAccount
} from './store'
import {
  createEvent,
  deleteEvent,
  getCalendarEvents,
  syncCalendarEvents,
  listCalendars,
  testConnection,
  updateEvent
} from './caldav'
import type { CaldavAccountCredentials } from '../shared/types'
import {
  checkForUpdates,
  downloadUpdate,
  getAppVersion,
  initAutoUpdater,
  quitAndInstallUpdate,
  refreshUpdaterPrefs
} from './updater'
import type { CalendarEvent, RecurrenceEditScope } from '../shared/types'

let mainWindow: BrowserWindow | null = null

function resolveAppIcon(): string | undefined {
  const candidates = [
    join(__dirname, '../../build/icon.png'),
    join(__dirname, '../../resources/icon.png'),
    join(process.resourcesPath || '', 'icon.png')
  ]
  return candidates.find((path) => path && existsSync(path))
}

function createWindow(): BrowserWindow {
  const iconPath = resolveAppIcon()
  const win = new BrowserWindow({
    width: 1100,
    height: 780,
    minWidth: 800,
    minHeight: 600,
    title: 'CalDAV Sync',
    autoHideMenuBar: true,
    ...(iconPath ? { icon: iconPath } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })

  mainWindow = win
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'))
  }
  return win
}

function registerIpc(): void {
  ipcMain.handle('settings:get', () => getSettings())

  ipcMain.handle('settings:save', (_event, partial: Partial<CaldavSettings>) => {
    const next = saveSettings(partial)
    if (
      partial.autoCheckUpdates !== undefined ||
      partial.autoDownloadUpdates !== undefined ||
      partial.allowPrereleaseUpdates !== undefined
    ) {
      refreshUpdaterPrefs()
    }
    return next
  })

  ipcMain.handle('settings:saveAccount', (_event, account: Partial<CaldavAccount> & { id?: string }) =>
    saveAccount(account)
  )
  ipcMain.handle('settings:removeAccount', (_event, accountId: string) => removeAccount(accountId))

  ipcMain.handle('caldav:listCalendars', async (_event, accountId?: string) =>
    listCalendars(accountId)
  )
  ipcMain.handle(
    'caldav:testConnection',
    async (_event, target?: string | CaldavAccountCredentials) => testConnection(target)
  )
  ipcMain.handle(
    'caldav:getCalendarEvents',
    async (_event, rangeStart: string, rangeEnd: string) =>
      getCalendarEvents(rangeStart, rangeEnd)
  )
  ipcMain.handle(
    'caldav:syncCalendarEvents',
    async (
      _event,
      forceRefresh = false,
      rangeStart?: string,
      rangeEnd?: string
    ) =>
      syncCalendarEvents({
        forceRefresh: Boolean(forceRefresh),
        rangeStart,
        rangeEnd
      })
  )
  ipcMain.handle('caldav:createEvent', async (_event, event: CalendarEvent) => createEvent(event))
  ipcMain.handle(
    'caldav:updateEvent',
    async (_event, event: CalendarEvent, scope: RecurrenceEditScope = 'all') =>
      updateEvent(event, scope)
  )
  ipcMain.handle(
    'caldav:deleteEvent',
    async (_event, event: CalendarEvent, scope: RecurrenceEditScope = 'all') =>
      deleteEvent(event, scope)
  )

  ipcMain.handle('updater:getVersion', () => getAppVersion())
  ipcMain.handle('updater:check', async () => checkForUpdates())
  ipcMain.handle('updater:download', async () => downloadUpdate())
  ipcMain.handle('updater:quitAndInstall', () => {
    quitAndInstallUpdate()
  })
}

app.whenReady().then(() => {
  Menu.setApplicationMenu(null)

  if (process.platform === 'darwin') {
    const iconPath = resolveAppIcon()
    if (iconPath) {
      const image = nativeImage.createFromPath(iconPath)
      if (!image.isEmpty()) app.dock?.setIcon(image)
    }
  }

  registerIpc()
  initAutoUpdater(() => mainWindow)
  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
