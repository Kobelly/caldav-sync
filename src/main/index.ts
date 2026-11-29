import { app, BrowserWindow, ipcMain, Menu, nativeImage } from 'electron'
import { existsSync } from 'fs'
import { join } from 'path'
import { getSettings, saveSettings, CaldavSettings } from './store'
import {
  createEvent,
  deleteEvent,
  syncCalendarEvents,
  listCalendars,
  testConnection,
  updateEvent
} from './caldav'
import type { CalendarEvent, RecurrenceEditScope } from '../shared/types'

function resolveAppIcon(): string | undefined {
  const candidates = [
    join(__dirname, '../../build/icon.png'),
    join(__dirname, '../../resources/icon.png'),
    join(process.resourcesPath || '', 'icon.png')
  ]
  return candidates.find((path) => path && existsSync(path))
}

function createWindow(): void {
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

  if (process.env.ELECTRON_RENDERER_URL) {
    win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

function registerIpc(): void {
  ipcMain.handle('settings:get', () => {
    const settings = getSettings()
    // Never send password hash elsewhere; renderer needs it for the form
    return settings
  })

  ipcMain.handle('settings:save', (_event, partial: Partial<CaldavSettings>) => {
    return saveSettings(partial)
  })

  ipcMain.handle('caldav:listCalendars', async () => {
    return listCalendars()
  })

  ipcMain.handle('caldav:testConnection', async () => {
    return testConnection()
  })

  ipcMain.handle('caldav:syncCalendarEvents', async (_event, forceRefresh = false) => {
    return syncCalendarEvents({ forceRefresh: Boolean(forceRefresh) })
  })

  ipcMain.handle('caldav:createEvent', async (_event, event: CalendarEvent) => {
    return createEvent(event)
  })

  ipcMain.handle(
    'caldav:updateEvent',
    async (_event, event: CalendarEvent, scope: RecurrenceEditScope = 'all') => {
      return updateEvent(event, scope)
    }
  )

  ipcMain.handle(
    'caldav:deleteEvent',
    async (_event, event: CalendarEvent, scope: RecurrenceEditScope = 'all') => {
      return deleteEvent(event, scope)
    }
  )
}

app.whenReady().then(() => {
  // No File/Edit/View chrome — this is a single-window calendar app.
  Menu.setApplicationMenu(null)

  if (process.platform === 'darwin') {
    const iconPath = resolveAppIcon()
    if (iconPath) {
      const image = nativeImage.createFromPath(iconPath)
      if (!image.isEmpty()) app.dock?.setIcon(image)
    }
  }

  registerIpc()
  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
