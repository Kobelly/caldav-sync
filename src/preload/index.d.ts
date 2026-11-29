import type {
  CalendarEvent,
  CalendarInfo,
  CaldavSettings,
  CalendarSyncResult,
  CaldavWriteResult,
  RecurrenceEditScope
} from '../shared/types'

export interface CaldavApi {
  getSettings: () => Promise<CaldavSettings>
  saveSettings: (partial: Partial<CaldavSettings>) => Promise<CaldavSettings>
  listCalendars: () => Promise<CalendarInfo[]>
  testConnection: () => Promise<{ ok: true; calendars: CalendarInfo[] }>
  syncCalendarEvents: (forceRefresh?: boolean) => Promise<CalendarSyncResult>
  createEvent: (event: CalendarEvent) => Promise<CaldavWriteResult>
  updateEvent: (
    event: CalendarEvent,
    scope?: RecurrenceEditScope
  ) => Promise<CaldavWriteResult>
  deleteEvent: (event: CalendarEvent, scope?: RecurrenceEditScope) => Promise<void>
}

declare global {
  interface Window {
    caldav: CaldavApi
  }
}

export {}
