import { contextBridge, ipcRenderer, IpcRendererEvent } from 'electron'
import type {
  AppUpdateInfo,
  CalendarEvent,
  CalendarEventsResult,
  CalendarInfo,
  CaldavAccount,
  CaldavAccountCredentials,
  CaldavSettings,
  CalendarSyncResult,
  CaldavWriteResult,
  RecurrenceEditScope,
  UpdateCheckResult
} from '../shared/types'

export type UpdateProgress = {
  percent: number
  transferred: number
  total: number
  bytesPerSecond: number
}

const api = {
  getSettings: (): Promise<CaldavSettings> => ipcRenderer.invoke('settings:get'),
  saveSettings: (partial: Partial<CaldavSettings>): Promise<CaldavSettings> =>
    ipcRenderer.invoke('settings:save', partial),
  saveAccount: (account: Partial<CaldavAccount> & { id?: string }): Promise<CaldavSettings> =>
    ipcRenderer.invoke('settings:saveAccount', account),
  removeAccount: (accountId: string): Promise<CaldavSettings> =>
    ipcRenderer.invoke('settings:removeAccount', accountId),
  listCalendars: (accountId?: string): Promise<CalendarInfo[]> =>
    ipcRenderer.invoke('caldav:listCalendars', accountId),
  testConnection: (
    target?: string | CaldavAccountCredentials
  ): Promise<{ ok: true; calendars: CalendarInfo[] }> =>
    ipcRenderer.invoke('caldav:testConnection', target),
  getCalendarEvents: (rangeStart: string, rangeEnd: string): Promise<CalendarEventsResult> =>
    ipcRenderer.invoke('caldav:getCalendarEvents', rangeStart, rangeEnd),
  syncCalendarEvents: (
    forceRefresh = false,
    rangeStart?: string,
    rangeEnd?: string
  ): Promise<CalendarSyncResult> =>
    ipcRenderer.invoke('caldav:syncCalendarEvents', forceRefresh, rangeStart, rangeEnd),
  createEvent: (event: CalendarEvent): Promise<CaldavWriteResult> =>
    ipcRenderer.invoke('caldav:createEvent', event),
  updateEvent: (
    event: CalendarEvent,
    scope: RecurrenceEditScope = 'all'
  ): Promise<CaldavWriteResult> => ipcRenderer.invoke('caldav:updateEvent', event, scope),
  deleteEvent: (event: CalendarEvent, scope: RecurrenceEditScope = 'all'): Promise<void> =>
    ipcRenderer.invoke('caldav:deleteEvent', event, scope),

  getAppVersion: (): Promise<string> => ipcRenderer.invoke('updater:getVersion'),
  checkForUpdates: (): Promise<UpdateCheckResult> => ipcRenderer.invoke('updater:check'),
  downloadUpdate: (): Promise<AppUpdateInfo> => ipcRenderer.invoke('updater:download'),
  quitAndInstallUpdate: (): Promise<void> => ipcRenderer.invoke('updater:quitAndInstall'),

  onUpdaterEvent: (
    channel:
      | 'updater:checking'
      | 'updater:available'
      | 'updater:not-available'
      | 'updater:progress'
      | 'updater:downloaded'
      | 'updater:error',
    listener: (payload: unknown) => void
  ): (() => void) => {
    const handler = (_event: IpcRendererEvent, payload: unknown): void => {
      listener(payload)
    }
    ipcRenderer.on(channel, handler)
    return () => ipcRenderer.removeListener(channel, handler)
  }
}

contextBridge.exposeInMainWorld('caldav', api)

export type CaldavApi = typeof api
