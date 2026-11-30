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

export interface CaldavApi {
  getSettings: () => Promise<CaldavSettings>
  saveSettings: (partial: Partial<CaldavSettings>) => Promise<CaldavSettings>
  saveAccount: (account: Partial<CaldavAccount> & { id?: string }) => Promise<CaldavSettings>
  removeAccount: (accountId: string) => Promise<CaldavSettings>
  listCalendars: (accountId?: string) => Promise<CalendarInfo[]>
  testConnection: (
    target?: string | CaldavAccountCredentials
  ) => Promise<{ ok: true; calendars: CalendarInfo[] }>
  getCalendarEvents: (rangeStart: string, rangeEnd: string) => Promise<CalendarEventsResult>
  syncCalendarEvents: (
    forceRefresh?: boolean,
    rangeStart?: string,
    rangeEnd?: string
  ) => Promise<CalendarSyncResult>
  createEvent: (event: CalendarEvent) => Promise<CaldavWriteResult>
  updateEvent: (
    event: CalendarEvent,
    scope?: RecurrenceEditScope
  ) => Promise<CaldavWriteResult>
  deleteEvent: (event: CalendarEvent, scope?: RecurrenceEditScope) => Promise<void>
  getAppVersion: () => Promise<string>
  checkForUpdates: () => Promise<UpdateCheckResult>
  downloadUpdate: () => Promise<AppUpdateInfo>
  quitAndInstallUpdate: () => Promise<void>
  onUpdaterEvent: (
    channel:
      | 'updater:checking'
      | 'updater:available'
      | 'updater:not-available'
      | 'updater:progress'
      | 'updater:downloaded'
      | 'updater:error',
    listener: (payload: unknown) => void
  ) => () => void
}

declare global {
  interface Window {
    caldav: CaldavApi
  }
}

export {}
