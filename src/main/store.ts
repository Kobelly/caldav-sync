import { randomUUID } from 'crypto'
import { app } from 'electron'
import Store from 'electron-store'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import type {
  CalendarEvent,
  CaldavAccount,
  CaldavSettings,
  TagMerge,
  WeekdayIndex
} from '../shared/types'
import {
  clearObjectStore,
  setObjectStoreFingerprint,
  removeStoredObjectsByCalendarUrls
} from './object-store'
import {
  DEFAULT_WORK_DAYS,
  DEFAULT_WORK_DAY_END,
  DEFAULT_WORK_DAY_START,
  WORK_TIME_STEP_MINUTES
} from '../shared/types'

export type { CaldavSettings, CaldavAccount }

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

function newAccountId(): string {
  try {
    return randomUUID()
  } catch {
    return `acc-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  }
}

function defaultAccountLabel(serverUrl: string, username: string): string {
  try {
    const host = new URL(serverUrl).host || serverUrl
    // Prefer host alone — email usernames would otherwise become user@domain@host.
    return host || username || 'CalDAV account'
  } catch {
    return username || serverUrl || 'CalDAV account'
  }
}

function normalizeTagMerges(raw: unknown): TagMerge[] {
  if (!Array.isArray(raw)) return []
  const out: TagMerge[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const row = item as TagMerge
    const id = typeof row.id === 'string' && row.id ? row.id : newAccountId()
    const label = typeof row.label === 'string' ? row.label.trim() : ''
    const color = typeof row.color === 'string' ? row.color.trim() : ''
    if (!label || !color) continue
    const members: TagMerge['members'] = []
    const seen = new Set<string>()
    if (Array.isArray(row.members)) {
      for (const m of row.members) {
        if (!m || typeof m !== 'object') continue
        const accountId = typeof m.accountId === 'string' ? m.accountId.trim() : ''
        const rawTag = typeof m.rawTag === 'string' ? m.rawTag.trim() : ''
        if (!accountId || !rawTag) continue
        const key = `${accountId}\0${rawTag}`
        if (seen.has(key)) continue
        seen.add(key)
        members.push({ accountId, rawTag })
      }
    }
    if (members.length === 0) continue
    out.push({ id, label, color, members })
  }
  return out
}

export function normalizeAccount(raw: Partial<CaldavAccount> & { id?: string }): CaldavAccount {
  const serverUrl = (raw.serverUrl || '').trim()
  const username = (raw.username || '').trim()
  const password = raw.password || ''
  const calendarUrl = (raw.calendarUrl || '').trim()
  let enabled = normalizeEnabledCalendars(raw.enabledCalendarUrls, calendarUrl)
  if (calendarUrl && !enabled.includes(calendarUrl)) enabled = [...enabled, calendarUrl]
  let label = (raw.label || '').trim()
  const fallback = defaultAccountLabel(serverUrl, username)
  try {
    const host = new URL(serverUrl).host || ''
    // Rewrite older defaults like user@domain@host → host.
    if (label && host && username && label === `${username}@${host}`) {
      label = host
    }
  } catch {
    // keep label
  }
  if (!label) label = fallback
  return {
    id: raw.id && raw.id.trim() ? raw.id.trim() : newAccountId(),
    label,
    serverUrl,
    username,
    password,
    enabledCalendarUrls: enabled,
    calendarUrl,
    calendarDisplayName: (raw.calendarDisplayName || '').trim()
  }
}

function normalizeAccounts(raw: unknown): CaldavAccount[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((a): a is Partial<CaldavAccount> => Boolean(a) && typeof a === 'object')
    .map((a) => normalizeAccount(a))
}

function migrateLegacyToAccounts(saved: Partial<CaldavSettings> | undefined): {
  accounts: CaldavAccount[]
  defaultCalendarUrl: string
} {
  const existing = normalizeAccounts(saved?.accounts)
  if (existing.length > 0) {
    const defaultCalendarUrl =
      (saved?.defaultCalendarUrl || '').trim() ||
      existing.find((a) => a.calendarUrl)?.calendarUrl ||
      existing.flatMap((a) => a.enabledCalendarUrls)[0] ||
      ''
    return { accounts: existing, defaultCalendarUrl }
  }

  const serverUrl = (saved?.serverUrl || '').trim()
  const username = (saved?.username || '').trim()
  const password = saved?.password || ''
  if (!serverUrl || !username || !password) {
    return { accounts: [], defaultCalendarUrl: (saved?.defaultCalendarUrl || '').trim() }
  }

  const calendarUrl = (saved?.calendarUrl || '').trim()
  const enabled = normalizeEnabledCalendars(saved?.enabledCalendarUrls, calendarUrl)
  const account = normalizeAccount({
    id: newAccountId(),
    label: defaultAccountLabel(serverUrl, username),
    serverUrl,
    username,
    password,
    enabledCalendarUrls: enabled,
    calendarUrl,
    calendarDisplayName: (saved?.calendarDisplayName || '').trim()
  })
  return {
    accounts: [account],
    defaultCalendarUrl: calendarUrl || account.enabledCalendarUrls[0] || ''
  }
}

/** Keep legacy top-level fields mirrored from accounts for older code paths. */
function mirrorLegacyAccountFields(
  accounts: CaldavAccount[],
  defaultCalendarUrl: string
): Pick<
  CaldavSettings,
  | 'serverUrl'
  | 'username'
  | 'password'
  | 'calendarUrl'
  | 'calendarDisplayName'
  | 'enabledCalendarUrls'
> {
  const allEnabled = [...new Set(accounts.flatMap((a) => a.enabledCalendarUrls))]
  const primary =
    accounts.find((a) => a.enabledCalendarUrls.includes(defaultCalendarUrl)) ||
    accounts.find((a) => a.calendarUrl) ||
    accounts[0]
  return {
    serverUrl: primary?.serverUrl || '',
    username: primary?.username || '',
    password: primary?.password || '',
    calendarUrl: defaultCalendarUrl || primary?.calendarUrl || '',
    calendarDisplayName:
      primary?.calendarDisplayName ||
      (defaultCalendarUrl ? primary?.label || '' : '') ||
      '',
    enabledCalendarUrls: allEnabled
  }
}

const defaults: CaldavSettings = {
  serverUrl: '',
  username: '',
  password: '',
  calendarUrl: '',
  calendarDisplayName: '',
  accounts: [],
  defaultCalendarUrl: '',
  theme: 'light',
  showEventTimes: false,
  tagColors: {},
  hiddenTags: [],
  suppressedTags: [],
  tagOrder: [],
  tagMerges: [],
  enabledCalendarUrls: [],
  hiddenCalendarUrls: [],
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
    (currentSettings?.accounts && currentSettings.accounts.length > 0) ||
      (currentSettings?.serverUrl && currentSettings?.username && currentSettings?.password)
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
    const settings = hydrateSettings(saved)
    if (!hasAnyCredentials(settings)) continue

    const fingerprint = eventCacheFingerprint(settings)
    const legacySettings = legacyEmbedded?.settings
      ? hydrateSettings(legacyEmbedded.settings)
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

function hydrateSettings(saved: Partial<CaldavSettings> | undefined): CaldavSettings {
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

  const { accounts, defaultCalendarUrl } = migrateLegacyToAccounts(saved)
  const legacyMirror = mirrorLegacyAccountFields(accounts, defaultCalendarUrl)

  return {
    ...defaults,
    ...saved,
    ...legacyMirror,
    accounts,
    defaultCalendarUrl,
    tagColors: { ...(saved?.tagColors || {}) },
    hiddenTags: Array.isArray(saved?.hiddenTags) ? saved.hiddenTags : [],
    suppressedTags: Array.isArray(saved?.suppressedTags) ? saved.suppressedTags : [],
    tagOrder: normalizeTagOrder(saved?.tagOrder),
    tagMerges: normalizeTagMerges(saved?.tagMerges),
    hiddenCalendarUrls: normalizeEnabledCalendars(saved?.hiddenCalendarUrls),
    workDayStart,
    workDayEnd,
    workDays: normalizeWorkDays(saved?.workDays),
    showEventTimes: Boolean(saved?.showEventTimes),
    autoCheckUpdates: saved?.autoCheckUpdates !== false,
    autoDownloadUpdates: Boolean(saved?.autoDownloadUpdates),
    allowPrereleaseUpdates: Boolean(saved?.allowPrereleaseUpdates),
    lastUpdateCheckAt:
      typeof saved?.lastUpdateCheckAt === 'number' ? saved.lastUpdateCheckAt : null
  }
}

export function allEnabledCalendarUrls(settings: CaldavSettings = getSettings()): string[] {
  const fromAccounts = settings.accounts.flatMap((a) => a.enabledCalendarUrls)
  if (fromAccounts.length > 0) return [...new Set(fromAccounts)]
  return settings.enabledCalendarUrls.length > 0
    ? settings.enabledCalendarUrls
    : settings.calendarUrl
      ? [settings.calendarUrl]
      : []
}

export function eventCacheFingerprint(settings: CaldavSettings = getSettings()): string {
  const parts = settings.accounts
    .map(
      (a) =>
        `${a.id}|${a.serverUrl.replace(/\/+$/, '')}|${a.username}|${[...a.enabledCalendarUrls].sort().join(',')}`
    )
    .sort()
  if (parts.length === 0) {
    const urls = allEnabledCalendarUrls(settings)
    return [
      settings.serverUrl.replace(/\/+$/, ''),
      settings.username,
      ...[...urls].sort()
    ].join('|')
  }
  return parts.join('||')
}

export function getCachedCalendar(
  fingerprint = eventCacheFingerprint()
): CalendarCacheEntry | null {
  ensureCacheMigrated()

  if (memoryCache === undefined) {
    memoryCache = readCacheFile(cacheFilePath())
  }
  if (!memoryCache) {
    memoryCache = parseCacheEntry(store.get('calendarCache') ?? null)
  }
  if (!memoryCache) return null
  if (memoryCache.fingerprint !== fingerprint) return null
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
  const hydrated = hydrateSettings(store.get('settings'))
  // Persist migration so accounts[] exists on disk
  const raw = store.get('settings')
  if (
    (!Array.isArray(raw?.accounts) || raw.accounts.length === 0) &&
    hydrated.accounts.length > 0
  ) {
    store.set('settings', hydrated)
  }
  return hydrated
}

export function accountById(
  id: string,
  settings: CaldavSettings = getSettings()
): CaldavAccount | null {
  return settings.accounts.find((a) => a.id === id) || null
}

export function accountForCalendarUrl(
  calendarUrl: string | undefined,
  settings: CaldavSettings = getSettings()
): CaldavAccount | null {
  if (!calendarUrl) return null
  return (
    settings.accounts.find((a) => a.enabledCalendarUrls.includes(calendarUrl)) ||
    settings.accounts.find((a) => a.calendarUrl === calendarUrl) ||
    null
  )
}

export function hasAnyCredentials(settings: CaldavSettings = getSettings()): boolean {
  if (settings.accounts.some((a) => a.serverUrl && a.username && a.password)) return true
  return Boolean(settings.serverUrl && settings.username && settings.password)
}

/** @deprecated Prefer hasAnyCredentials / account credentials */
export function hasCredentials(settings: CaldavSettings = getSettings()): boolean {
  return hasAnyCredentials(settings)
}

function accountCalendarUrls(account: CaldavAccount): string[] {
  return [
    ...new Set(
      [...account.enabledCalendarUrls, account.calendarUrl].filter((u) => Boolean(u))
    )
  ]
}

export function saveSettings(partial: Partial<CaldavSettings>): CaldavSettings {
  const current = getSettings()
  const nextPartial = { ...partial }
  if (partial.workDays !== undefined) nextPartial.workDays = normalizeWorkDays(partial.workDays)
  if (partial.tagOrder !== undefined) nextPartial.tagOrder = normalizeTagOrder(partial.tagOrder)
  if (partial.tagMerges !== undefined) nextPartial.tagMerges = normalizeTagMerges(partial.tagMerges)
  if (partial.accounts !== undefined) {
    nextPartial.accounts = normalizeAccounts(partial.accounts)
  }
  if (partial.enabledCalendarUrls !== undefined) {
    nextPartial.enabledCalendarUrls = normalizeEnabledCalendars(partial.enabledCalendarUrls)
  }
  if (partial.hiddenCalendarUrls !== undefined) {
    nextPartial.hiddenCalendarUrls = normalizeEnabledCalendars(partial.hiddenCalendarUrls)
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

  let accounts =
    nextPartial.accounts !== undefined
      ? (nextPartial.accounts as CaldavAccount[])
      : current.accounts

  // Legacy single-field writes: patch the primary / matching account
  if (
    partial.accounts === undefined &&
    (partial.serverUrl !== undefined ||
      partial.username !== undefined ||
      partial.password !== undefined ||
      partial.calendarUrl !== undefined ||
      partial.enabledCalendarUrls !== undefined ||
      partial.calendarDisplayName !== undefined)
  ) {
    if (accounts.length === 0) {
      const draft = normalizeAccount({
        serverUrl: partial.serverUrl ?? current.serverUrl,
        username: partial.username ?? current.username,
        password: partial.password ?? current.password,
        calendarUrl: partial.calendarUrl ?? current.calendarUrl,
        calendarDisplayName: partial.calendarDisplayName ?? current.calendarDisplayName,
        enabledCalendarUrls:
          partial.enabledCalendarUrls ?? current.enabledCalendarUrls
      })
      if (draft.serverUrl && draft.username && draft.password) accounts = [draft]
    } else {
      const primary =
        accounts.find((a) => a.enabledCalendarUrls.includes(current.defaultCalendarUrl)) ||
        accounts[0]
      accounts = accounts.map((a) => {
        if (a.id !== primary.id) return a
        return normalizeAccount({
          ...a,
          serverUrl: partial.serverUrl ?? a.serverUrl,
          username: partial.username ?? a.username,
          password: partial.password ?? a.password,
          calendarUrl: partial.calendarUrl ?? a.calendarUrl,
          calendarDisplayName: partial.calendarDisplayName ?? a.calendarDisplayName,
          enabledCalendarUrls: partial.enabledCalendarUrls ?? a.enabledCalendarUrls
        })
      })
    }
  }

  let defaultCalendarUrl =
    partial.defaultCalendarUrl !== undefined
      ? partial.defaultCalendarUrl.trim()
      : current.defaultCalendarUrl
  if (partial.calendarUrl !== undefined && partial.defaultCalendarUrl === undefined) {
    defaultCalendarUrl = partial.calendarUrl.trim()
  }
  const allEnabled = [...new Set(accounts.flatMap((a) => a.enabledCalendarUrls))]
  if (defaultCalendarUrl && !allEnabled.includes(defaultCalendarUrl)) {
    defaultCalendarUrl = allEnabled[0] || ''
  }
  if (!defaultCalendarUrl && allEnabled.length > 0) defaultCalendarUrl = allEnabled[0]

  const legacyMirror = mirrorLegacyAccountFields(accounts, defaultCalendarUrl)

  const next: CaldavSettings = {
    ...current,
    ...nextPartial,
    ...legacyMirror,
    accounts,
    defaultCalendarUrl,
    tagColors: partial.tagColors !== undefined ? { ...partial.tagColors } : current.tagColors,
    hiddenTags: partial.hiddenTags !== undefined ? partial.hiddenTags : current.hiddenTags,
    suppressedTags:
      partial.suppressedTags !== undefined ? partial.suppressedTags : current.suppressedTags,
    tagOrder:
      partial.tagOrder !== undefined ? normalizeTagOrder(partial.tagOrder) : current.tagOrder,
    tagMerges:
      partial.tagMerges !== undefined ? normalizeTagMerges(partial.tagMerges) : current.tagMerges,
    workDays:
      partial.workDays !== undefined ? normalizeWorkDays(partial.workDays) : current.workDays
  }
  if (next.workDayEnd <= next.workDayStart) {
    next.workDayEnd = Math.min(24 * 60, next.workDayStart + WORK_TIME_STEP_MINUTES)
  }

  const prev = current
  store.set('settings', next)

  // Selective object-store cleanup — never wipe unrelated accounts
  const prevById = new Map(prev.accounts.map((a) => [a.id, a]))
  const nextById = new Map(next.accounts.map((a) => [a.id, a]))
  const urlsToClear = new Set<string>()

  for (const [id, prevAcc] of prevById) {
    const nextAcc = nextById.get(id)
    if (!nextAcc) {
      for (const url of accountCalendarUrls(prevAcc)) urlsToClear.add(url)
      continue
    }
    const credsChanged =
      prevAcc.serverUrl.replace(/\/+$/, '') !== nextAcc.serverUrl.replace(/\/+$/, '') ||
      prevAcc.username !== nextAcc.username ||
      prevAcc.password !== nextAcc.password
    if (credsChanged) {
      for (const url of accountCalendarUrls(prevAcc)) urlsToClear.add(url)
      continue
    }
    const prevUrls = new Set(accountCalendarUrls(prevAcc))
    const nextUrls = new Set(accountCalendarUrls(nextAcc))
    for (const url of prevUrls) {
      if (!nextUrls.has(url)) urlsToClear.add(url)
    }
  }

  if (urlsToClear.size > 0) {
    removeStoredObjectsByCalendarUrls([...urlsToClear])
    clearEventCache()
  } else if (
    prev.defaultCalendarUrl !== next.defaultCalendarUrl ||
    allEnabledCalendarUrls(prev).join('\0') !== allEnabledCalendarUrls(next).join('\0')
  ) {
    clearEventCache()
  }

  setObjectStoreFingerprint(eventCacheFingerprint(next))
  return next
}

export function saveAccount(input: Partial<CaldavAccount> & { id?: string }): CaldavSettings {
  const current = getSettings()
  const account = normalizeAccount(input)
  const idx = current.accounts.findIndex((a) => a.id === account.id)
  const accounts =
    idx >= 0
      ? current.accounts.map((a, i) => (i === idx ? account : a))
      : [...current.accounts, account]
  let defaultCalendarUrl = current.defaultCalendarUrl
  if (!defaultCalendarUrl) {
    defaultCalendarUrl = account.calendarUrl || account.enabledCalendarUrls[0] || ''
  }
  return saveSettings({ accounts, defaultCalendarUrl })
}

export function removeAccount(accountId: string): CaldavSettings {
  const current = getSettings()
  const removed = current.accounts.find((a) => a.id === accountId)
  const accounts = current.accounts.filter((a) => a.id !== accountId)
  let defaultCalendarUrl = current.defaultCalendarUrl
  if (removed && removed.enabledCalendarUrls.includes(defaultCalendarUrl)) {
    defaultCalendarUrl =
      accounts.flatMap((a) => a.enabledCalendarUrls)[0] || accounts[0]?.calendarUrl || ''
  }
  // Drop tag-merge members that pointed at the removed account
  const tagMerges = current.tagMerges
    .map((m) => ({
      ...m,
      members: m.members.filter((mem) => mem.accountId !== accountId)
    }))
    .filter((m) => m.members.length > 0)
  return saveSettings({ accounts, defaultCalendarUrl, tagMerges })
}
