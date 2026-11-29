import { app } from 'electron'
import Store from 'electron-store'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import type { CalendarEvent, CaldavSettings, WeekdayIndex } from '../shared/types'
import { clearObjectStore, ensureObjectStoreFingerprint } from './object-store'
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

const STORE_NAME = 'caldav-client'
const CACHE_FILE = 'calendar-cache.json'
const LEGACY_USER_DATA_NAMES = ['caldav-client']

const store = new Store<{
  settings: CaldavSettings
  /** Legacy per-month cache; cleared on read when migrating. */
  eventCache?: Record<string, unknown>
  /** Legacy embedded cache; migrated to calendar-cache.json then cleared. */
  calendarCache?: CalendarCacheEntry | null
}>({
  name: STORE_NAME,
  defaults: {
    settings: defaults
  }
})

let memoryCache: CalendarCacheEntry | null | undefined
let didMigrateLegacy = false
let didMigrateEmbedded = false

function userDataPath(): string {
  return app.getPath('userData')
}

function cacheFilePath(root = userDataPath()): string {
  return join(root, CACHE_FILE)
}

function legacyStorePath(root: string): string {
  return join(root, `${STORE_NAME}.json`)
}

function parseCacheEntry(raw: unknown): CalendarCacheEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const entry = raw as CalendarCacheEntry
  if (typeof entry.fingerprint !== 'string' || !entry.fingerprint) return null
  if (!Array.isArray(entry.events)) return null
  if (typeof entry.rangeStart !== 'string' || typeof entry.rangeEnd !== 'string') return null
  if (typeof entry.fetchedAt !== 'number' || !Number.isFinite(entry.fetchedAt)) return null
  return {
    fingerprint: entry.fingerprint,
    fetchedAt: entry.fetchedAt,
    rangeStart: entry.rangeStart,
    rangeEnd: entry.rangeEnd,
    events: entry.events
  }
}

function readCacheFile(filePath: string): CalendarCacheEntry | null {
  try {
    if (!existsSync(filePath)) return null
    return parseCacheEntry(JSON.parse(readFileSync(filePath, 'utf8')))
  } catch {
    return null
  }
}

function writeCacheFile(entry: CalendarCacheEntry): void {
  const filePath = cacheFilePath()
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(entry), 'utf8')
  renameSync(tmp, filePath)
}

function deleteCacheFile(root = userDataPath()): void {
  const filePath = cacheFilePath(root)
  try {
    if (existsSync(filePath)) unlinkSync(filePath)
  } catch {
    // ignore
  }
}

function sameAccountSettings(a: CaldavSettings, b: CaldavSettings): boolean {
  return (
    a.serverUrl.replace(/\/+$/, '') === b.serverUrl.replace(/\/+$/, '') &&
    a.username === b.username &&
    a.password === b.password
  )
}

/** One-time: pull settings/cache from older Electron userData dirs (name rename). */
function migrateLegacyUserData(): void {
  if (didMigrateLegacy) return
  didMigrateLegacy = true

  const currentRoot = userDataPath()
  const appData = app.getPath('appData')
  const currentSettings = store.get('settings')
  const currentHasCreds = Boolean(
    currentSettings?.serverUrl && currentSettings?.username && currentSettings?.password
  )

  for (const name of LEGACY_USER_DATA_NAMES) {
    const legacyRoot = join(appData, name)
    if (legacyRoot === currentRoot) continue
    if (!existsSync(legacyRoot)) continue

    const legacyStoreFile = legacyStorePath(legacyRoot)
    const legacyEmbedded = (() => {
      try {
        if (!existsSync(legacyStoreFile)) return null
        return JSON.parse(readFileSync(legacyStoreFile, 'utf8')) as {
          settings?: CaldavSettings
          calendarCache?: CalendarCacheEntry | null
        }
      } catch {
        return null
      }
    })()

    if (!currentHasCreds && legacyEmbedded?.settings) {
      try {
        store.set('settings', { ...defaults, ...legacyEmbedded.settings })
      } catch {
        // ignore
      }
    }

    const legacyFileCache = readCacheFile(cacheFilePath(legacyRoot))
    const legacyCache =
      legacyFileCache || parseCacheEntry(legacyEmbedded?.calendarCache ?? null)
    if (!legacyCache) continue
    if (readCacheFile(cacheFilePath(currentRoot))) continue

    const saved = store.get('settings')
    const settings: CaldavSettings = { ...defaults, ...saved }
    if (!settings.serverUrl || !settings.username || !settings.password) continue

    const urls =
      Array.isArray(settings.enabledCalendarUrls) && settings.enabledCalendarUrls.length > 0
        ? settings.enabledCalendarUrls
        : settings.calendarUrl
          ? [settings.calendarUrl]
          : []
    const fingerprint = [
      settings.serverUrl.replace(/\/+$/, ''),
      settings.username,
      ...[...urls].sort()
    ].join('|')

    const legacySettings = legacyEmbedded?.settings
      ? { ...defaults, ...legacyEmbedded.settings }
      : null
    const accountMatches = legacySettings ? sameAccountSettings(settings, legacySettings) : false
    if (legacyCache.fingerprint !== fingerprint && !accountMatches) continue

    try {
      const entry =
        legacyCache.fingerprint === fingerprint
          ? legacyCache
          : { ...legacyCache, fingerprint }
      writeCacheFile(entry)
      memoryCache = entry
    } catch {
      // ignore
    }
  }
}

function migrateEmbeddedStoreCache(): void {
  if (didMigrateEmbedded) return
  didMigrateEmbedded = true
  if (store.get('eventCache')) {
    store.delete('eventCache')
  }
  const embedded = parseCacheEntry(store.get('calendarCache') ?? null)
  if (!embedded) {
    if (store.has('calendarCache')) store.delete('calendarCache')
    return
  }
  if (!readCacheFile(cacheFilePath())) {
    try {
      writeCacheFile(embedded)
      memoryCache = embedded
    } catch {
      // keep embedded as fallback until file write works
      didMigrateEmbedded = false
      return
    }
  }
  store.delete('calendarCache')
}

function ensureCacheMigrated(): void {
  migrateLegacyUserData()
  migrateEmbeddedStoreCache()
}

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

function cacheMatchesFingerprint(
  entry: CalendarCacheEntry,
  fingerprint: string
): boolean {
  if (entry.fingerprint === fingerprint) return true
  // Allow account-level reuse when calendar URL set only changed order/content slightly:
  // fingerprint is authoritative; mismatch = no match.
  return false
}

export function getCachedCalendar(
  fingerprint = eventCacheFingerprint()
): CalendarCacheEntry | null {
  ensureCacheMigrated()

  if (memoryCache === undefined) {
    memoryCache = readCacheFile(cacheFilePath())
  }
  if (!memoryCache) {
    // Last-resort: legacy key still present if file migrate failed
    memoryCache = parseCacheEntry(store.get('calendarCache') ?? null)
  }
  if (!memoryCache) return null
  if (!cacheMatchesFingerprint(memoryCache, fingerprint)) return null
  return memoryCache
}

export function setCachedCalendar(
  events: CalendarEvent[],
  rangeStart: Date,
  rangeEnd: Date,
  fingerprint = eventCacheFingerprint()
): CalendarCacheEntry {
  ensureCacheMigrated()
  const entry: CalendarCacheEntry = {
    fingerprint,
    fetchedAt: Date.now(),
    rangeStart: rangeStart.toISOString(),
    rangeEnd: rangeEnd.toISOString(),
    events
  }
  writeCacheFile(entry)
  memoryCache = entry
  if (store.has('calendarCache')) store.delete('calendarCache')
  if (store.get('eventCache')) store.delete('eventCache')
  return entry
}

export function clearEventCache(): void {
  memoryCache = null
  deleteCacheFile()
  if (store.has('calendarCache')) store.delete('calendarCache')
  if (store.get('eventCache')) store.delete('eventCache')
}

/**
 * After local writes, keep serving disk cache but mark it stale so the next
 * soft/auto refresh revalidates instead of wiping the local copy on quit.
 */
export function invalidateEventCache(fingerprint = eventCacheFingerprint()): void {
  const entry = getCachedCalendar(fingerprint)
  if (!entry) return
  const stale: CalendarCacheEntry = { ...entry, fetchedAt: 0 }
  try {
    writeCacheFile(stale)
    memoryCache = stale
  } catch {
    clearEventCache()
  }
}

export function getSettings(): CaldavSettings {
  ensureCacheMigrated()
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
    clearObjectStore()
    ensureObjectStoreFingerprint(
      [
        next.serverUrl.replace(/\/+$/, ''),
        next.username,
        ...(next.enabledCalendarUrls.length
          ? [...next.enabledCalendarUrls].sort()
          : next.calendarUrl
            ? [next.calendarUrl]
            : [])
      ].join('|')
    )
  }
  return next
}

export function hasCredentials(settings: CaldavSettings = getSettings()): boolean {
  return Boolean(settings.serverUrl && settings.username && settings.password)
}
