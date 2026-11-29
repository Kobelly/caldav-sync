import { contextBridge, ipcRenderer } from 'electron'
import type {
  CalendarEvent,
  CalendarInfo,
  CaldavSettings,
  CalendarSyncResult,
  CaldavWriteResult,
  RecurrenceEditScope
} from '../shared/types'

const api = {
  getSettings: (): Promise<CaldavSettings> => ipcRenderer.invoke('settings:get'),
  saveSettings: (partial: Partial<CaldavSettings>): Promise<CaldavSettings> =>
    ipcRenderer.invoke('settings:save', partial),
  listCalendars: (): Promise<CalendarInfo[]> => ipcRenderer.invoke('caldav:listCalendars'),
  testConnection: (): Promise<{ ok: true; calendars: CalendarInfo[] }> =>
    ipcRenderer.invoke('caldav:testConnection'),
  syncCalendarEvents: (forceRefresh = false): Promise<CalendarSyncResult> =>
    ipcRenderer.invoke('caldav:syncCalendarEvents', forceRefresh),
  createEvent: (event: CalendarEvent): Promise<CaldavWriteResult> =>
    ipcRenderer.invoke('caldav:createEvent', event),
  updateEvent: (
    event: CalendarEvent,
    scope: RecurrenceEditScope = 'all'
  ): Promise<CaldavWriteResult> => ipcRenderer.invoke('caldav:updateEvent', event, scope),
  deleteEvent: (event: CalendarEvent, scope: RecurrenceEditScope = 'all'): Promise<void> =>
    ipcRenderer.invoke('caldav:deleteEvent', event, scope)
}

contextBridge.exposeInMainWorld('caldav', api)

export type CaldavApi = typeof api
