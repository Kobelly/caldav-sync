import Store from 'electron-store'
import type { CalendarEvent, CaldavSettings, WeekdayIndex } from '../shared/types'
import {
  DEFAULT_WORK_DAYS,
  DEFAULT_WORK_DAY_END,
  DEFAULT_WORK_DAY_START,
  WORK_TIME_STEP_MINUTES
} from '../shared/types'

export type { CaldavSettings }

function normalizeWorkDays(raw: unknown): WeekdayIndex[] {
  if (!Array.isArray(raw)) return [...DEFAULT_WORK_DAYS]
  const days = raw
    .map((d) => Number(d))
    .filter((d): d is WeekdayIndex => Number.isInteger(d) && d >= 0 && d <= 6)
  return days.length > 0 ? [...new Set(days)].sort((a, b) => a - b) : [...DEFAULT_WORK_DAYS]
}

function normalizeTagOrder(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const order: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const name = item.trim()
    if (!name || seen.has(name)) continue
    seen.add(name)
    order.push(name)
  }
  return order
}

function normalizeEnabledCalendars(raw: unknown, fallbackUrl = ''): string[] {
  if (!Array.isArray(raw)) return fallbackUrl ? [fallbackUrl] : []
  const urls = raw
    .filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
    .map((u) => u.trim())
  return [...new Set(urls)]
}

/** Accepts legacy hour values (0–24) or minutes; snaps to 30-min steps. */
function normalizeWorkMinutes(
  value: unknown,
  fallback: number,
  min: number,
  max: number
): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  const minutes = n >= 0 && n <= 24 ? n * 60 : n
  const snapped = Math.round(minutes / WORK_TIME_STEP_MINUTES) * WORK_TIME_STEP_MINUTES
  return Math.min(max, Math.max(min, snapped))
}

const defaults: CaldavSettings = {
  serverUrl: '',
  username: '',
  password: '',
  calendarUrl: '',
  calendarDisplayName: '',
  theme: 'light',
  tagColors: {},
  hiddenTags: [],
  suppressedTags: [],
  tagOrder: [],
  enabledCalendarUrls: [],
  workDayStart: DEFAULT_WORK_DAY_START,
  workDayEnd: DEFAULT_WORK_DAY_END,
  workDays: [...DEFAULT_WORK_DAYS],
  autoCheckUpdates: true,
  autoDownloadUpdates: false,
  allowPrereleaseUpdates: false,
  lastUpdateCheckAt: null
}

export interface CalendarCacheEntry {
  fingerprint: string
  fetchedAt: number
  rangeStart: string
  rangeEnd: string
  events: CalendarEvent[]
}

const store = new Store<{
  settings: CaldavSettings
  /** Legacy per-month cache; cleared on read when migrating. */
  eventCache?: Record<string, unknown>
  calendarCache: CalendarCacheEntry | null
}>({
  name: 'caldav-client',
  defaults: {
    settings: defaults,
    calendarCache: null
  }
})

export function eventCacheFingerprint(settings: CaldavSettings = getSettings()): string {
  const urls =
    settings.enabledCalendarUrls.length > 0
      ? settings.enabledCalendarUrls
      : settings.calendarUrl
        ? [settings.calendarUrl]
        : []
  return [
    settings.serverUrl.replace(/\/+$/, ''),
    settings.username,
    ...[...urls].sort()
  ].join('|')
}

export function getCachedCalendar(
  fingerprint = eventCacheFingerprint()
): CalendarCacheEntry | null {
  // Drop legacy month-keyed cache if present
  if (store.get('eventCache')) {
    store.delete('eventCache')
  }
  const entry = store.get('calendarCache')
  if (!entry || entry.fingerprint !== fingerprint) return null
  if (!Array.isArray(entry.events)) return null
  if (!entry.rangeStart || !entry.rangeEnd) return null
  return entry
}

export function setCachedCalendar(
  events: CalendarEvent[],
  rangeStart: Date,
  rangeEnd: Date,
  fingerprint = eventCacheFingerprint()
): CalendarCacheEntry {
  const entry: CalendarCacheEntry = {
    fingerprint,
    fetchedAt: Date.now(),
    rangeStart: rangeStart.toISOString(),
    rangeEnd: rangeEnd.toISOString(),
    events
  }
  store.set('calendarCache', entry)
  store.delete('eventCache')
  return entry
}

export function clearEventCache(): void {
  store.set('calendarCache', null)
  store.delete('eventCache')
}

/** Drop cache for the current account fingerprint (after writes / account change). */
export function invalidateEventCache(fingerprint = eventCacheFingerprint()): void {
  const entry = store.get('calendarCache')
  if (entry?.fingerprint === fingerprint) {
    store.set('calendarCache', null)
  }
}

export function getSettings(): CaldavSettings {
  const saved = store.get('settings')
  const workDayStart = normalizeWorkMinutes(
    saved?.workDayStart,
    DEFAULT_WORK_DAY_START,
    0,
    24 * 60 - WORK_TIME_STEP_MINUTES
  )
  let workDayEnd = normalizeWorkMinutes(
    saved?.workDayEnd,
    DEFAULT_WORK_DAY_END,
    WORK_TIME_STEP_MINUTES,
    24 * 60
  )
  if (workDayEnd <= workDayStart) {
    workDayEnd = Math.min(24 * 60, workDayStart + WORK_TIME_STEP_MINUTES)
  }
  const calendarUrl = saved?.calendarUrl || ''
  let enabledCalendarUrls = normalizeEnabledCalendars(saved?.enabledCalendarUrls, calendarUrl)
  if (enabledCalendarUrls.length === 0 && calendarUrl) enabledCalendarUrls = [calendarUrl]
  return {
    ...defaults,
    ...saved,
    tagColors: { ...(saved?.tagColors || {}) },
    hiddenTags: Array.isArray(saved?.hiddenTags) ? saved.hiddenTags : [],
    suppressedTags: Array.isArray(saved?.suppressedTags) ? saved.suppressedTags : [],
    tagOrder: normalizeTagOrder(saved?.tagOrder),
    enabledCalendarUrls,
    workDayStart,
    workDayEnd,
    workDays: normalizeWorkDays(saved?.workDays),
    autoCheckUpdates: saved?.autoCheckUpdates !== false,
    autoDownloadUpdates: Boolean(saved?.autoDownloadUpdates),
    allowPrereleaseUpdates: Boolean(saved?.allowPrereleaseUpdates),
    lastUpdateCheckAt:
      typeof saved?.lastUpdateCheckAt === 'number' ? saved.lastUpdateCheckAt : null
  }
}

export function saveSettings(partial: Partial<CaldavSettings>): CaldavSettings {
  const current = getSettings()
  const nextPartial = { ...partial }
  if (partial.workDays !== undefined) nextPartial.workDays = normalizeWorkDays(partial.workDays)
  if (partial.tagOrder !== undefined) nextPartial.tagOrder = normalizeTagOrder(partial.tagOrder)
  if (partial.enabledCalendarUrls !== undefined) {
    nextPartial.enabledCalendarUrls = normalizeEnabledCalendars(partial.enabledCalendarUrls)
  }
  if (partial.workDayStart !== undefined) {
    nextPartial.workDayStart = normalizeWorkMinutes(
      partial.workDayStart,
      current.workDayStart,
      0,
      24 * 60 - WORK_TIME_STEP_MINUTES
    )
  }
  if (partial.workDayEnd !== undefined) {
    nextPartial.workDayEnd = normalizeWorkMinutes(
      partial.workDayEnd,
      current.workDayEnd,
      WORK_TIME_STEP_MINUTES,
      24 * 60
    )
  }
  const next: CaldavSettings = {
    ...current,
    ...nextPartial,
    tagColors: partial.tagColors !== undefined ? { ...partial.tagColors } : current.tagColors,
    hiddenTags: partial.hiddenTags !== undefined ? partial.hiddenTags : current.hiddenTags,
    suppressedTags:
      partial.suppressedTags !== undefined ? partial.suppressedTags : current.suppressedTags,
    tagOrder:
      partial.tagOrder !== undefined ? normalizeTagOrder(partial.tagOrder) : current.tagOrder,
    enabledCalendarUrls:
      partial.enabledCalendarUrls !== undefined
        ? normalizeEnabledCalendars(partial.enabledCalendarUrls)
        : current.enabledCalendarUrls,
    workDays:
      partial.workDays !== undefined ? normalizeWorkDays(partial.workDays) : current.workDays
  }
  if (next.calendarUrl && !next.enabledCalendarUrls.includes(next.calendarUrl)) {
    next.enabledCalendarUrls = [...next.enabledCalendarUrls, next.calendarUrl]
  }
  if (next.workDayEnd <= next.workDayStart) {
    next.workDayEnd = Math.min(24 * 60, next.workDayStart + WORK_TIME_STEP_MINUTES)
  }
  const prev = current
  store.set('settings', next)
  // Drop calendar cache when account / visible calendars change
  if (
    prev.serverUrl !== next.serverUrl ||
    prev.username !== next.username ||
    prev.calendarUrl !== next.calendarUrl ||
    prev.enabledCalendarUrls.join('\0') !== next.enabledCalendarUrls.join('\0')
  ) {
    clearEventCache()
  }
  return next
}

export function hasCredentials(settings: CaldavSettings = getSettings()): boolean {
  return Boolean(settings.serverUrl && settings.username && settings.password)
}
