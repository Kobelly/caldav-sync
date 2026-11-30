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
  TagMerge,
  TagMergeMember,
  ThemeMode,
  UpdateCheckResult,
  WeekdayIndex
} from '../shared/types'
import {
  DEFAULT_TAG_COLORS,
  DEFAULT_WORK_DAYS,
  DEFAULT_WORK_DAY_END,
  DEFAULT_WORK_DAY_START,
  WORK_TIME_STEP_MINUTES
} from '../shared/types'
import {
  accountIdForCalendarUrl,
  buildMergeLookup,
  rawTagForEventToggle,
  canonicalizeTagKey,
  resolveTagDisplay
} from '../shared/tag-merges'
import { eventToIcs, eventsToIcs, isRecurrenceInstance } from '../shared/ics-export'

const MAX_VISIBLE_EVENTS = 3
const CAL_COLORS = ['#60a5fa', '#f472b6', '#34d399', '#a78bfa', '#fb923c']
const TAG_COLOR_PRESETS = [
  ...CAL_COLORS,
  '#f87171',
  '#fbbf24',
  '#2dd4bf',
  '#818cf8',
  '#e879f9',
  ...Object.values(DEFAULT_TAG_COLORS)
]
const BROWSER_STORE_KEY = 'caldav-client-browser-settings'
const WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const
const AUTO_REFRESH_MS = 5 * 60 * 1000

function normalizeWorkDays(raw: unknown): WeekdayIndex[] {
  if (!Array.isArray(raw)) return [...DEFAULT_WORK_DAYS]
  const days = raw
    .map((d) => Number(d))
    .filter((d): d is WeekdayIndex => Number.isInteger(d) && d >= 0 && d <= 6)
  return days.length > 0 ? [...new Set(days)].sort((a, b) => a - b) : [...DEFAULT_WORK_DAYS]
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

function normalizeEnabledCalendars(raw: unknown, fallbackUrl = ''): string[] {
  if (!Array.isArray(raw)) return fallbackUrl ? [fallbackUrl] : []
  const urls = raw
    .filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
    .map((u) => u.trim())
  return [...new Set(urls)]
}

function newLocalId(prefix: string): string {
  try {
    return `${prefix}-${crypto.randomUUID()}`
  } catch {
    return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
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

function normalizeAccountLocal(raw: Partial<CaldavAccount> & { id?: string }): CaldavAccount {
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
    if (label && host && username && label === `${username}@${host}`) {
      label = host
    }
  } catch {
    // keep label
  }
  if (!label) label = fallback
  return {
    id: raw.id && raw.id.trim() ? raw.id.trim() : newLocalId('acc'),
    label,
    serverUrl,
    username,
    password,
    enabledCalendarUrls: enabled,
    calendarUrl,
    calendarDisplayName: (raw.calendarDisplayName || '').trim()
  }
}

function normalizeAccountsLocal(raw: unknown): CaldavAccount[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((a): a is Partial<CaldavAccount> => Boolean(a) && typeof a === 'object')
    .map((a) => normalizeAccountLocal(a))
}

function normalizeTagMergesLocal(raw: unknown): TagMerge[] {
  if (!Array.isArray(raw)) return []
  const out: TagMerge[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const row = item as TagMerge
    const id = typeof row.id === 'string' && row.id ? row.id : newLocalId('merge')
    const label = typeof row.label === 'string' ? row.label.trim() : ''
    const color = typeof row.color === 'string' ? row.color.trim() : ''
    if (!label || !color) continue
    const members: TagMergeMember[] = []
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

const defaultSettings = (): CaldavSettings => ({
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
})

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

function mergeSettings(raw: Partial<CaldavSettings> | null | undefined): CaldavSettings {
  const dayMinutes = 24 * 60
  const workDayStart = normalizeWorkMinutes(
    raw?.workDayStart,
    DEFAULT_WORK_DAY_START,
    0,
    dayMinutes - WORK_TIME_STEP_MINUTES
  )
  let workDayEnd = normalizeWorkMinutes(
    raw?.workDayEnd,
    DEFAULT_WORK_DAY_END,
    WORK_TIME_STEP_MINUTES,
    dayMinutes
  )
  if (workDayEnd <= workDayStart) {
    workDayEnd = Math.min(dayMinutes, workDayStart + WORK_TIME_STEP_MINUTES)
  }
  const accounts = normalizeAccountsLocal(raw?.accounts)
  const tagMerges = normalizeTagMergesLocal(raw?.tagMerges)
  const calendarUrl = (raw?.calendarUrl || '').trim()
  let defaultCalendarUrl = (raw?.defaultCalendarUrl || '').trim() || calendarUrl
  if (!defaultCalendarUrl) {
    defaultCalendarUrl =
      accounts.find((a) => a.calendarUrl)?.calendarUrl ||
      accounts.flatMap((a) => a.enabledCalendarUrls)[0] ||
      ''
  }
  let enabledCalendarUrls =
    accounts.length > 0
      ? [...new Set(accounts.flatMap((a) => a.enabledCalendarUrls))]
      : normalizeEnabledCalendars(raw?.enabledCalendarUrls, calendarUrl)
  if (enabledCalendarUrls.length === 0 && calendarUrl) enabledCalendarUrls = [calendarUrl]
  const primary =
    accounts.find((a) => a.enabledCalendarUrls.includes(defaultCalendarUrl)) ||
    accounts.find((a) => a.calendarUrl) ||
    accounts[0]
  return {
    ...defaultSettings(),
    ...raw,
    accounts,
    defaultCalendarUrl,
    tagMerges,
    serverUrl: primary?.serverUrl || raw?.serverUrl || '',
    username: primary?.username || raw?.username || '',
    password: primary?.password || raw?.password || '',
    calendarUrl: defaultCalendarUrl || primary?.calendarUrl || calendarUrl,
    calendarDisplayName:
      primary?.calendarDisplayName || raw?.calendarDisplayName || '',
    tagColors: { ...(raw?.tagColors || {}) },
    hiddenTags: Array.isArray(raw?.hiddenTags) ? raw.hiddenTags : [],
    suppressedTags: Array.isArray(raw?.suppressedTags) ? raw.suppressedTags : [],
    tagOrder: normalizeTagOrder(raw?.tagOrder),
    enabledCalendarUrls,
    hiddenCalendarUrls: normalizeEnabledCalendars(raw?.hiddenCalendarUrls),
    workDayStart,
    workDayEnd,
    workDays: normalizeWorkDays(raw?.workDays),
    showEventTimes: Boolean(raw?.showEventTimes),
    autoCheckUpdates: raw?.autoCheckUpdates !== false,
    autoDownloadUpdates: Boolean(raw?.autoDownloadUpdates),
    allowPrereleaseUpdates: Boolean(raw?.allowPrereleaseUpdates),
    lastUpdateCheckAt: typeof raw?.lastUpdateCheckAt === 'number' ? raw.lastUpdateCheckAt : null
  }
}

/** Electron preload API, or a localStorage stub for browser UI testing. */
function api() {
  if (window.caldav) return window.caldav

  return {
    async getSettings(): Promise<CaldavSettings> {
      try {
        const raw = localStorage.getItem(BROWSER_STORE_KEY)
        return mergeSettings(raw ? JSON.parse(raw) : null)
      } catch {
        return defaultSettings()
      }
    },
    async saveSettings(partial: Partial<CaldavSettings>): Promise<CaldavSettings> {
      const current = await this.getSettings()
      const next = mergeSettings({
        ...current,
        ...partial,
        accounts: partial.accounts !== undefined ? partial.accounts : current.accounts,
        defaultCalendarUrl:
          partial.defaultCalendarUrl !== undefined
            ? partial.defaultCalendarUrl
            : current.defaultCalendarUrl,
        tagMerges: partial.tagMerges !== undefined ? partial.tagMerges : current.tagMerges,
        tagColors: partial.tagColors !== undefined ? { ...partial.tagColors } : current.tagColors,
        hiddenTags: partial.hiddenTags !== undefined ? partial.hiddenTags : current.hiddenTags,
        suppressedTags:
          partial.suppressedTags !== undefined
            ? partial.suppressedTags
            : current.suppressedTags,
        tagOrder: partial.tagOrder !== undefined ? partial.tagOrder : current.tagOrder,
        enabledCalendarUrls:
          partial.enabledCalendarUrls !== undefined
            ? partial.enabledCalendarUrls
            : current.enabledCalendarUrls,
        workDays: partial.workDays !== undefined ? partial.workDays : current.workDays
      })
      localStorage.setItem(BROWSER_STORE_KEY, JSON.stringify(next))
      return next
    },
    async saveAccount(
      account: Partial<CaldavAccount> & { id?: string }
    ): Promise<CaldavSettings> {
      const current = await this.getSettings()
      const normalized = normalizeAccountLocal(account)
      const idx = current.accounts.findIndex((a) => a.id === normalized.id)
      const accounts =
        idx >= 0
          ? current.accounts.map((a, i) => (i === idx ? normalized : a))
          : [...current.accounts, normalized]
      let defaultCalendarUrl = current.defaultCalendarUrl
      if (!defaultCalendarUrl) {
        defaultCalendarUrl = normalized.calendarUrl || normalized.enabledCalendarUrls[0] || ''
      }
      return this.saveSettings({ accounts, defaultCalendarUrl })
    },
    async removeAccount(accountId: string): Promise<CaldavSettings> {
      const current = await this.getSettings()
      const removed = current.accounts.find((a) => a.id === accountId)
      const accounts = current.accounts.filter((a) => a.id !== accountId)
      let defaultCalendarUrl = current.defaultCalendarUrl
      if (removed && removed.enabledCalendarUrls.includes(defaultCalendarUrl)) {
        defaultCalendarUrl =
          accounts.flatMap((a) => a.enabledCalendarUrls)[0] || accounts[0]?.calendarUrl || ''
      }
      const tagMerges = current.tagMerges
        .map((m) => ({
          ...m,
          members: m.members.filter((mem) => mem.accountId !== accountId)
        }))
        .filter((m) => m.members.length > 0)
      return this.saveSettings({ accounts, defaultCalendarUrl, tagMerges })
    },
    async listCalendars(_accountId?: string): Promise<CalendarInfo[]> {
      throw new Error('CalDAV needs the Electron app — browser mode is UI-only.')
    },
    async testConnection(
      _target?: string | CaldavAccountCredentials
    ): Promise<{ ok: true; calendars: CalendarInfo[] }> {
      throw new Error('CalDAV needs the Electron app — browser mode is UI-only.')
    },
    async getCalendarEvents(rangeStart: string, rangeEnd: string): Promise<CalendarEventsResult> {
      return {
        events: [],
        rangeStart,
        rangeEnd,
        fromStore: false,
        lastSyncAt: null
      }
    },
    async syncCalendarEvents(
      _forceRefresh = false,
      _rangeStart?: string,
      _rangeEnd?: string
    ): Promise<CalendarSyncResult> {
      return { updated: false, fetchedAt: Date.now(), objectCount: 0 }
    },
    async createEvent(event: CalendarEvent): Promise<CaldavWriteResult> {
      return { href: `local://${event.uid}.ics`, etag: `"local-${Date.now()}"` }
    },
    async updateEvent(
      event: CalendarEvent,
      _scope: RecurrenceEditScope = 'all'
    ): Promise<CaldavWriteResult> {
      return {
        href: event.href || `local://${event.uid}.ics`,
        etag: `"local-${Date.now()}"`
      }
    },
    async deleteEvent(_event: CalendarEvent, _scope: RecurrenceEditScope = 'all'): Promise<void> {
      // browser demo: local-only
    },
    async getAppVersion(): Promise<string> {
      return '0.0.0-dev'
    },
    async checkForUpdates(): Promise<UpdateCheckResult> {
      return { status: 'dev-disabled', currentVersion: '0.0.0-dev' }
    },
    async downloadUpdate(): Promise<AppUpdateInfo> {
      throw new Error('Updates require the packaged Electron app')
    },
    async quitAndInstallUpdate(): Promise<void> {
      // no-op in browser
    },
    onUpdaterEvent(): () => void {
      return () => undefined
    }
  }
}

const weekdayRow = document.getElementById('weekday-row') as HTMLDivElement
const monthGrid = document.getElementById('month-grid') as HTMLDivElement
const miniWeekdays = document.getElementById('mini-weekdays') as HTMLDivElement
const miniGrid = document.getElementById('mini-grid') as HTMLDivElement
const miniMonthLabel = document.getElementById('mini-month-label') as HTMLDivElement
const calList = document.getElementById('cal-list') as HTMLDivElement
const tagList = document.getElementById('tag-list') as HTMLDivElement
const tagColorPicker = document.getElementById('tag-color-picker') as HTMLElement
const tagColorPresets = document.getElementById('tag-color-presets') as HTMLDivElement
const tagColorHex = document.getElementById('tag-color-hex') as HTMLInputElement
const errorBanner = document.getElementById('error-banner') as HTMLDivElement
const syncStatus = document.getElementById('sync-status') as HTMLElement
const syncStatusText = document.getElementById('sync-status-text') as HTMLElement
const settingsPage = document.getElementById('settings-page') as HTMLElement
const settingsForm = document.getElementById('settings-form') as HTMLFormElement
const settingsScroll = document.getElementById('settings-scroll') as HTMLDivElement
const settingsNav = document.getElementById('settings-nav') as HTMLElement
const calendarSelect = document.getElementById('calendarUrl') as HTMLSelectElement
const calendarShell = document.getElementById('calendar-shell') as HTMLElement
const eventContextMenu = document.getElementById('event-context-menu') as HTMLElement
const eventContextActions = document.getElementById('event-context-actions') as HTMLElement
const eventContextTags = document.getElementById('event-context-tags') as HTMLElement
const ctxEventTitle = document.getElementById('ctx-event-title') as HTMLElement
const ctxEventSubtitle = document.getElementById('ctx-event-subtitle') as HTMLElement
const eventDetail = document.getElementById('event-detail') as HTMLElement
const eventDetailCard = document.getElementById('event-detail-card') as HTMLElement
const eventDetailResize = document.getElementById('event-detail-resize') as HTMLElement
const eventDetailForm = document.getElementById('event-detail-form') as HTMLFormElement
const btnCloseDetail = document.getElementById('btn-close-detail') as HTMLButtonElement
const appPrompt = document.getElementById('app-prompt') as HTMLElement
const appPromptTitle = document.getElementById('app-prompt-title') as HTMLElement
const appPromptMsg = document.getElementById('app-prompt-msg') as HTMLElement
const appPromptActions = document.getElementById('app-prompt-actions') as HTMLElement
const btnAppPromptClose = document.getElementById('btn-app-prompt-close') as HTMLButtonElement
const searchBox = document.getElementById('search-box') as HTMLElement
const searchInput = document.getElementById('search-input') as HTMLInputElement
const btnSearchClear = document.getElementById('btn-search-clear') as HTMLButtonElement
const btnExport = document.getElementById('btn-export') as HTMLButtonElement

const appRoot = document.getElementById('app') as HTMLElement
const btnMenu = document.getElementById('btn-menu') as HTMLButtonElement
const btnPrev = document.getElementById('btn-prev') as HTMLButtonElement
const btnNext = document.getElementById('btn-next') as HTMLButtonElement
const btnMiniPrev = document.getElementById('btn-mini-prev') as HTMLButtonElement
const btnMiniNext = document.getElementById('btn-mini-next') as HTMLButtonElement
const btnToday = document.getElementById('btn-today') as HTMLButtonElement
const btnRefresh = document.getElementById('btn-refresh') as HTMLButtonElement
const btnSearch = document.getElementById('btn-search') as HTMLButtonElement
const btnAdd = document.getElementById('btn-add') as HTMLButtonElement
const btnDeleteDetail = document.getElementById('btn-delete-detail') as HTMLButtonElement
const btnSettings = document.getElementById('btn-settings') as HTMLButtonElement
const btnCloseSettings = document.getElementById('btn-close-settings') as HTMLButtonElement
const btnTest = document.getElementById('btn-test') as HTMLButtonElement
const viewChooser = document.getElementById('view-chooser') as HTMLDivElement
const monthView = document.getElementById('month-view') as HTMLElement
const rangeView = document.getElementById('range-view') as HTMLElement
const rangeHeader = document.getElementById('range-header') as HTMLDivElement
const rangeAllDay = document.getElementById('range-allday') as HTMLDivElement
const rangeScroll = document.getElementById('range-scroll') as HTMLDivElement
const rangeGrid = document.getElementById('range-grid') as HTMLDivElement
const SIDEBAR_KEY = 'caldav-client-sidebar-collapsed'
const VIEW_KEY = 'caldav-client-view-mode'
const DETAIL_SIZE_KEY = 'caldav-client-event-detail-size'
const DETAIL_DEFAULT_W = 720
const DETAIL_DEFAULT_H = 820
const DETAIL_MIN_W = 480
const DETAIL_MIN_H = 420
const SETTINGS_SECTIONS = [
  'settings-appearance',
  'settings-tags',
  'settings-schedule',
  'settings-updates',
  'settings-account'
] as const
const HOUR_HEIGHT_PX = 56
const DAY_MINUTES = 24 * 60
const SNAP_MINUTES = 30
const MIN_DURATION_MINUTES = 30
/** Same gap for vertical stacking and horizontal side-by-side / column edges */
const EVENT_MARGIN_PX = 3

type ViewMode = 'day' | 'workweek' | 'week' | 'month'
type DragMode = 'move' | 'resize-start' | 'resize-end'

type ActiveDrag = {
  mode: DragMode
  pointerId: number
  uid: string
  dayIndex: number
  days: Date[]
  startMin: number
  endMin: number
  durationMin: number
  originClientY: number
  originClientX: number
  block: HTMLDivElement
  sourceCol: HTMLElement
  columnsEl: HTMLElement
  guide: HTMLDivElement | null
  previewStartMin: number
  previewEndMin: number
  previewDayIndex: number
}

let viewYear: number
let viewMonth: number
let viewDay: number
let viewMode: ViewMode = 'month'
let events: CalendarEvent[] = []
let knownCalendars: CalendarInfo[] = []
let settings: CaldavSettings | null = null
/** Enabled calendar URLs while editing an account in Settings. */
let draftEnabledCalendarUrls: string[] = []
/** Merge id being edited in the tag-merge editor (null = new). */
let editingMergeId: string | null = null
let activeDrag: ActiveDrag | null = null
/** Remembered day/week scroll — DOM wipes zero scrollTop, so we keep our own copy. */
let rangeScrollTop = 0
/** Jump to ~current hour once (Today / entering a time view). Otherwise keep rangeScrollTop. */
let scrollRangeToNow = false
let searchQuery = ''
let detailEventUid: string | null = null
let detailIsNew = false
let autoRefreshTimer: ReturnType<typeof setInterval> | null = null
let dragMoved = false
/** In-app tag color popover target (native `<input type=color>` cancels on Linux focus loss). */
let colorPickerTag: string | null = null
let colorPickerAnchor: HTMLElement | null = null
/** `tag` commits to settings.tagColors; `merge` updates the merge-editor swatch only. */
let colorPickerMode: 'tag' | 'merge' = 'tag'
type AppPromptAction = {
  id: string
  label: string
  kind?: 'primary' | 'danger' | 'secondary'
  icon?: string
}

let appPromptResolver: ((value: string | null) => void) | null = null
const dirtyUids = new Set<string>()
const pendingUids = new Set<string>()

type WriteJob =
  | {
      id: string
      type: 'create'
      label: string
      uid: string
      event: CalendarEvent
    }
  | {
      id: string
      type: 'update'
      label: string
      uid: string
      event: CalendarEvent
      scope: RecurrenceEditScope
    }
  | {
      id: string
      type: 'delete'
      label: string
      uid: string
      event: CalendarEvent
      scope: RecurrenceEditScope
      restore: CalendarEvent[]
    }

const writeQueue: WriteJob[] = []
let writePumpRunning = false
let calendarSyncing = false
let hydrateAfterWritesTimer: ReturnType<typeof setTimeout> | null = null
let hydrateAfterWritesNeeded = false
let navHydrateTimer: ReturnType<typeof setTimeout> | null = null
let navHydrateSeq = 0
let calendarLoaded = false
let lastSyncedAt = 0
let syncInFlight: Promise<void> | null = null
let statusFlashTimer: ReturnType<typeof setTimeout> | null = null
let statusFlashMessage: string | null = null

function viewAnchor(): Date {
  return new Date(viewYear, viewMonth, viewDay)
}

function setViewAnchor(date: Date): void {
  viewYear = date.getFullYear()
  viewMonth = date.getMonth()
  viewDay = date.getDate()
}

function startOfWeek(date: Date): Date {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate())
  const offset = (d.getDay() - startOfWeekOffset() + 7) % 7
  d.setDate(d.getDate() - offset)
  return d
}

function workDaySet(): Set<number> {
  return new Set(settings?.workDays?.length ? settings.workDays : DEFAULT_WORK_DAYS)
}

function isWorkDay(day: Date): boolean {
  return workDaySet().has(day.getDay())
}

/** Working window in minutes from midnight. */
function workHours(): { startMin: number; endMin: number } {
  const startMin = normalizeWorkMinutes(
    settings?.workDayStart,
    DEFAULT_WORK_DAY_START,
    0,
    DAY_MINUTES - WORK_TIME_STEP_MINUTES
  )
  let endMin = normalizeWorkMinutes(
    settings?.workDayEnd,
    DEFAULT_WORK_DAY_END,
    WORK_TIME_STEP_MINUTES,
    DAY_MINUTES
  )
  if (endMin <= startMin) endMin = Math.min(DAY_MINUTES, startMin + WORK_TIME_STEP_MINUTES)
  return { startMin, endMin }
}

function daysForCurrentView(): Date[] {
  const anchor = viewAnchor()
  if (viewMode === 'day') return [new Date(anchor)]
  if (viewMode === 'workweek') {
    const start = startOfWeek(anchor)
    const week = Array.from({ length: 7 }, (_, i) => {
      const d = new Date(start)
      d.setDate(start.getDate() + i)
      return d
    })
    const filtered = week.filter((d) => isWorkDay(d))
    return filtered.length > 0 ? filtered : week.slice(0, 5)
  }
  if (viewMode === 'week') {
    const start = startOfWeek(anchor)
    return Array.from({ length: 7 }, (_, i) => {
      const d = new Date(start)
      d.setDate(start.getDate() + i)
      return d
    })
  }
  return buildGridDays(viewYear, viewMonth)
}

function formatMinutesOption(totalMinutes: number): string {
  if (totalMinutes >= DAY_MINUTES) return '24:00'
  const h = Math.floor(totalMinutes / 60)
  const m = totalMinutes % 60
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
}

function populateWorkHourSelects(data: CaldavSettings): void {
  const startSelect = document.getElementById('workDayStart') as HTMLSelectElement
  const endSelect = document.getElementById('workDayEnd') as HTMLSelectElement
  const needsRebuild =
    startSelect.options.length === 0 ||
    startSelect.options[1]?.value === '1' ||
    endSelect.options[0]?.value === '1'

  if (needsRebuild) {
    startSelect.innerHTML = ''
    endSelect.innerHTML = ''
    for (let min = 0; min < DAY_MINUTES; min += WORK_TIME_STEP_MINUTES) {
      const opt = document.createElement('option')
      opt.value = String(min)
      opt.textContent = formatMinutesOption(min)
      startSelect.appendChild(opt)
    }
    for (let min = WORK_TIME_STEP_MINUTES; min <= DAY_MINUTES; min += WORK_TIME_STEP_MINUTES) {
      const opt = document.createElement('option')
      opt.value = String(min)
      opt.textContent = formatMinutesOption(min)
      endSelect.appendChild(opt)
    }
  }
  startSelect.value = String(data.workDayStart)
  endSelect.value = String(data.workDayEnd)
}

function populateWorkDays(data: CaldavSettings): void {
  const host = document.getElementById('work-days') as HTMLDivElement
  host.innerHTML = ''
  const selected = new Set(data.workDays)
  // Monday-first display
  const order: WeekdayIndex[] = [1, 2, 3, 4, 5, 6, 0]
  for (const day of order) {
    const label = document.createElement('label')
    label.className = 'work-day-option'
    const check = document.createElement('input')
    check.type = 'checkbox'
    check.name = 'workDays'
    check.value = String(day)
    check.checked = selected.has(day)
    const text = document.createElement('span')
    text.textContent = WEEKDAY_LABELS[day]
    label.append(check, text)
    host.appendChild(label)
  }
}

function readWorkSettingsFromForm(): Pick<CaldavSettings, 'workDayStart' | 'workDayEnd' | 'workDays'> {
  const start = normalizeWorkMinutes(
    (document.getElementById('workDayStart') as HTMLSelectElement).value,
    DEFAULT_WORK_DAY_START,
    0,
    DAY_MINUTES - WORK_TIME_STEP_MINUTES
  )
  let end = normalizeWorkMinutes(
    (document.getElementById('workDayEnd') as HTMLSelectElement).value,
    DEFAULT_WORK_DAY_END,
    WORK_TIME_STEP_MINUTES,
    DAY_MINUTES
  )
  if (end <= start) end = Math.min(DAY_MINUTES, start + WORK_TIME_STEP_MINUTES)
  const workDays = normalizeWorkDays(
    [...document.querySelectorAll<HTMLInputElement>('input[name="workDays"]:checked')].map((el) =>
      Number(el.value)
    )
  )
  return { workDayStart: start, workDayEnd: end, workDays }
}

function appendOffHoursBands(col: HTMLElement, totalHeight: number, workingDay: boolean): void {
  if (!workingDay) {
    const band = document.createElement('div')
    band.className = 'time-view-off-hours full'
    band.style.top = '0'
    band.style.height = `${totalHeight}px`
    col.appendChild(band)
    return
  }
  const { startMin, endMin } = workHours()
  if (startMin > 0) {
    const before = document.createElement('div')
    before.className = 'time-view-off-hours'
    before.style.top = '0'
    before.style.height = `${minutesToPx(startMin, totalHeight)}px`
    col.appendChild(before)
  }
  if (endMin < DAY_MINUTES) {
    const after = document.createElement('div')
    after.className = 'time-view-off-hours'
    after.style.top = `${minutesToPx(endMin, totalHeight)}px`
    after.style.height = `${minutesToPx(DAY_MINUTES - endMin, totalHeight)}px`
    col.appendChild(after)
  }
}

function startOfWeekOffset(): number {
  return 1
}

function weekdayNames(style: 'short' | 'narrow' = 'short'): string[] {
  const formatter = new Intl.DateTimeFormat(undefined, { weekday: style })
  const base = new Date(Date.UTC(2024, 0, 1))
  return Array.from({ length: 7 }, (_, i) => {
    const d = new Date(base)
    d.setUTCDate(base.getUTCDate() + i)
    return formatter.format(d)
  })
}

function applyTheme(theme: ThemeMode): void {
  document.documentElement.setAttribute('data-theme', theme)
  const light = document.getElementById('theme-light') as HTMLInputElement | null
  const dark = document.getElementById('theme-dark') as HTMLInputElement | null
  if (light && dark) {
    light.checked = theme === 'light'
    dark.checked = theme === 'dark'
  }
}

function applyShowEventTimes(show: boolean): void {
  document.documentElement.setAttribute('data-show-event-times', show ? 'true' : 'false')
  const input = document.getElementById('showEventTimes') as HTMLInputElement | null
  if (input) input.checked = show
}

function selectedTheme(): ThemeMode {
  const checked = settingsForm.querySelector('input[name="theme"]:checked') as HTMLInputElement | null
  return checked?.value === 'dark' ? 'dark' : 'light'
}

function setError(message: string | null): void {
  if (!message) {
    errorBanner.classList.add('hidden')
    errorBanner.textContent = ''
    return
  }
  errorBanner.textContent = message
  errorBanner.classList.remove('hidden')
}

function hasActiveBackgroundWork(): boolean {
  return calendarSyncing || writeQueue.length > 0 || writePumpRunning
}

function updateSyncIndicator(): void {
  const busy = hasActiveBackgroundWork()
  btnRefresh.classList.toggle('is-busy', busy)

  let message: string | null = null
  if (calendarSyncing) {
    message = calendarLoaded ? 'Syncing calendar…' : 'Loading calendar…'
  } else if (writeQueue.length > 0) {
    const head = writeQueue[0]
    message =
      writeQueue.length === 1 ? head.label : `${head.label} · ${writeQueue.length} queued`
  } else if (statusFlashMessage) {
    message = statusFlashMessage
  }

  if (!message) {
    syncStatus.classList.add('hidden')
    syncStatus.classList.remove('is-idle')
    syncStatus.setAttribute('hidden', '')
    syncStatusText.textContent = ''
    return
  }

  syncStatusText.textContent = message
  syncStatus.classList.toggle('is-idle', !busy && Boolean(statusFlashMessage))
  syncStatus.classList.remove('hidden')
  syncStatus.removeAttribute('hidden')
}

/** Brief non-blocking note next to refresh (never a banner). */
function setStatus(message: string | null): void {
  if (statusFlashTimer) {
    clearTimeout(statusFlashTimer)
    statusFlashTimer = null
  }
  statusFlashMessage = message
  updateSyncIndicator()
  if (!message) return
  statusFlashTimer = setTimeout(() => {
    statusFlashMessage = null
    statusFlashTimer = null
    updateSyncIndicator()
  }, 2200)
}

function enqueueWrite(
  job:
    | (Omit<Extract<WriteJob, { type: 'create' }>, 'id'> & { id?: string })
    | (Omit<Extract<WriteJob, { type: 'update' }>, 'id'> & { id?: string })
    | (Omit<Extract<WriteJob, { type: 'delete' }>, 'id'> & { id?: string })
): void {
  const full = {
    ...job,
    id: job.id || `${job.type}-${job.uid}-${Date.now()}`
  } as WriteJob
  writeQueue.push(full)
  pendingUids.add(job.uid)
  updateSyncIndicator()
  void pumpWriteQueue()
}

/** Re-read local store after the write queue drains — never between deletes. */
function scheduleHydrateAfterWrites(): void {
  hydrateAfterWritesNeeded = true
  if (hydrateAfterWritesTimer) clearTimeout(hydrateAfterWritesTimer)
  hydrateAfterWritesTimer = setTimeout(() => {
    hydrateAfterWritesTimer = null
    if (writePumpRunning || writeQueue.length > 0) {
      scheduleHydrateAfterWrites()
      return
    }
    if (!hydrateAfterWritesNeeded) return
    hydrateAfterWritesNeeded = false
    void hydrateEventsFromStore()
  }, 120)
}

async function pumpWriteQueue(): Promise<void> {
  if (writePumpRunning) return
  writePumpRunning = true
  updateSyncIndicator()

  while (writeQueue.length > 0) {
    const job = writeQueue[0]
    updateSyncIndicator()
    try {
      if (job.type === 'create') {
        const result = await api().createEvent(job.event)
        applyWriteResult(job.uid, result)
        // Creates need href/etag from server — refresh after queue drains.
        scheduleHydrateAfterWrites()
      } else if (job.type === 'update') {
        const result = await api().updateEvent(job.event, job.scope)
        applyWriteResult(job.uid, result)
        scheduleHydrateAfterWrites()
      } else {
        await api().deleteEvent(job.event, job.scope)
        clearDirty(job.uid)
        // Optimistic UI already removed the event; hydrate once the queue drains.
        scheduleHydrateAfterWrites()
      }
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      if (job.type === 'delete') {
        for (const ev of job.restore) {
          if (!events.some((e) => e.uid === ev.uid)) events.push(ev)
        }
        events.sort((a, b) => a.start.localeCompare(b.start))
        markDirty(job.uid)
        renderCalendar()
      }
      // create/update keep local dirty state already
    } finally {
      writeQueue.shift()
      if (!writeQueue.some((j) => j.uid === job.uid)) pendingUids.delete(job.uid)
      updateSyncIndicator()
    }
  }

  writePumpRunning = false
  updateSyncIndicator()
  if (hydrateAfterWritesNeeded) scheduleHydrateAfterWrites()
}

function setSettingsNavActive(sectionId: string): void {
  for (const btn of settingsNav.querySelectorAll('.settings-nav-item')) {
    const active = btn.getAttribute('data-settings-section') === sectionId
    btn.classList.toggle('active', active)
  }
}

function scrollToSettingsSection(sectionId: string): void {
  const section = document.getElementById(sectionId)
  if (!section) return
  setSettingsNavActive(sectionId)
  section.scrollIntoView({ behavior: 'smooth', block: 'start' })
}

function openSettings(sectionId = 'settings-appearance'): void {
  closeEventDetail()
  closeEventContextMenu()
  appRoot.classList.add('settings-open')
  settingsPage.classList.remove('hidden')
  settingsPage.removeAttribute('hidden')
  settingsPage.setAttribute('aria-hidden', 'false')
  calendarShell.setAttribute('aria-hidden', 'true')
  renderSettingsTags()
  renderTagMergeList()
  requestAnimationFrame(() => {
    const section = document.getElementById(sectionId) || document.getElementById('settings-appearance')
    if (section) {
      setSettingsNavActive(section.id)
      settingsScroll.scrollTop = Math.max(0, section.offsetTop - 12)
    }
  })
}

function closeSettings(): void {
  closeTagColorPicker()
  appRoot.classList.remove('settings-open')
  settingsPage.classList.add('hidden')
  settingsPage.setAttribute('hidden', '')
  settingsPage.setAttribute('aria-hidden', 'true')
  calendarShell.removeAttribute('aria-hidden')
}

function bindSettingsScrollSpy(): void {
  const sections = SETTINGS_SECTIONS.map((id) => document.getElementById(id)).filter(
    (el): el is HTMLElement => Boolean(el)
  )
  if (sections.length === 0) return

  const observer = new IntersectionObserver(
    (entries) => {
      const visible = entries
        .filter((e) => e.isIntersecting)
        .sort((a, b) => b.intersectionRatio - a.intersectionRatio)
      if (visible[0]?.target?.id) setSettingsNavActive(visible[0].target.id)
    },
    {
      root: settingsScroll,
      threshold: [0.2, 0.45, 0.7],
      rootMargin: '-10% 0px -55% 0px'
    }
  )
  for (const section of sections) observer.observe(section)
}

let appVersionCache = ''
let updateBusy = false

function formatUpdateCheckedAt(ts: number | null | undefined): string {
  if (!ts) return 'Not checked yet'
  try {
    return `Last checked ${new Date(ts).toLocaleString()}`
  } catch {
    return 'Not checked yet'
  }
}

function setUpdateStatus(message: string): void {
  const el = document.getElementById('update-status')
  if (el) el.textContent = message
}

async function refreshUpdateSettingsUi(): Promise<void> {
  const versionEl = document.getElementById('update-current-version')
  const lastEl = document.getElementById('update-last-check')
  try {
    if (!appVersionCache && api().getAppVersion) {
      appVersionCache = await api().getAppVersion()
    }
  } catch {
    appVersionCache = appVersionCache || 'unknown'
  }
  if (versionEl) versionEl.textContent = appVersionCache ? `v${appVersionCache}` : '…'
  if (lastEl) lastEl.textContent = formatUpdateCheckedAt(settings?.lastUpdateCheckAt)
}

async function persistUpdateSetting(
  patch: Partial<
    Pick<CaldavSettings, 'autoCheckUpdates' | 'autoDownloadUpdates' | 'allowPrereleaseUpdates'>
  >
): Promise<void> {
  settings = await api().saveSettings(patch)
  await refreshUpdateSettingsUi()
}

async function promptAndApplyUpdate(update: AppUpdateInfo): Promise<void> {
  const install = await askConfirm({
    title: 'Update available',
    message: `Version ${update.version} is available (you have ${appVersionCache || 'this build'}). Download and install now? The app will restart.`,
    confirmLabel: 'Update now',
    cancelLabel: 'Later'
  })
  if (!install) {
    setUpdateStatus(`Update ${update.version} available — install from Settings when ready.`)
    return
  }
  setUpdateStatus(`Downloading ${update.version}…`)
  setStatus(`Downloading update ${update.version}…`)
  try {
    await api().downloadUpdate()
    const restart = await askConfirm({
      title: 'Update ready',
      message: `Version ${update.version} downloaded. Restart now to finish installing?`,
      confirmLabel: 'Restart',
      cancelLabel: 'Later'
    })
    if (restart) await api().quitAndInstallUpdate()
    else setUpdateStatus(`Update ${update.version} ready — restart to install.`)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    setUpdateStatus(msg)
    setError(msg)
  }
}

async function runUpdateCheck(opts?: { manual?: boolean }): Promise<void> {
  if (updateBusy) return
  if (!api().checkForUpdates) {
    setUpdateStatus('Updates require the packaged app.')
    return
  }
  updateBusy = true
  const btn = document.getElementById('btn-check-updates') as HTMLButtonElement | null
  if (btn) btn.disabled = true
  setUpdateStatus('Checking for updates…')
  try {
    const result = await api().checkForUpdates()
    settings = await api().getSettings()
    await refreshUpdateSettingsUi()

    if (result.status === 'available') {
      setUpdateStatus(`Update ${result.update.version} available.`)
      if (settings?.autoDownloadUpdates) {
        setUpdateStatus(`Downloading ${result.update.version}…`)
        await api().downloadUpdate()
        const restart = await askConfirm({
          title: 'Update ready',
          message: `Version ${result.update.version} downloaded. Restart now to finish installing?`,
          confirmLabel: 'Restart',
          cancelLabel: 'Later'
        })
        if (restart) await api().quitAndInstallUpdate()
        else setUpdateStatus(`Update ${result.update.version} ready — restart to install.`)
      } else {
        await promptAndApplyUpdate(result.update)
      }
    } else if (result.status === 'not-available') {
      setUpdateStatus('You’re up to date.')
      if (opts?.manual) setStatus('You’re up to date')
    } else if (result.status === 'dev-disabled') {
      setUpdateStatus('Update checks run in the packaged AppImage.')
    } else {
      setUpdateStatus(result.message)
      if (opts?.manual) setError(result.message)
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    setUpdateStatus(msg)
    if (opts?.manual) setError(msg)
  } finally {
    updateBusy = false
    if (btn) btn.disabled = false
  }
}

function fillSettingsForm(data: CaldavSettings): void {
  ;(document.getElementById('autoCheckUpdates') as HTMLInputElement).checked =
    data.autoCheckUpdates !== false
  ;(document.getElementById('autoDownloadUpdates') as HTMLInputElement).checked = Boolean(
    data.autoDownloadUpdates
  )
  ;(document.getElementById('allowPrereleaseUpdates') as HTMLInputElement).checked = Boolean(
    data.allowPrereleaseUpdates
  )
  applyTheme(data.theme || 'light')
  applyShowEventTimes(Boolean(data.showEventTimes))
  populateWorkHourSelects(data)
  populateWorkDays(data)
  closeAccountEditor()
  renderAccountList()
  populateDefaultCalendarSelect()
  resetTagMergeEditor()
  renderTagMergeList()
  renderSidebarCalendars()
  renderSettingsTags()
  void refreshUpdateSettingsUi()
}

function populateCalendarSelect(calendars: CalendarInfo[], selectedUrl = ''): void {
  calendarSelect.innerHTML = ''
  if (calendars.length === 0) {
    const opt = document.createElement('option')
    opt.value = ''
    opt.textContent = 'Connect to list calendars…'
    calendarSelect.appendChild(opt)
    return
  }
  for (const cal of calendars) {
    const opt = document.createElement('option')
    opt.value = cal.url
    opt.textContent = cal.displayName
    if (cal.url === selectedUrl) opt.selected = true
    calendarSelect.appendChild(opt)
  }
}

function allEnabledUrls(): string[] {
  const fromAccounts = (settings?.accounts || []).flatMap((a) => a.enabledCalendarUrls)
  if (fromAccounts.length > 0) return [...new Set(fromAccounts)]
  if (settings?.enabledCalendarUrls?.length) return [...settings.enabledCalendarUrls]
  if (settings?.calendarUrl) return [settings.calendarUrl]
  return []
}

function accountForUrl(url: string | undefined): CaldavAccount | null {
  if (!url || !settings?.accounts?.length) return null
  return (
    settings.accounts.find((a) => a.enabledCalendarUrls.includes(url)) ||
    settings.accounts.find((a) => a.calendarUrl === url) ||
    null
  )
}

/** Raw CATEGORIES values discovered per account from loaded events. */
function discoveredRawTagsByAccount(): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>()
  for (const acc of settings?.accounts || []) {
    map.set(acc.id, new Set())
  }
  for (const ev of events) {
    const accountId = accountIdForCalendarUrl(ev.calendarUrl, settings?.accounts || [])
    if (!accountId) continue
    let set = map.get(accountId)
    if (!set) {
      set = new Set()
      map.set(accountId, set)
    }
    for (const tag of ev.categories || []) {
      const name = tag.trim()
      if (name) set.add(name)
    }
  }
  return map
}

function enabledCalendarSet(): Set<string> {
  return new Set(allEnabledUrls())
}

function hiddenCalendarSet(): Set<string> {
  return new Set(settings?.hiddenCalendarUrls || [])
}

function calendarIsShown(url: string): boolean {
  const enabled = enabledCalendarSet()
  if (enabled.size > 0 && !enabled.has(url)) return false
  return !hiddenCalendarSet().has(url)
}

function defaultCalendarUrl(): string {
  return settings?.defaultCalendarUrl || settings?.calendarUrl || ''
}

/** Calendars currently visible in the grid (enabled and not filtered out). */
function shownCalendarUrls(): string[] {
  return allEnabledUrls().filter((url) => calendarIsShown(url))
}

/**
 * Where new events are written. If the sidebar filter leaves exactly one
 * calendar visible, prefer that over the saved default.
 */
function writeTargetCalendarUrl(): string {
  const shown = shownCalendarUrls()
  if (shown.length === 1) return shown[0]
  const fallback = defaultCalendarUrl()
  if (fallback && (shown.length === 0 || shown.includes(fallback))) return fallback
  return shown[0] || fallback || ''
}

function renderSidebarCalendars(): void {
  calList.innerHTML = ''

  type Group = { id: string; label: string; calendars: CalendarInfo[] }
  const groups: Group[] = []

  if (knownCalendars.length > 0) {
    const byAccount = new Map<string, Group>()
    for (const cal of knownCalendars) {
      const id = cal.accountId || accountForUrl(cal.url)?.id || '_unknown'
      const label =
        cal.accountLabel || accountForUrl(cal.url)?.label || 'Calendars'
      let group = byAccount.get(id)
      if (!group) {
        group = { id, label, calendars: [] }
        byAccount.set(id, group)
        groups.push(group)
      }
      group.calendars.push(cal)
    }
  } else if ((settings?.accounts || []).length > 0) {
    for (const acc of settings!.accounts) {
      const urls = [
        ...new Set([
          ...acc.enabledCalendarUrls,
          ...(acc.calendarUrl ? [acc.calendarUrl] : [])
        ])
      ]
      if (urls.length === 0) continue
      groups.push({
        id: acc.id,
        label: acc.label,
        calendars: urls.map((url) => ({
          url,
          displayName:
            url === acc.calendarUrl && acc.calendarDisplayName
              ? acc.calendarDisplayName
              : url,
          accountId: acc.id,
          accountLabel: acc.label
        }))
      })
    }
  } else if (settings?.calendarUrl) {
    groups.push({
      id: '_legacy',
      label: 'Calendars',
      calendars: [
        {
          url: settings.calendarUrl,
          displayName: settings.calendarDisplayName || 'Calendar'
        }
      ]
    })
  }

  if (groups.length === 0) return

  const showGroupLabels = groups.length > 1 || (settings?.accounts || []).length > 1
  let colorIdx = 0

  for (const group of groups) {
    const host = document.createElement('div')
    host.className = 'cal-account-group'
    if (showGroupLabels) {
      const labelEl = document.createElement('div')
      labelEl.className = 'cal-account-label'
      labelEl.textContent = group.label
      host.appendChild(labelEl)
    }

    for (const cal of group.calendars) {
      const row = document.createElement('div')
      row.className = 'cal-item'
      const isOn = calendarIsShown(cal.url)
      if (!isOn) row.classList.add('dimmed')

      const check = document.createElement('input')
      check.type = 'checkbox'
      check.checked = isOn
      check.title = `Show ${cal.displayName}`
      check.addEventListener('change', () => {
        void toggleCalendarVisibility(cal, check.checked)
      })

      const dot = document.createElement('span')
      dot.className = 'cal-dot'
      dot.style.background = cal.color || CAL_COLORS[colorIdx % CAL_COLORS.length]
      colorIdx += 1

      const name = document.createElement('span')
      name.textContent = cal.displayName

      row.append(check, dot, name)
      host.appendChild(row)
    }
    calList.appendChild(host)
  }
}

async function toggleCalendarVisibility(cal: CalendarInfo, visible: boolean): Promise<void> {
  const account =
    (cal.accountId
      ? (settings?.accounts || []).find((a) => a.id === cal.accountId)
      : null) || accountForUrl(cal.url)

  // Sidebar checkbox is a view filter only. Keep the calendar synced/local;
  // just omit it from the grid when unchecked.
  const hidden = new Set(settings?.hiddenCalendarUrls || [])
  if (visible) hidden.delete(cal.url)
  else hidden.add(cal.url)

  let firstEnable = false
  if (visible && account && !account.enabledCalendarUrls.includes(cal.url)) {
    firstEnable = true
    settings = await api().saveAccount({
      ...account,
      enabledCalendarUrls: [...account.enabledCalendarUrls, cal.url]
    })
  }

  settings = await api().saveSettings({ hiddenCalendarUrls: [...hidden] })
  populateDefaultCalendarSelect()
  renderSidebarCalendars()

  if (firstEnable) {
    // Newly opted into sync — fetch once. Showing/hiding never force-syncs.
    calendarLoaded = false
    lastSyncedAt = 0
    await loadEvents(false)
    return
  }

  renderCalendar()
}

function renderAccountCalendarList(calendars: CalendarInfo[]): void {
  const host = document.getElementById('account-calendar-list') as HTMLDivElement | null
  if (!host) return
  host.innerHTML = ''
  if (calendars.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'cal-list-empty'
    empty.textContent = 'Test connection to list calendars'
    host.appendChild(empty)
    return
  }
  for (const cal of calendars) {
    const row = document.createElement('label')
    row.className = 'account-cal-row'
    const check = document.createElement('input')
    check.type = 'checkbox'
    check.checked = draftEnabledCalendarUrls.includes(cal.url)
    check.addEventListener('change', () => {
      const set = new Set(draftEnabledCalendarUrls)
      if (check.checked) set.add(cal.url)
      else set.delete(cal.url)
      draftEnabledCalendarUrls = [...set]
    })
    const name = document.createElement('span')
    name.textContent = cal.displayName || cal.url
    row.append(check, name)
    host.appendChild(row)
  }
}

function accountHostLabel(serverUrl: string): string {
  try {
    return new URL(serverUrl).host || serverUrl
  } catch {
    return serverUrl.replace(/^https?:\/\//, '').replace(/\/+$/, '') || serverUrl
  }
}

function accountDisplayTitle(acc: CaldavAccount): string {
  const label = (acc.label || '').trim()
  const host = accountHostLabel(acc.serverUrl)
  // Avoid duplicated email@host@server labels from older defaults.
  if (!label || label === `${acc.username}@${host}`) return host || acc.username || 'Account'
  return label
}

function calendarOptionLabel(accLabel: string, displayName: string): string {
  const name = displayName.trim() || 'Calendar'
  const prefix = accLabel.trim()
  if (!prefix || prefix === name) return name
  return `${prefix} — ${name}`
}

function populateDefaultCalendarSelect(): void {
  const sel = document.getElementById('default-calendar-url') as HTMLSelectElement | null
  if (!sel) return
  const current = defaultCalendarUrl()
  sel.innerHTML = ''
  const none = document.createElement('option')
  none.value = ''
  none.textContent = 'None'
  sel.appendChild(none)

  const seen = new Set<string>()
  const add = (url: string, label: string) => {
    if (!url || seen.has(url)) return
    seen.add(url)
    const opt = document.createElement('option')
    opt.value = url
    opt.textContent = label
    if (url === current) opt.selected = true
    sel.appendChild(opt)
  }

  const nameByUrl = new Map(knownCalendars.map((c) => [c.url, c.displayName]))
  const accountsById = new Map((settings?.accounts || []).map((a) => [a.id, a]))
  for (const acc of settings?.accounts || []) {
    const title = accountDisplayTitle(acc)
    for (const url of acc.enabledCalendarUrls) {
      add(
        url,
        calendarOptionLabel(
          title,
          nameByUrl.get(url) ||
            (acc.calendarUrl === url ? acc.calendarDisplayName : '') ||
            'Calendar'
        )
      )
    }
    if (acc.calendarUrl) {
      add(
        acc.calendarUrl,
        calendarOptionLabel(
          title,
          nameByUrl.get(acc.calendarUrl) || acc.calendarDisplayName || 'Calendar'
        )
      )
    }
  }
  for (const cal of knownCalendars) {
    const acc = cal.accountId ? accountsById.get(cal.accountId) : undefined
    const prefix = acc ? accountDisplayTitle(acc) : cal.accountLabel || ''
    add(cal.url, calendarOptionLabel(prefix, cal.displayName))
  }
}

function renderAccountList(): void {
  const list = document.getElementById('account-list') as HTMLDivElement | null
  if (!list) return
  list.innerHTML = ''
  const accounts = settings?.accounts || []
  if (accounts.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'account-list-empty'
    empty.textContent = 'No accounts yet — add a CalDAV server to get started.'
    list.appendChild(empty)
    return
  }

  for (const acc of accounts) {
    const row = document.createElement('div')
    row.className = 'account-item'

    const icon = document.createElement('div')
    icon.className = 'account-item-icon'
    icon.setAttribute('aria-hidden', 'true')
    icon.innerHTML = '<i class="fa-solid fa-cloud"></i>'

    const info = document.createElement('div')
    info.className = 'account-item-info'
    const title = document.createElement('strong')
    const titleText = accountDisplayTitle(acc)
    title.textContent = titleText
    const meta = document.createElement('small')
    const serverHost = accountHostLabel(acc.serverUrl)
    const calCount = acc.enabledCalendarUrls.length
    const calText = calCount === 1 ? '1 calendar' : `${calCount} calendars`
    const metaParts = [acc.username]
    if (serverHost && titleText !== serverHost) metaParts.push(serverHost)
    metaParts.push(calText)
    meta.textContent = metaParts.filter(Boolean).join(' · ')
    info.append(title, meta)

    const actions = document.createElement('div')
    actions.className = 'account-item-actions'
    const editBtn = document.createElement('button')
    editBtn.type = 'button'
    editBtn.className = 'text-btn'
    editBtn.innerHTML = '<i class="fa-solid fa-pen" aria-hidden="true"></i> Edit'
    editBtn.addEventListener('click', () => openAccountEditor(acc))
    const removeBtn = document.createElement('button')
    removeBtn.type = 'button'
    removeBtn.className = 'text-btn danger-text-btn'
    removeBtn.innerHTML = '<i class="fa-solid fa-trash" aria-hidden="true"></i> Remove'
    removeBtn.addEventListener('click', () => void onRemoveAccount(acc.id))
    actions.append(editBtn, removeBtn)

    row.append(icon, info, actions)
    list.appendChild(row)
  }
}

function openAccountEditor(account: CaldavAccount | null): void {
  const editor = document.getElementById('account-editor') as HTMLElement | null
  if (!editor) return
  editor.classList.remove('hidden')
  draftEnabledCalendarUrls = account ? [...account.enabledCalendarUrls] : []
  ;(document.getElementById('account-editor-title') as HTMLElement).textContent = account
    ? 'Edit account'
    : 'Add account'
  ;(document.getElementById('account-edit-id') as HTMLInputElement).value = account?.id || ''
  ;(document.getElementById('account-label') as HTMLInputElement).value = account?.label || ''
  ;(document.getElementById('serverUrl') as HTMLInputElement).value = account?.serverUrl || ''
  ;(document.getElementById('username') as HTMLInputElement).value = account?.username || ''
  ;(document.getElementById('password') as HTMLInputElement).value = account?.password || ''

  const listed = account
    ? knownCalendars.filter((c) => c.accountId === account.id)
    : []
  renderAccountCalendarList(listed)
  populateCalendarSelect(listed, account?.calendarUrl || '')
}

function closeAccountEditor(): void {
  const editor = document.getElementById('account-editor') as HTMLElement | null
  if (!editor) return
  editor.classList.add('hidden')
  draftEnabledCalendarUrls = []
  ;(document.getElementById('account-edit-id') as HTMLInputElement).value = ''
  ;(document.getElementById('account-label') as HTMLInputElement).value = ''
  ;(document.getElementById('serverUrl') as HTMLInputElement).value = ''
  ;(document.getElementById('username') as HTMLInputElement).value = ''
  ;(document.getElementById('password') as HTMLInputElement).value = ''
  renderAccountCalendarList([])
  populateCalendarSelect([], '')
}

async function onRemoveAccount(accountId: string): Promise<void> {
  try {
    settings = await api().removeAccount(accountId)
    const editId = (document.getElementById('account-edit-id') as HTMLInputElement).value
    if (editId === accountId) closeAccountEditor()
    renderAccountList()
    populateDefaultCalendarSelect()
    renderTagMergeList()
    try {
      knownCalendars = await api().listCalendars()
    } catch {
      knownCalendars = knownCalendars.filter((c) => c.accountId !== accountId)
    }
    renderSidebarCalendars()
    calendarLoaded = false
    lastSyncedAt = 0
    await loadEvents(true)
    setStatus('Account removed')
  } catch (err) {
    setError(err instanceof Error ? err.message : String(err))
  }
}

async function onSaveAccount(): Promise<void> {
  const id = (document.getElementById('account-edit-id') as HTMLInputElement).value.trim()
  const label = (document.getElementById('account-label') as HTMLInputElement).value.trim()
  const serverUrl = (document.getElementById('serverUrl') as HTMLInputElement).value.trim()
  const username = (document.getElementById('username') as HTMLInputElement).value.trim()
  const password = (document.getElementById('password') as HTMLInputElement).value
  const calendarUrl = calendarSelect.value
  const selected = calendarSelect.selectedOptions[0]
  const calendarDisplayName =
    calendarUrl && selected?.textContent ? selected.textContent : ''

  if (!serverUrl || !username || !password) {
    setError('Fill in server URL, username, and password.')
    return
  }

  let enabled = [...draftEnabledCalendarUrls]
  if (calendarUrl && !enabled.includes(calendarUrl)) enabled = [...enabled, calendarUrl]

  try {
    settings = await api().saveAccount({
      id: id || undefined,
      label,
      serverUrl,
      username,
      password,
      enabledCalendarUrls: enabled,
      calendarUrl,
      calendarDisplayName
    })
    closeAccountEditor()
    renderAccountList()
    populateDefaultCalendarSelect()
    try {
      knownCalendars = await api().listCalendars()
    } catch {
      // keep existing list
    }
    renderSidebarCalendars()
    setError(null)
    setStatus('Account saved')
    calendarLoaded = false
    lastSyncedAt = 0
    await loadEvents(true)
  } catch (err) {
    setError(err instanceof Error ? err.message : String(err))
  }
}

function setTagMergeColorDraft(hex: string): void {
  const normalized = normalizeHexColor(hex) || CAL_COLORS[0]
  const hidden = document.getElementById('tag-merge-color') as HTMLInputElement | null
  const btn = document.getElementById('tag-merge-color-btn') as HTMLButtonElement | null
  if (hidden) hidden.value = normalized
  if (btn) {
    btn.style.background = normalized
    btn.title = `Color ${normalized}`
    btn.setAttribute('aria-label', `Pick merge color (${normalized})`)
  }
}

function resetTagMergeEditor(): void {
  editingMergeId = null
  ;(document.getElementById('tag-merge-label') as HTMLInputElement).value = ''
  setTagMergeColorDraft(CAL_COLORS[0])
  const host = document.getElementById('tag-merge-members') as HTMLDivElement | null
  if (host) host.innerHTML = ''
}

function renderTagMergeList(): void {
  const host = document.getElementById('tag-merge-list') as HTMLDivElement | null
  if (!host) return
  host.innerHTML = ''
  const merges = settings?.tagMerges || []
  if (merges.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'cal-list-empty'
    empty.textContent = 'No merges yet'
    host.appendChild(empty)
    return
  }

  const accountsById = new Map((settings?.accounts || []).map((a) => [a.id, a]))
  for (const merge of merges) {
    const row = document.createElement('div')
    row.className = 'tag-merge-item'

    const swatch = document.createElement('span')
    swatch.className = 'tag-merge-swatch'
    swatch.style.background = merge.color

    const info = document.createElement('div')
    info.className = 'tag-merge-info'
    const title = document.createElement('strong')
    title.textContent = merge.label
    const meta = document.createElement('small')
    meta.textContent = merge.members
      .map((m) => {
        const acc = accountsById.get(m.accountId)
        return `${acc?.label || m.accountId}: ${m.rawTag}`
      })
      .join(' · ')
    info.append(title, meta)

    const actions = document.createElement('div')
    actions.className = 'tag-merge-actions'
    const editBtn = document.createElement('button')
    editBtn.type = 'button'
    editBtn.className = 'text-btn'
    editBtn.textContent = 'Edit'
    editBtn.addEventListener('click', () => openTagMergeEditor(merge))
    const unmergeBtn = document.createElement('button')
    unmergeBtn.type = 'button'
    unmergeBtn.className = 'text-btn'
    unmergeBtn.textContent = 'Unmerge'
    unmergeBtn.addEventListener('click', () => void onUnmergeTag(merge.id))
    actions.append(editBtn, unmergeBtn)

    row.append(swatch, info, actions)
    host.appendChild(row)
  }
}

function openTagMergeEditor(merge: TagMerge): void {
  editingMergeId = merge.id
  ;(document.getElementById('tag-merge-label') as HTMLInputElement).value = merge.label
  setTagMergeColorDraft(normalizeHexColor(merge.color) || CAL_COLORS[0])
  const host = document.getElementById('tag-merge-members') as HTMLDivElement | null
  if (!host) return
  host.innerHTML = ''
  for (const member of merge.members) {
    appendTagMergeMemberRow(member)
  }
}

function appendTagMergeMemberRow(member?: TagMergeMember): void {
  const host = document.getElementById('tag-merge-members') as HTMLDivElement | null
  if (!host) return
  const accounts = settings?.accounts || []
  const byAccount = discoveredRawTagsByAccount()

  const row = document.createElement('div')
  row.className = 'tag-merge-member-row'

  const accountSelect = document.createElement('select')
  accountSelect.className = 'tag-merge-account'
  accountSelect.setAttribute('aria-label', 'Account')
  const blankAcc = document.createElement('option')
  blankAcc.value = ''
  blankAcc.textContent = 'Account…'
  accountSelect.appendChild(blankAcc)
  for (const acc of accounts) {
    const opt = document.createElement('option')
    opt.value = acc.id
    opt.textContent = acc.label
    if (member?.accountId === acc.id) opt.selected = true
    accountSelect.appendChild(opt)
  }

  const tagSelect = document.createElement('select')
  tagSelect.className = 'tag-merge-raw-tag'
  tagSelect.setAttribute('aria-label', 'Raw tag')

  const fillTags = () => {
    const accountId = accountSelect.value
    const tags = accountId ? [...(byAccount.get(accountId) || [])].sort() : []
    const selected = tagSelect.value || member?.rawTag || ''
    tagSelect.innerHTML = ''
    const blank = document.createElement('option')
    blank.value = ''
    blank.textContent = tags.length ? 'Tag…' : 'No tags discovered'
    tagSelect.appendChild(blank)
    for (const tag of tags) {
      const opt = document.createElement('option')
      opt.value = tag
      opt.textContent = tag
      if (tag === selected) opt.selected = true
      tagSelect.appendChild(opt)
    }
    if (selected && !tags.includes(selected)) {
      const opt = document.createElement('option')
      opt.value = selected
      opt.textContent = selected
      opt.selected = true
      tagSelect.appendChild(opt)
    }
  }
  fillTags()
  accountSelect.addEventListener('change', () => fillTags())

  const removeBtn = document.createElement('button')
  removeBtn.type = 'button'
  removeBtn.className = 'text-btn'
  removeBtn.textContent = 'Remove'
  removeBtn.addEventListener('click', () => row.remove())

  row.append(accountSelect, tagSelect, removeBtn)
  host.appendChild(row)
}

function readTagMergeMembersFromEditor(): TagMergeMember[] {
  const host = document.getElementById('tag-merge-members') as HTMLDivElement | null
  if (!host) return []
  const members: TagMergeMember[] = []
  const seen = new Set<string>()
  for (const row of host.querySelectorAll('.tag-merge-member-row')) {
    const accountId = (row.querySelector('.tag-merge-account') as HTMLSelectElement | null)
      ?.value
      .trim()
    const rawTag = (row.querySelector('.tag-merge-raw-tag') as HTMLSelectElement | null)
      ?.value
      .trim()
    if (!accountId || !rawTag) continue
    const key = `${accountId}\0${rawTag}`
    if (seen.has(key)) continue
    seen.add(key)
    members.push({ accountId, rawTag })
  }
  return members
}

function rewriteTagPrefsForMerge(
  merge: TagMerge,
  tagOrder: string[],
  tagColors: Record<string, string>,
  hiddenTags: string[],
  suppressedTags: string[]
): {
  tagOrder: string[]
  tagColors: Record<string, string>
  hiddenTags: string[]
  suppressedTags: string[]
} {
  const mergeKeyStr = `merge:${merge.id}`
  const memberNames = new Set(merge.members.map((m) => m.rawTag.trim().toLowerCase()))
  const isMember = (tag: string) => {
    const t = tag.trim()
    if (!t) return false
    if (t === mergeKeyStr) return true
    return memberNames.has(t.toLowerCase())
  }

  const nextOrder: string[] = []
  let inserted = false
  for (const tag of tagOrder) {
    if (isMember(tag)) {
      if (!inserted) {
        nextOrder.push(mergeKeyStr)
        inserted = true
      }
      continue
    }
    nextOrder.push(tag)
  }
  if (!inserted) nextOrder.push(mergeKeyStr)

  const nextColors = { ...tagColors }
  let inherited = nextColors[mergeKeyStr] || merge.color
  for (const key of Object.keys(nextColors)) {
    if (isMember(key) && key !== mergeKeyStr) {
      if (!inherited) inherited = nextColors[key]
      delete nextColors[key]
    }
  }
  if (inherited) nextColors[mergeKeyStr] = inherited

  const rewriteList = (list: string[]) => {
    const out: string[] = []
    let saw = false
    for (const tag of list) {
      if (isMember(tag)) {
        if (!saw) {
          out.push(mergeKeyStr)
          saw = true
        }
        continue
      }
      out.push(tag)
    }
    return out
  }

  return {
    tagOrder: nextOrder,
    tagColors: nextColors,
    hiddenTags: rewriteList(hiddenTags),
    suppressedTags: rewriteList(suppressedTags)
  }
}

async function onSaveTagMerge(): Promise<void> {
  const label = (document.getElementById('tag-merge-label') as HTMLInputElement).value.trim()
  const colorRaw = (document.getElementById('tag-merge-color') as HTMLInputElement).value
  const color = normalizeHexColor(colorRaw) || colorRaw
  const members = readTagMergeMembersFromEditor()
  if (!label || !color) {
    setError('Merge needs a display name and color.')
    return
  }
  if (members.length === 0) {
    setError('Add at least one account tag to the merge.')
    return
  }
  const id = editingMergeId || newLocalId('merge')
  const nextMerge: TagMerge = { id, label, color, members }
  const others = (settings?.tagMerges || []).filter((m) => m.id !== id)
  const prefs = rewriteTagPrefsForMerge(
    nextMerge,
    settings?.tagOrder || [],
    { ...(settings?.tagColors || {}) },
    settings?.hiddenTags || [],
    settings?.suppressedTags || []
  )
  try {
    settings = await api().saveSettings({
      tagMerges: [...others, nextMerge],
      ...prefs
    })
    resetTagMergeEditor()
    renderTagMergeList()
    renderSidebarTags()
    renderSettingsTags()
    renderCalendar()
    setError(null)
    setStatus('Tag merge saved')
  } catch (err) {
    setError(err instanceof Error ? err.message : String(err))
  }
}

async function onUnmergeTag(mergeId: string): Promise<void> {
  const tagMerges = (settings?.tagMerges || []).filter((m) => m.id !== mergeId)
  const mergeKey = `merge:${mergeId}`
  const strip = (list: string[]) => list.filter((t) => t !== mergeKey)
  try {
    settings = await api().saveSettings({
      tagMerges,
      tagOrder: strip(settings?.tagOrder || []),
      hiddenTags: strip(settings?.hiddenTags || []),
      suppressedTags: strip(settings?.suppressedTags || [])
    })
    if (editingMergeId === mergeId) resetTagMergeEditor()
    renderTagMergeList()
    renderSidebarTags()
    renderSettingsTags()
    renderCalendar()
    setStatus('Tag unmerged')
  } catch (err) {
    setError(err instanceof Error ? err.message : String(err))
  }
}

function dayKey(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function localDateFromIso(iso: string): Date {
  return new Date(iso)
}

function hiddenTagSet(): Set<string> {
  const merges = settings?.tagMerges || []
  return new Set((settings?.hiddenTags || []).map((t) => canonicalizeTagKey(t, merges)))
}

function suppressedTagSet(): Set<string> {
  const merges = settings?.tagMerges || []
  return new Set((settings?.suppressedTags || []).map((t) => canonicalizeTagKey(t, merges)))
}

/** One-shot: collapse raw member names in prefs after merges were added. */
async function migrateTagPrefsForMerges(): Promise<void> {
  if (!settings?.tagMerges?.length) return
  let tagOrder = [...(settings.tagOrder || [])]
  let tagColors = { ...(settings.tagColors || {}) }
  let hiddenTags = [...(settings.hiddenTags || [])]
  let suppressedTags = [...(settings.suppressedTags || [])]
  let changed = false
  for (const merge of settings.tagMerges) {
    const before = JSON.stringify({ tagOrder, tagColors, hiddenTags, suppressedTags })
    const next = rewriteTagPrefsForMerge(merge, tagOrder, tagColors, hiddenTags, suppressedTags)
    tagOrder = next.tagOrder
    tagColors = next.tagColors
    hiddenTags = next.hiddenTags
    suppressedTags = next.suppressedTags
    if (JSON.stringify({ tagOrder, tagColors, hiddenTags, suppressedTags }) !== before) {
      changed = true
    }
  }
  if (!changed) return
  settings = await api().saveSettings({ tagOrder, tagColors, hiddenTags, suppressedTags })
}

function matchesSearch(ev: CalendarEvent): boolean {
  const q = searchQuery.trim().toLowerCase()
  if (!q) return true
  const hay = [
    ev.summary,
    ev.location || '',
    ev.description || '',
    ...(ev.categories || [])
  ]
    .join(' ')
    .toLowerCase()
  return hay.includes(q)
}

let mergeLookupCache: { merges: TagMerge[]; map: Map<string, TagMerge> } | null = null

function mergeLookupForSettings(): Map<string, TagMerge> | undefined {
  const merges = settings?.tagMerges
  if (!merges?.length) return undefined
  if (mergeLookupCache?.merges === merges) return mergeLookupCache.map
  const map = buildMergeLookup(merges)
  mergeLookupCache = { merges, map }
  return map
}

/** Bumped whenever `events` is replaced or tags need rediscovery. */
let eventsGeneration = 0

type TagListCache = {
  settings: CaldavSettings | null
  eventsGeneration: number
  remembered: string[]
  ordered: string[]
  orderedWithSuppressed: string[]
  priority: Map<string, number>
}

let tagListCache: TagListCache | null = null

function invalidateTagListCache(): void {
  tagListCache = null
}

function noteEventsReplaced(): void {
  eventsGeneration += 1
  invalidateTagListCache()
}

type VisibilityContext = {
  enabledCals: Set<string>
  hiddenCals: Set<string>
  hiddenTags: Set<string>
  lookup: Map<string, TagMerge> | undefined
  hasSettings: boolean
}

function visibilityContext(): VisibilityContext {
  return {
    enabledCals: enabledCalendarSet(),
    hiddenCals: hiddenCalendarSet(),
    hiddenTags: hiddenTagSet(),
    lookup: mergeLookupForSettings(),
    hasSettings: Boolean(settings)
  }
}

function calendarShownInContext(url: string, ctx: VisibilityContext): boolean {
  if (ctx.enabledCals.size > 0 && !ctx.enabledCals.has(url)) return false
  return !ctx.hiddenCals.has(url)
}

function eventIsVisible(ev: CalendarEvent, ctx?: VisibilityContext): boolean {
  if (!matchesSearch(ev)) return false
  const vis = ctx || visibilityContext()
  if (ev.calendarUrl && !calendarShownInContext(ev.calendarUrl, vis)) return false
  const cats = ev.categories || []
  if (cats.length === 0) return true
  const cfg = settings
  if (!vis.hasSettings || !cfg) return true
  return cats.some((raw) => {
    const name = raw.trim()
    if (!name) return false
    const disp = resolveTagDisplay(name, ev, cfg, vis.lookup)
    return !vis.hiddenTags.has(disp.key)
  })
}

function eventsForDay(day: Date, index?: Map<string, CalendarEvent[]>): CalendarEvent[] {
  if (index) return index.get(dayKey(day)) || []
  const dayStart = new Date(day.getFullYear(), day.getMonth(), day.getDate())
  const dayEnd = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1)
  const ctx = visibilityContext()

  return events.filter((ev) => {
    if (!eventIsVisible(ev, ctx)) return false
    const start = localDateFromIso(ev.start)
    let end = localDateFromIso(ev.end)
    if (ev.allDay && end.getTime() === start.getTime()) {
      end = new Date(end.getTime() + 24 * 60 * 60 * 1000)
    }
    return start < dayEnd && end > dayStart
  })
}

/** One pass over `events` for the visible days — week flips were O(days × all events). */
function buildDayEventIndex(days: Date[]): Map<string, CalendarEvent[]> {
  const index = new Map<string, CalendarEvent[]>()
  if (days.length === 0) return index
  const dayStarts: { key: string; start: number; end: number }[] = []
  for (const day of days) {
    const start = new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime()
    const end = start + 24 * 60 * 60 * 1000
    const key = dayKey(day)
    dayStarts.push({ key, start, end })
    index.set(key, [])
  }
  const rangeStart = dayStarts[0].start
  const rangeEnd = dayStarts[dayStarts.length - 1].end
  const ctx = visibilityContext()

  for (const ev of events) {
    if (!eventIsVisible(ev, ctx)) continue
    const start = localDateFromIso(ev.start).getTime()
    let end = localDateFromIso(ev.end).getTime()
    if (ev.allDay && end === start) end += 24 * 60 * 60 * 1000
    if (end <= rangeStart || start >= rangeEnd) continue
    for (const day of dayStarts) {
      if (start < day.end && end > day.start) {
        index.get(day.key)!.push(ev)
      }
    }
  }
  return index
}

function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace('#', '')
  const full =
    clean.length === 3
      ? clean
          .split('')
          .map((c) => c + c)
          .join('')
      : clean
  const n = Number.parseInt(full, 16)
  if (Number.isNaN(n) || full.length !== 6) return `rgba(96, 165, 250, ${alpha})`
  const r = (n >> 16) & 255
  const g = (n >> 8) & 255
  const b = n & 255
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

function colorForTag(tag: string): string {
  const key = canonicalizeTagKey(tag, settings?.tagMerges || [])
  if (key.startsWith('merge:') && settings?.tagMerges?.length) {
    const merge = settings.tagMerges.find((m) => m.id === key.slice('merge:'.length))
    if (merge?.color) return merge.color
  }
  const colors = { ...DEFAULT_TAG_COLORS, ...(settings?.tagColors || {}) }
  return colors[key] || colors[tag] || DEFAULT_TAG_COLORS[tag] || CAL_COLORS[0]
}

function tagDisplayLabel(key: string): string {
  const canon = canonicalizeTagKey(key, settings?.tagMerges || [])
  if (canon.startsWith('merge:') && settings?.tagMerges?.length) {
    const merge = settings.tagMerges.find((m) => m.id === canon.slice('merge:'.length))
    if (merge?.label) return merge.label
  }
  return key
}

function tagPriorityIndex(tag: string): number {
  const cache = ensureTagListCache()
  const canon = canonicalizeTagKey(tag, settings?.tagMerges || [])
  return cache.priority.get(canon) ?? 10_000
}

/** Visual tag keys for an event (merge:id or raw), highest priority first. */
function orderedTagsForEvent(ev: CalendarEvent): string[] {
  if (!settings) {
    return [...(ev.categories || [])].map((t) => t.trim()).filter(Boolean)
  }
  const hidden = hiddenTagSet()
  const suppressed = suppressedTagSet()
  const lookup = mergeLookupForSettings()
  const keys = new Set<string>()
  for (const raw of ev.categories || []) {
    const name = raw.trim()
    if (!name) continue
    const disp = resolveTagDisplay(name, ev, settings, lookup)
    if (hidden.has(disp.key) || suppressed.has(disp.key)) continue
    keys.add(disp.key)
  }
  return [...keys].sort((a, b) => {
    const diff = tagPriorityIndex(a) - tagPriorityIndex(b)
    return diff !== 0 ? diff : tagDisplayLabel(a).localeCompare(tagDisplayLabel(b))
  })
}

function eventTagBackground(ev: CalendarEvent, alpha: number): string {
  const tags = orderedTagsForEvent(ev)
  const color = tags.length > 0 ? colorForTag(tags[0]) : CAL_COLORS[0]
  return hexToRgba(color, alpha)
}

/** Primary tag → fill; first other tag → right border accent. */
function applyEventTagAccent(host: HTMLElement, ev: CalendarEvent): void {
  const tags = orderedTagsForEvent(ev)
  const secondary = tags[1]
  if (secondary) {
    host.style.borderRight = `3px solid ${colorForTag(secondary)}`
    host.classList.add('has-secondary-tag')
  } else {
    host.style.borderRight = ''
    host.classList.remove('has-secondary-tag')
  }
}

/** Display keys (merge:id or raw) present on currently loaded events. */
function discoveredTagsFromEvents(): string[] {
  const names = new Set<string>()
  const lookup = mergeLookupForSettings()
  for (const ev of events) {
    for (const tag of ev.categories || []) {
      const name = tag.trim()
      if (!name) continue
      if (settings) {
        names.add(resolveTagDisplay(name, ev, settings, lookup).key)
      } else {
        names.add(name)
      }
    }
  }
  return [...names]
}

function buildTagPriorityMap(merges: TagMerge[]): Map<string, number> {
  const order = settings?.tagOrder || []
  const map = new Map<string, number>()
  order.forEach((tag, idx) => {
    const canon = canonicalizeTagKey(tag, merges)
    if (!map.has(canon)) map.set(canon, idx)
  })
  return map
}

function ensureTagListCache(): TagListCache {
  if (
    tagListCache &&
    tagListCache.settings === settings &&
    tagListCache.eventsGeneration === eventsGeneration
  ) {
    return tagListCache
  }

  const merges = settings?.tagMerges || []
  const priority = buildTagPriorityMap(merges)
  const names = new Set<string>()
  const add = (tag: string) => {
    const name = tag.trim()
    if (!name) return
    names.add(canonicalizeTagKey(name, merges))
  }
  for (const tag of discoveredTagsFromEvents()) add(tag)
  for (const merge of merges) add(`merge:${merge.id}`)
  for (const tag of settings?.tagOrder || []) add(tag)
  for (const tag of Object.keys(settings?.tagColors || {})) add(tag)
  for (const tag of settings?.hiddenTags || []) add(tag)
  for (const tag of settings?.suppressedTags || []) add(tag)

  const remembered = [...names].sort((a, b) => {
    const diff = (priority.get(a) ?? 10_000) - (priority.get(b) ?? 10_000)
    return diff !== 0 ? diff : tagDisplayLabel(a).localeCompare(tagDisplayLabel(b))
  })

  const suppressed = suppressedTagSet()
  const knownVisible = remembered.filter((tag) => !suppressed.has(tag))
  const buildOrdered = (known: string[]) => {
    const knownSet = new Set(known)
    const saved = settings?.tagOrder?.length ? settings.tagOrder : []
    const ordered: string[] = []
    for (const tag of saved) {
      const canon = canonicalizeTagKey(tag, merges)
      if (knownSet.has(canon) && !ordered.includes(canon)) ordered.push(canon)
    }
    for (const tag of known) {
      if (!ordered.includes(tag)) ordered.push(tag)
    }
    return ordered
  }

  tagListCache = {
    settings,
    eventsGeneration,
    remembered,
    ordered: buildOrdered(knownVisible),
    orderedWithSuppressed: buildOrdered(remembered),
    priority
  }
  return tagListCache
}

/**
 * All tags we should remember in the UI: current events plus anything the user
 * already configured (colors / hide / suppress / order / merges). Range sync must not
 * make prefs look "reset" when a tag is only off-screen.
 * Raw names that belong to a merge collapse to `merge:id` so both members don't show.
 */
function rememberedTags(): string[] {
  return ensureTagListCache().remembered
}

/** @deprecated name kept for call sites — now remembers prefs across views */
function discoveredTags(): string[] {
  return rememberedTags()
}

function orderedTagList(includeSuppressed: boolean): string[] {
  const cache = ensureTagListCache()
  return includeSuppressed ? cache.orderedWithSuppressed : cache.ordered
}

function currentTagOrderList(): string[] {
  return orderedTagList(false)
}

/** Settings tag list (includes suppressed so Show can be toggled). */
function managedTagsForSettings(): string[] {
  return orderedTagList(true)
}

/** No-op: range-based loading must never rewrite tag prefs from a partial view. */
async function pruneTagSettingsToDiscovered(): Promise<void> {
  return
}

let tagDragFrom: string | null = null

function renderSidebarTags(): void {
  tagList.innerHTML = ''
  const tags = currentTagOrderList()
  if (tags.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'cal-list-empty'
    empty.textContent = 'No tags yet'
    tagList.appendChild(empty)
    return
  }

  const hidden = hiddenTagSet()

  for (const tag of tags) {
    const label = tagDisplayLabel(tag)
    const row = document.createElement('div')
    row.className = 'tag-item'
    row.dataset.tag = tag
    row.title = 'Drag the handle to change priority'
    if (hidden.has(tag)) row.classList.add('dimmed')

    const handle = document.createElement('span')
    handle.className = 'tag-drag-handle'
    handle.draggable = true
    handle.title = 'Drag to change priority'
    handle.setAttribute('aria-hidden', 'true')
    handle.innerHTML = '<i class="fa-solid fa-grip-vertical"></i>'

    const check = document.createElement('input')
    check.type = 'checkbox'
    check.checked = !hidden.has(tag)
    check.title = `Show ${label}`
    check.addEventListener('change', () => {
      void toggleTagVisibility(tag, check.checked)
    })

    const color = document.createElement('button')
    color.type = 'button'
    color.className = 'tag-color-btn'
    color.dataset.tag = tag
    color.style.background = colorForTag(tag)
    color.title = `Color for ${label}`
    color.setAttribute('aria-label', `Color for ${label}`)
    color.addEventListener('click', (e) => {
      e.stopPropagation()
      openTagColorPicker(tag, color)
    })

    const name = document.createElement('span')
    name.className = 'tag-name'
    name.textContent = label

    handle.addEventListener('dragstart', (e) => {
      tagDragFrom = tag
      row.classList.add('dragging')
      e.dataTransfer?.setData('text/plain', tag)
      if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move'
    })
    handle.addEventListener('dragend', () => {
      tagDragFrom = null
      row.classList.remove('dragging')
      for (const el of tagList.querySelectorAll('.tag-item')) el.classList.remove('drag-over')
    })
    row.addEventListener('dragover', (e) => {
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
      row.classList.add('drag-over')
    })
    row.addEventListener('dragleave', () => {
      row.classList.remove('drag-over')
    })
    row.addEventListener('drop', (e) => {
      e.preventDefault()
      row.classList.remove('drag-over')
      const from = tagDragFrom || e.dataTransfer?.getData('text/plain')
      if (!from || from === tag) return
      void reorderTag(from, tag)
    })

    row.append(handle, check, color, name)
    tagList.appendChild(row)
  }
}

async function reorderTag(fromTag: string, toTag: string): Promise<void> {
  const order = currentTagOrderList()
  const fromIdx = order.indexOf(fromTag)
  const toIdx = order.indexOf(toTag)
  if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return
  order.splice(fromIdx, 1)
  order.splice(toIdx, 0, fromTag)
  settings = await api().saveSettings({ tagOrder: order })
  renderSidebarTags()
  renderCalendar()
}

async function toggleTagVisibility(tag: string, visible: boolean): Promise<void> {
  const current = new Set(settings?.hiddenTags || [])
  if (visible) current.delete(tag)
  else current.add(tag)
  settings = await api().saveSettings({ hiddenTags: [...current] })
  renderSidebarTags()
  renderCalendar()
}

function normalizeHexColor(raw: string): string | null {
  const value = raw.trim()
  const short = value.match(/^#([0-9a-fA-F]{3})$/)
  if (short) {
    const [r, g, b] = short[1].split('')
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase()
  }
  const full = value.match(/^#([0-9a-fA-F]{6})$/)
  return full ? `#${full[1].toLowerCase()}` : null
}

function uniqueColorPresets(): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const c of TAG_COLOR_PRESETS) {
    const hex = normalizeHexColor(c)
    if (!hex || seen.has(hex)) continue
    seen.add(hex)
    out.push(hex)
  }
  return out
}

function syncTagColorButtons(tag: string, color: string): void {
  for (const el of document.querySelectorAll<HTMLElement>('.tag-color-btn[data-tag]')) {
    if (el.dataset.tag !== tag) continue
    el.style.background = color
  }
}

/** Live preview while the in-app color picker is open — never rebuild tag rows. */
function previewTagColor(tag: string, color: string): void {
  if (!settings) return
  const hex = normalizeHexColor(color)
  if (!hex) return
  if (tag.startsWith('merge:')) {
    const mergeId = tag.slice('merge:'.length)
    settings = {
      ...settings,
      tagMerges: (settings.tagMerges || []).map((m) =>
        m.id === mergeId ? { ...m, color: hex } : m
      )
    }
  } else {
    settings = {
      ...settings,
      tagColors: { ...(settings.tagColors || {}), [tag]: hex }
    }
  }
  syncTagColorButtons(tag, hex)
  if (colorPickerTag === tag && tagColorHex.value.toLowerCase() !== hex) {
    tagColorHex.value = hex
  }
  for (const btn of tagColorPresets.querySelectorAll<HTMLButtonElement>('.tag-color-swatch')) {
    btn.classList.toggle('active', btn.dataset.color?.toLowerCase() === hex)
  }
  renderCalendarViews()
}

async function commitTagColor(tag: string, color: string): Promise<void> {
  const hex = normalizeHexColor(color)
  if (!hex) return
  previewTagColor(tag, hex)
  if (tag.startsWith('merge:')) {
    const mergeId = tag.slice('merge:'.length)
    settings = await api().saveSettings({
      tagMerges: (settings?.tagMerges || []).map((m) =>
        m.id === mergeId ? { ...m, color: hex } : m
      )
    })
    return
  }
  settings = await api().saveSettings({
    tagColors: { ...(settings?.tagColors || {}), [tag]: hex }
  })
}

function closeTagColorPicker(): void {
  colorPickerTag = null
  colorPickerAnchor = null
  colorPickerMode = 'tag'
  tagColorPicker.classList.add('hidden')
  tagColorPicker.setAttribute('hidden', '')
  tagColorPicker.setAttribute('aria-hidden', 'true')
}

function positionTagColorPicker(anchor: HTMLElement): void {
  const rect = anchor.getBoundingClientRect()
  const pad = 8
  const width = tagColorPicker.offsetWidth || 220
  const height = tagColorPicker.offsetHeight || 160
  let left = rect.left
  let top = rect.bottom + 6
  if (left + width > window.innerWidth - pad) left = window.innerWidth - width - pad
  if (left < pad) left = pad
  if (top + height > window.innerHeight - pad) top = Math.max(pad, rect.top - height - 6)
  tagColorPicker.style.left = `${Math.round(left)}px`
  tagColorPicker.style.top = `${Math.round(top)}px`
}

function applyColorPickerSelection(hex: string): void {
  const color = normalizeHexColor(hex) || hex
  if (colorPickerMode === 'merge') {
    setTagMergeColorDraft(color)
    closeTagColorPicker()
    return
  }
  if (!colorPickerTag) return
  void commitTagColor(colorPickerTag, color).then(() => closeTagColorPicker())
}

function renderTagColorPresets(active: string): void {
  tagColorPresets.innerHTML = ''
  for (const color of uniqueColorPresets()) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'tag-color-swatch'
    btn.dataset.color = color
    btn.style.background = color
    btn.title = color
    btn.setAttribute('aria-label', `Use ${color}`)
    if (color === active) btn.classList.add('active')
    btn.addEventListener('click', () => {
      if (!colorPickerTag && colorPickerMode !== 'merge') return
      applyColorPickerSelection(color)
    })
    tagColorPresets.appendChild(btn)
  }
}

function openTagColorPicker(tag: string, anchor: HTMLElement): void {
  const current = normalizeHexColor(colorForTag(tag)) || CAL_COLORS[0]
  colorPickerMode = 'tag'
  colorPickerTag = tag
  colorPickerAnchor = anchor
  tagColorHex.value = current
  renderTagColorPresets(current)
  tagColorPicker.classList.remove('hidden')
  tagColorPicker.removeAttribute('hidden')
  tagColorPicker.setAttribute('aria-hidden', 'false')
  positionTagColorPicker(anchor)
  tagColorHex.focus()
  tagColorHex.select()
}

function openMergeColorPicker(anchor: HTMLElement): void {
  const hidden = document.getElementById('tag-merge-color') as HTMLInputElement | null
  const current = normalizeHexColor(hidden?.value || '') || CAL_COLORS[0]
  colorPickerMode = 'merge'
  colorPickerTag = '__merge_draft__'
  colorPickerAnchor = anchor
  tagColorHex.value = current
  renderTagColorPresets(current)
  tagColorPicker.classList.remove('hidden')
  tagColorPicker.removeAttribute('hidden')
  tagColorPicker.setAttribute('aria-hidden', 'false')
  positionTagColorPicker(anchor)
  tagColorHex.focus()
  tagColorHex.select()
}

async function toggleTagSuppressed(tag: string, showInUi: boolean): Promise<void> {
  const suppressed = new Set(settings?.suppressedTags || [])
  const hidden = new Set(settings?.hiddenTags || [])
  if (showInUi) {
    suppressed.delete(tag)
  } else {
    suppressed.add(tag)
    hidden.delete(tag)
  }
  settings = await api().saveSettings({
    suppressedTags: [...suppressed],
    hiddenTags: [...hidden]
  })
  renderSidebarTags()
  renderSettingsTags()
  renderCalendar()
}

function renderSettingsTags(): void {
  const host = document.getElementById('settings-tag-list') as HTMLDivElement | null
  if (!host) return
  host.innerHTML = ''
  const tags = managedTagsForSettings()
  if (tags.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'cal-list-empty'
    empty.textContent = 'No tags on loaded events yet'
    host.appendChild(empty)
    return
  }

  const suppressed = suppressedTagSet()

  for (const tag of tags) {
    const label = tagDisplayLabel(tag)
    const row = document.createElement('div')
    row.className = 'settings-tag-item'
    if (suppressed.has(tag)) row.classList.add('is-suppressed')

    const color = document.createElement('button')
    color.type = 'button'
    color.className = 'tag-color-btn'
    color.dataset.tag = tag
    color.style.background = colorForTag(tag)
    color.title = `Color for ${label}`
    color.setAttribute('aria-label', `Color for ${label}`)
    color.addEventListener('click', (e) => {
      e.stopPropagation()
      openTagColorPicker(tag, color)
    })

    const name = document.createElement('span')
    name.className = 'settings-tag-name'
    name.textContent = label

    const show = document.createElement('label')
    show.className = 'settings-tag-show'
    const check = document.createElement('input')
    check.type = 'checkbox'
    check.checked = !suppressed.has(tag)
    check.addEventListener('change', () => {
      void toggleTagSuppressed(tag, check.checked)
    })
    const showLabel = document.createElement('span')
    showLabel.textContent = 'Show'
    show.append(check, showLabel)

    row.append(color, name, show)
    host.appendChild(row)
  }
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function renderWeekdays(): void {
  weekdayRow.innerHTML = ''
  for (const name of weekdayNames('short')) {
    const el = document.createElement('div')
    el.className = 'weekday'
    el.textContent = name
    weekdayRow.appendChild(el)
  }

  miniWeekdays.innerHTML = ''
  for (const name of weekdayNames('narrow')) {
    const el = document.createElement('span')
    el.textContent = name
    miniWeekdays.appendChild(el)
  }
}

function renderMonthLabel(): void {
  miniMonthLabel.textContent = new Intl.DateTimeFormat(undefined, {
    month: 'long',
    year: 'numeric'
  }).format(new Date(viewYear, viewMonth, 1))
}

function buildGridDays(year: number, month: number): Date[] {
  const first = new Date(year, month, 1)
  const startOffset = (first.getDay() - startOfWeekOffset() + 7) % 7
  const gridStart = new Date(year, month, 1 - startOffset)
  return Array.from({ length: 42 }, (_, i) => {
    const d = new Date(gridStart)
    d.setDate(gridStart.getDate() + i)
    return d
  })
}

function renderMiniGrid(): void {
  miniGrid.innerHTML = ''
  const todayKey = dayKey(new Date())
  const selectedKey = dayKey(viewAnchor())
  for (const day of buildGridDays(viewYear, viewMonth)) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'mini-day'
    btn.textContent = String(day.getDate())
    if (day.getMonth() !== viewMonth) btn.classList.add('outside')
    if (dayKey(day) === todayKey) btn.classList.add('today')
    if (dayKey(day) === selectedKey) btn.classList.add('selected')
    if (!isWorkDay(day)) btn.classList.add('off-day')
    btn.addEventListener('click', () => {
      setViewAnchor(day)
      ensureCalendarReady()
    })
    miniGrid.appendChild(btn)
  }
}

let contextMenuEventUid: string | null = null
let contextMenuAnchor = { x: 0, y: 0 }
let ignoreScrollMenuClose = false

function closeEventContextMenu(): void {
  contextMenuEventUid = null
  eventContextMenu.classList.add('hidden')
  eventContextMenu.setAttribute('hidden', '')
  eventContextMenu.setAttribute('aria-hidden', 'true')
}

function positionEventContextMenu(x: number, y: number): void {
  contextMenuAnchor = { x, y }
  eventContextMenu.classList.remove('hidden')
  eventContextMenu.removeAttribute('hidden')
  eventContextMenu.setAttribute('aria-hidden', 'false')
  const pad = 8
  const rect = eventContextMenu.getBoundingClientRect()
  const left = Math.min(Math.max(pad, x), window.innerWidth - rect.width - pad)
  const top = Math.min(Math.max(pad, y), window.innerHeight - rect.height - pad)
  eventContextMenu.style.left = `${left}px`
  eventContextMenu.style.top = `${top}px`
}

function formatEventContextSubtitle(ev: CalendarEvent): string {
  const start = localDateFromIso(ev.start)
  const end = localDateFromIso(ev.end)
  const dateOpts: Intl.DateTimeFormatOptions = { weekday: 'short', month: 'short', day: 'numeric' }
  const timeOpts: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit', hour12: false }
  const datePart = start.toLocaleDateString(undefined, dateOpts)
  if (ev.allDay) return `${datePart} · All day`
  const timePart = `${start.toLocaleTimeString(undefined, timeOpts)} – ${end.toLocaleTimeString(undefined, timeOpts)}`
  const bits = [datePart, timePart]
  if (isRecurrenceInstance(ev.uid) || ev.recurrenceId) {
    bits.push(ev.isException ? 'modified' : 'recurring')
  }
  return bits.join(' · ')
}

function makeContextAction(
  label: string,
  iconClass: string,
  onClick: () => void,
  opts?: { danger?: boolean; disabled?: boolean }
): HTMLButtonElement {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = opts?.danger ? 'ctx-item danger' : 'ctx-item'
  btn.setAttribute('role', 'menuitem')
  if (opts?.disabled) btn.disabled = true

  const icon = document.createElement('i')
  icon.className = `${iconClass} ctx-item-icon`
  icon.setAttribute('aria-hidden', 'true')

  const text = document.createElement('span')
  text.textContent = label

  btn.append(icon, text)
  btn.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    if (btn.disabled) return
    onClick()
  })
  return btn
}

function fillEventContextTags(uid: string, ev: CalendarEvent): void {
  eventContextTags.innerHTML = ''
  const tags = currentTagOrderList()
  if (tags.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'ctx-empty'
    empty.textContent = 'No tags yet'
    eventContextTags.appendChild(empty)
    return
  }

  const activeKeys = new Set(
    settings
      ? (ev.categories || [])
          .map((raw) => raw.trim())
          .filter(Boolean)
          .map((raw) => resolveTagDisplay(raw, ev, settings!).key)
      : ev.categories || []
  )
  for (const tag of tags) {
    const label = tagDisplayLabel(tag)
    const isActive = activeKeys.has(tag)
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'ctx-tag-item'
    btn.setAttribute('role', 'menuitemcheckbox')
    btn.setAttribute('aria-checked', isActive ? 'true' : 'false')
    if (isActive) btn.classList.add('active')

    const check = document.createElement('span')
    check.className = 'ctx-tag-check'
    check.setAttribute('aria-hidden', 'true')

    const swatch = document.createElement('span')
    swatch.className = 'ctx-tag-swatch'
    swatch.style.background = colorForTag(tag)

    const name = document.createElement('span')
    name.textContent = label

    btn.append(check, swatch, name)
    btn.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      toggleEventTag(uid, tag)
    })
    eventContextTags.appendChild(btn)
  }
}

function fillEventContextMenu(uid: string): void {
  const ev = events.find((e) => e.uid === uid)
  if (!ev) {
    closeEventContextMenu()
    return
  }

  ctxEventTitle.textContent = ev.summary || '(No title)'
  ctxEventSubtitle.textContent = formatEventContextSubtitle(ev)

  eventContextActions.innerHTML = ''
  eventContextActions.append(
    makeContextAction('Open', 'fa-solid fa-pen-to-square', () => {
      closeEventContextMenu()
      openEventDetail(uid)
    }),
    makeContextAction('Duplicate', 'fa-solid fa-copy', () => {
      void duplicateEventFromMenu(uid)
    }),
    makeContextAction('Copy details', 'fa-solid fa-clipboard', () => {
      void copyEventDetails(uid)
    }),
    makeContextAction('Export .ics', 'fa-solid fa-file-export', () => {
      exportSingleEventIcs(uid)
    }),
    makeContextAction(
      'Delete',
      'fa-solid fa-trash',
      () => {
        void deleteEventFromMenu(uid)
      },
      { danger: true }
    )
  )

  fillEventContextTags(uid, ev)
}

function openEventContextMenu(uid: string, clientX: number, clientY: number): void {
  if (activeDrag) return
  contextMenuEventUid = uid
  fillEventContextMenu(uid)
  eventContextMenu.style.left = '0px'
  eventContextMenu.style.top = '0px'
  positionEventContextMenu(clientX, clientY)
}

function toggleEventTag(uid: string, uiKey: string): void {
  const idx = events.findIndex((e) => e.uid === uid)
  if (idx < 0) return
  const ev = events[idx]
  const raw = settings ? rawTagForEventToggle(uiKey, ev, settings) : uiKey
  if (!raw) {
    setError('This merge has no matching tag on this event’s account.')
    return
  }
  const current = new Set(ev.categories || [])
  if (current.has(raw)) current.delete(raw)
  else current.add(raw)

  events[idx] = {
    ...ev,
    categories: [...current]
  }
  markDirty(uid)
  const keepOpen = contextMenuEventUid === uid
  const anchor = { ...contextMenuAnchor }
  ignoreScrollMenuClose = true
  if (keepOpen) {
    contextMenuEventUid = uid
    contextMenuAnchor = anchor
    fillEventContextTags(uid, events[idx])
    positionEventContextMenu(anchor.x, anchor.y)
    ignoreScrollMenuClose = false
  } else {
    ignoreScrollMenuClose = false
  }
  if (detailEventUid === uid) {
    fillDetailTagsAndAlarms(events[idx])
  }
  // Defer grid rebuild so the context menu stays responsive.
  scheduleRenderCalendarViews()
  const scope = isRecurrenceInstance(uid) ? 'this' : 'all'
  void persistEvent(events[idx], events[idx].href ? 'update' : 'create', scope)
}

function bindEventContextMenu(el: HTMLElement, uid: string): void {
  el.dataset.uid = uid
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault()
    e.stopPropagation()
    openEventContextMenu(uid, e.clientX, e.clientY)
  })
}

async function copyEventDetails(uid: string): Promise<void> {
  const ev = events.find((e) => e.uid === uid)
  if (!ev) return
  const lines = [ev.summary || '(No title)', formatEventContextSubtitle(ev)]
  if (ev.location) lines.push(ev.location)
  if (ev.description) lines.push('', ev.description)
  try {
    await navigator.clipboard.writeText(lines.join('\n'))
    closeEventContextMenu()
    setStatus('Copied event details')
  } catch {
    setError('Could not copy to clipboard')
  }
}

function exportSingleEventIcs(uid: string): void {
  const ev = events.find((e) => e.uid === uid)
  if (!ev) return
  const ics = eventToIcs(ev)
  const blob = new Blob([ics], { type: 'text/calendar;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  const safeName = (ev.summary || 'event').replace(/[^\w\-]+/g, '_').slice(0, 48)
  a.download = `${safeName}.ics`
  a.click()
  URL.revokeObjectURL(url)
  closeEventContextMenu()
  setStatus('Exported event')
}

async function duplicateEventFromMenu(uid: string): Promise<void> {
  const src = events.find((e) => e.uid === uid)
  if (!src) return
  closeEventContextMenu()
  const newUid = `local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const clone: CalendarEvent = {
    uid: newUid,
    summary: src.summary ? `${src.summary} (copy)` : '(No title)',
    start: src.start,
    end: src.end,
    allDay: src.allDay,
    location: src.location,
    description: src.description,
    categories: [...(src.categories || [])],
    calendarUrl: src.calendarUrl || defaultCalendarUrl() || undefined,
    alarms: src.alarms ? src.alarms.map((a) => ({ ...a })) : undefined
  }
  events.push(clone)
  markDirty(newUid)
  events.sort((a, b) => a.start.localeCompare(b.start))
  persistEvent(clone, 'create', 'all')
  renderCalendar()
  openEventDetail(newUid)
}

async function deleteEventFromMenu(uid: string): Promise<void> {
  closeEventContextMenu()
  const deleted = await deleteEventByUid(uid)
  if (deleted && detailEventUid === uid) closeEventDetail()
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function toDatetimeLocalValue(iso: string): string {
  const d = localDateFromIso(iso)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function toDateValue(iso: string): string {
  const d = localDateFromIso(iso)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

function fromDatetimeLocalValue(value: string): Date {
  const [datePart, timePart = '00:00'] = value.split('T')
  const [y, m, d] = datePart.split('-').map(Number)
  const [hh, mm] = timePart.split(':').map(Number)
  return new Date(y, m - 1, d, hh || 0, mm || 0, 0, 0)
}

function fromDateValue(value: string, endOfDay = false): Date {
  const [y, m, d] = value.split('-').map(Number)
  if (endOfDay) return new Date(y, m - 1, d + 1, 0, 0, 0, 0)
  return new Date(y, m - 1, d, 0, 0, 0, 0)
}

function isLiveCalDav(): boolean {
  if (!window.caldav || !settings) return false
  const accounts = settings.accounts || []
  if (accounts.some((a) => a.serverUrl && a.username && a.password)) return true
  return Boolean(
    settings.serverUrl && settings.username && settings.password && settings.calendarUrl
  )
}

function markDirty(uid: string): void {
  dirtyUids.add(uid)
}

function clearDirty(uid: string): void {
  dirtyUids.delete(uid)
}

function canAutoRefresh(): boolean {
  if (dirtyUids.size > 0 || pendingUids.size > 0 || writeQueue.length > 0 || writePumpRunning) {
    return false
  }
  if (calendarSyncing) return false
  if (appRoot.classList.contains('settings-open')) return false
  if (activeDrag) return false
  if (colorPickerTag) return false
  if (!eventContextMenu.classList.contains('hidden')) return false
  if (!appPrompt.classList.contains('hidden')) return false
  if (!eventDetail.classList.contains('hidden')) return false
  if (!window.caldav || !isLiveCalDav()) return false
  return true
}

function mergeRemoteWithDirty(remote: CalendarEvent[]): CalendarEvent[] {
  const localByUid = new Map(events.map((e) => [e.uid, e]))
  const merged = new Map<string, CalendarEvent>()
  for (const ev of remote) {
    if (dirtyUids.has(ev.uid) || pendingUids.has(ev.uid)) {
      merged.set(ev.uid, localByUid.get(ev.uid) || ev)
    } else {
      merged.set(ev.uid, ev)
    }
  }
  for (const uid of dirtyUids) {
    if (!merged.has(uid)) {
      const local = localByUid.get(uid)
      if (local) merged.set(uid, local)
    }
  }
  return [...merged.values()].sort((a, b) => a.start.localeCompare(b.start))
}

function applyWriteResult(uid: string, result: CaldavWriteResult): void {
  const idx = events.findIndex((e) => e.uid === uid)
  if (idx < 0) return
  events[idx] = {
    ...events[idx],
    href: result.href,
    etag: result.etag
  }
  clearDirty(uid)
}

function closeAppPrompt(result: string | null): void {
  appPrompt.classList.add('hidden')
  appPrompt.setAttribute('hidden', '')
  appPrompt.setAttribute('aria-hidden', 'true')
  appPromptActions.innerHTML = ''
  const resolve = appPromptResolver
  appPromptResolver = null
  resolve?.(result)
}

function showAppPrompt(opts: {
  title: string
  message: string
  actions: AppPromptAction[]
}): Promise<string | null> {
  if (appPromptResolver) closeAppPrompt(null)
  // Popovers sit under prompts in z-index, but can still steal clicks if left open.
  closeTagColorPicker()
  closeEventContextMenu()

  appPromptTitle.textContent = opts.title
  appPromptMsg.textContent = opts.message
  appPromptActions.innerHTML = ''

  for (const action of opts.actions) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.dataset.promptAction = action.id
    if (action.kind === 'danger') btn.className = 'danger-btn'
    else if (action.kind === 'secondary') btn.className = 'text-btn'
    else btn.className = 'primary-btn'

    if (action.icon) {
      const icon = document.createElement('i')
      icon.className = action.icon
      icon.setAttribute('aria-hidden', 'true')
      btn.appendChild(icon)
    }
    const label = document.createElement('span')
    label.textContent = action.label
    btn.appendChild(label)
    btn.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      closeAppPrompt(action.id)
    })
    appPromptActions.appendChild(btn)
  }

  // Keep the prompt as the last overlay child so paint order cannot bury it.
  if (appPrompt.parentElement) appPrompt.parentElement.appendChild(appPrompt)

  appPrompt.classList.remove('hidden')
  appPrompt.removeAttribute('hidden')
  appPrompt.setAttribute('aria-hidden', 'false')

  const focusBtn =
    (appPromptActions.querySelector('.primary-btn, .danger-btn') as HTMLButtonElement | null) ||
    (appPromptActions.querySelector('button') as HTMLButtonElement | null)
  requestAnimationFrame(() => focusBtn?.focus())

  return new Promise((resolve) => {
    appPromptResolver = resolve
  })
}

async function askConfirm(opts: {
  title: string
  message: string
  confirmLabel?: string
  cancelLabel?: string
  danger?: boolean
}): Promise<boolean> {
  const result = await showAppPrompt({
    title: opts.title,
    message: opts.message,
    actions: [
      {
        id: 'confirm',
        label: opts.confirmLabel || 'Confirm',
        kind: opts.danger ? 'danger' : 'primary',
        icon: opts.danger ? 'fa-solid fa-trash' : undefined
      },
      {
        id: 'cancel',
        label: opts.cancelLabel || 'Cancel',
        kind: 'secondary'
      }
    ]
  })
  return result === 'confirm'
}

function askRecurrenceScope(
  action: 'edit' | 'move' | 'delete'
): Promise<RecurrenceEditScope | null> {
  const copy = {
    edit: {
      title: 'Edit recurring event',
      message: 'Save changes for this occurrence only, or for all events in the series?'
    },
    move: {
      title: 'Move recurring event',
      message: 'Move this occurrence only, or all events in the series?'
    },
    delete: {
      title: 'Delete recurring event',
      message: 'Delete this occurrence only, or the entire series?'
    }
  }[action]

  return showAppPrompt({
    title: copy.title,
    message: copy.message,
    actions: [
      {
        id: 'this',
        label: 'This event only',
        kind: action === 'delete' ? 'danger' : 'primary',
        icon: 'fa-solid fa-calendar-day'
      },
      {
        id: 'all',
        label: action === 'delete' ? 'Entire series' : 'All events in series',
        kind: action === 'delete' ? 'danger' : 'secondary',
        icon: 'fa-solid fa-calendar-days'
      },
      {
        id: 'cancel',
        label: 'Cancel',
        kind: 'secondary'
      }
    ]
  }).then((result) => {
    if (result === 'this' || result === 'all') return result
    return null
  })
}

function persistEvent(
  event: CalendarEvent,
  mode: 'create' | 'update',
  scope: RecurrenceEditScope = 'all'
): boolean {
  markDirty(event.uid)
  if (!isLiveCalDav()) {
    clearDirty(event.uid)
    setStatus('Saved locally')
    return true
  }

  // Coalesce earlier unsynced writes for the same event
  for (let i = writeQueue.length - 1; i >= 0; i--) {
    const job = writeQueue[i]
    if (job.uid === event.uid && job.type !== 'delete') writeQueue.splice(i, 1)
  }

  const snapshot = { ...event, categories: [...(event.categories || [])] }
  if (mode === 'create') {
    enqueueWrite({
      type: 'create',
      label: 'Creating event…',
      uid: event.uid,
      event: snapshot
    })
  } else {
    enqueueWrite({
      type: 'update',
      label: 'Saving event…',
      uid: event.uid,
      event: snapshot,
      scope
    })
  }
  return true
}

function syncDetailTimeInputs(allDay: boolean): void {
  const startInput = document.getElementById('detail-start') as HTMLInputElement
  const endInput = document.getElementById('detail-end') as HTMLInputElement
  const startVal = startInput.value
  const endVal = endInput.value
  if (allDay) {
    startInput.type = 'date'
    endInput.type = 'date'
    startInput.value = startVal.includes('T') ? startVal.slice(0, 10) : startVal
    endInput.value = endVal.includes('T') ? endVal.slice(0, 10) : endVal
  } else {
    startInput.type = 'datetime-local'
    endInput.type = 'datetime-local'
    if (!startVal.includes('T')) startInput.value = `${startVal}T09:00`
    if (!endVal.includes('T')) endInput.value = `${endVal}T09:30`
  }
}

function readDetailTimes(allDay: boolean): { start: Date; end: Date } {
  const startVal = (document.getElementById('detail-start') as HTMLInputElement).value
  const endVal = (document.getElementById('detail-end') as HTMLInputElement).value
  if (allDay) {
    const start = fromDateValue(startVal, false)
    let end = fromDateValue(endVal || startVal, true)
    if (end <= start) end = fromDateValue(startVal, true)
    return { start, end }
  }
  const start = fromDatetimeLocalValue(startVal)
  let end = fromDatetimeLocalValue(endVal)
  if (end <= start) end = new Date(start.getTime() + 30 * 60 * 1000)
  return { start, end }
}

function populateDetailCalendarSelect(selectedUrl: string, locked: boolean): void {
  const sel = document.getElementById('detail-calendar-url') as HTMLSelectElement | null
  if (!sel) return
  sel.innerHTML = ''
  sel.disabled = locked

  const nameByUrl = new Map(knownCalendars.map((c) => [c.url, c.displayName]))
  const accountsById = new Map((settings?.accounts || []).map((a) => [a.id, a]))
  const seen = new Set<string>()
  const add = (url: string, label: string) => {
    if (!url || seen.has(url)) return
    seen.add(url)
    const opt = document.createElement('option')
    opt.value = url
    opt.textContent = calendarIsShown(url) ? label : `${label} (hidden)`
    sel.appendChild(opt)
  }

  for (const acc of settings?.accounts || []) {
    const title = accountDisplayTitle(acc)
    for (const url of acc.enabledCalendarUrls) {
      add(
        url,
        calendarOptionLabel(
          title,
          nameByUrl.get(url) ||
            (acc.calendarUrl === url ? acc.calendarDisplayName : '') ||
            'Calendar'
        )
      )
    }
    if (acc.calendarUrl) {
      add(
        acc.calendarUrl,
        calendarOptionLabel(
          title,
          nameByUrl.get(acc.calendarUrl) || acc.calendarDisplayName || 'Calendar'
        )
      )
    }
  }
  for (const cal of knownCalendars) {
    const acc = cal.accountId ? accountsById.get(cal.accountId) : undefined
    const prefix = acc ? accountDisplayTitle(acc) : cal.accountLabel || ''
    add(cal.url, calendarOptionLabel(prefix, cal.displayName))
  }

  const preferred = selectedUrl || writeTargetCalendarUrl()
  if (preferred && !seen.has(preferred)) {
    const acc = accountForUrl(preferred)
    const title = acc ? accountDisplayTitle(acc) : ''
    add(
      preferred,
      calendarOptionLabel(title, nameByUrl.get(preferred) || 'Calendar')
    )
  }

  if (sel.options.length === 0) {
    const opt = document.createElement('option')
    opt.value = ''
    opt.textContent = 'No calendars'
    sel.appendChild(opt)
  }

  sel.value = preferred && [...sel.options].some((o) => o.value === preferred) ? preferred : sel.options[0]?.value || ''
}

function fillDetailTagsAndAlarms(ev: CalendarEvent): void {
  const tagsHost = document.getElementById('detail-tags') as HTMLDivElement
  tagsHost.innerHTML = ''
  const known = currentTagOrderList()
  const activeKeys = new Set(
    settings
      ? (ev.categories || [])
          .map((raw) => raw.trim())
          .filter(Boolean)
          .map((raw) => resolveTagDisplay(raw, ev, settings!).key)
      : (ev.categories || []).map((t) => t.trim()).filter(Boolean)
  )

  if (known.length === 0 && activeKeys.size === 0) {
    const empty = document.createElement('div')
    empty.className = 'event-detail-empty'
    empty.textContent = 'No tags yet — type one below'
    tagsHost.appendChild(empty)
    return
  }

  for (const tag of known) {
    const isActive = activeKeys.has(tag)
    const chip = document.createElement('button')
    chip.type = 'button'
    chip.className = isActive ? 'event-detail-tag active' : 'event-detail-tag'
    chip.setAttribute('aria-pressed', isActive ? 'true' : 'false')
    const swatch = document.createElement('span')
    swatch.className = 'swatch'
    swatch.style.background = colorForTag(tag)
    chip.append(swatch, document.createTextNode(tagDisplayLabel(tag)))
    chip.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      toggleEventTag(ev.uid, tag)
    })
    tagsHost.appendChild(chip)
  }
}

async function addDetailTagFromInput(): Promise<void> {
  if (!detailEventUid) return
  const input = document.getElementById('detail-tag-input') as HTMLInputElement | null
  if (!input) return
  const name = input.value.trim()
  if (!name) return
  input.value = ''

  const idx = events.findIndex((e) => e.uid === detailEventUid)
  if (idx < 0) return
  const ev = events[idx]
  const cats = new Set(ev.categories || [])
  const already = [...cats].some((c) => c.toLowerCase() === name.toLowerCase())
  if (!already) cats.add(name)
  events[idx] = { ...ev, categories: [...cats] }
  markDirty(detailEventUid)

  if (settings) {
    const order = [...(settings.tagOrder || [])]
    if (!order.some((t) => t.toLowerCase() === name.toLowerCase())) {
      order.push(name)
      try {
        settings = await api().saveSettings({ tagOrder: order })
      } catch {
        /* keep local tag on event even if prefs save fails */
      }
    }
  }
  invalidateTagListCache()

  const scope = isRecurrenceInstance(detailEventUid) ? 'this' : 'all'
  void persistEvent(events[idx], events[idx].href ? 'update' : 'create', scope)
  fillDetailTagsAndAlarms(events[idx])
  renderSidebarTags()
  scheduleRenderCalendarViews()
}

function clampDetailSize(w: number, h: number): { w: number; h: number } {
  const maxW = Math.max(DETAIL_MIN_W, window.innerWidth - 32)
  const maxH = Math.max(DETAIL_MIN_H, window.innerHeight - 40)
  return {
    w: Math.min(maxW, Math.max(DETAIL_MIN_W, Math.round(w))),
    h: Math.min(maxH, Math.max(DETAIL_MIN_H, Math.round(h)))
  }
}

function applyEventDetailSize(width?: number, height?: number): void {
  if (!eventDetailCard) return
  let w = width
  let h = height
  if (w == null || h == null) {
    try {
      const raw = localStorage.getItem(DETAIL_SIZE_KEY)
      if (raw) {
        const parsed = JSON.parse(raw) as { w?: number; h?: number }
        if (typeof parsed.w === 'number') w = parsed.w
        if (typeof parsed.h === 'number') h = parsed.h
      }
    } catch {
      /* ignore bad prefs */
    }
  }
  const size = clampDetailSize(w ?? DETAIL_DEFAULT_W, h ?? DETAIL_DEFAULT_H)
  eventDetailCard.style.width = `${size.w}px`
  eventDetailCard.style.height = `${size.h}px`
  eventDetailCard.style.maxWidth = 'none'
  eventDetailCard.style.maxHeight = 'none'
}

function saveEventDetailSize(): void {
  if (!eventDetailCard) return
  const size = clampDetailSize(eventDetailCard.offsetWidth, eventDetailCard.offsetHeight)
  try {
    localStorage.setItem(DETAIL_SIZE_KEY, JSON.stringify(size))
  } catch {
    /* ignore quota */
  }
}

function bindEventDetailResize(): void {
  if (!eventDetailCard || !eventDetailResize) return
  let dragging = false
  let startX = 0
  let startY = 0
  let startW = 0
  let startH = 0

  const onMove = (e: PointerEvent) => {
    if (!dragging) return
    const next = clampDetailSize(startW + (e.clientX - startX), startH + (e.clientY - startY))
    eventDetailCard.style.width = `${next.w}px`
    eventDetailCard.style.height = `${next.h}px`
  }

  const onUp = (e: PointerEvent) => {
    if (!dragging) return
    dragging = false
    eventDetailCard.classList.remove('resizing')
    try {
      eventDetailResize.releasePointerCapture(e.pointerId)
    } catch {
      /* already released */
    }
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
    window.removeEventListener('pointercancel', onUp)
    saveEventDetailSize()
  }

  eventDetailResize.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    dragging = true
    startX = e.clientX
    startY = e.clientY
    startW = eventDetailCard.offsetWidth
    startH = eventDetailCard.offsetHeight
    eventDetailCard.classList.add('resizing')
    eventDetailResize.setPointerCapture(e.pointerId)
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  })

  window.addEventListener('resize', () => {
    if (eventDetail.classList.contains('hidden')) return
    applyEventDetailSize(eventDetailCard.offsetWidth, eventDetailCard.offsetHeight)
  })
}

function closeEventDetail(): void {
  if (detailIsNew && detailEventUid) {
    const idx = events.findIndex((e) => e.uid === detailEventUid)
    if (idx >= 0 && !events[idx].href) {
      clearDirty(detailEventUid)
      events.splice(idx, 1)
      renderCalendar()
    }
  }
  detailEventUid = null
  detailIsNew = false
  eventDetail.classList.add('hidden')
  eventDetail.setAttribute('hidden', '')
  eventDetail.setAttribute('aria-hidden', 'true')
}

function openEventDetail(uid: string): void {
  const ev = events.find((e) => e.uid === uid)
  if (!ev) return
  closeEventContextMenu()
  closeTagColorPicker()
  applyEventDetailSize()
  detailEventUid = uid
  detailIsNew = false

  const title = document.getElementById('event-detail-title') as HTMLElement
  title.textContent = 'Event'
  ;(document.getElementById('detail-summary') as HTMLInputElement).value = ev.summary
  ;(document.getElementById('detail-allday') as HTMLInputElement).checked = ev.allDay
  syncDetailTimeInputs(ev.allDay)
  const startInput = document.getElementById('detail-start') as HTMLInputElement
  const endInput = document.getElementById('detail-end') as HTMLInputElement
  if (ev.allDay) {
    startInput.value = toDateValue(ev.start)
    endInput.value = toDateValue(
      new Date(localDateFromIso(ev.end).getTime() - 24 * 60 * 60 * 1000).toISOString()
    )
  } else {
    startInput.value = toDatetimeLocalValue(ev.start)
    endInput.value = toDatetimeLocalValue(ev.end)
  }
  ;(document.getElementById('detail-location') as HTMLInputElement).value = ev.location || ''
  ;(document.getElementById('detail-description') as HTMLTextAreaElement).value =
    ev.description || ''

  const badge = document.getElementById('detail-recurring-badge') as HTMLElement
  const recurring = isRecurrenceInstance(uid) || Boolean(ev.recurrenceId)
  badge.classList.toggle('hidden', !recurring)
  if (ev.isException) {
    badge.querySelector('span')!.textContent = 'Modified occurrence'
  } else if (recurring) {
    badge.querySelector('span')!.textContent = 'Recurring event'
  }

  btnDeleteDetail.classList.toggle('hidden', detailIsNew)
  populateDetailCalendarSelect(ev.calendarUrl || writeTargetCalendarUrl(), Boolean(ev.href))
  fillDetailTagsAndAlarms(ev)
  const tagInput = document.getElementById('detail-tag-input') as HTMLInputElement | null
  if (tagInput) tagInput.value = ''

  eventDetail.classList.remove('hidden')
  eventDetail.removeAttribute('hidden')
  eventDetail.setAttribute('aria-hidden', 'false')
}

function openCreateEventDetail(start: Date, end: Date): void {
  closeEventContextMenu()
  closeTagColorPicker()
  applyEventDetailSize()
  const uid = `local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const calendarUrl = writeTargetCalendarUrl() || undefined
  const ev: CalendarEvent = {
    uid,
    summary: '',
    start: start.toISOString(),
    end: end.toISOString(),
    allDay: false,
    categories: [],
    calendarUrl
  }
  events.push(ev)
  markDirty(uid)
  detailEventUid = uid
  detailIsNew = true

  const title = document.getElementById('event-detail-title') as HTMLElement
  title.textContent = 'New event'
  ;(document.getElementById('detail-summary') as HTMLInputElement).value = ''
  ;(document.getElementById('detail-allday') as HTMLInputElement).checked = false
  syncDetailTimeInputs(false)
  ;(document.getElementById('detail-start') as HTMLInputElement).value = toDatetimeLocalValue(
    ev.start
  )
  ;(document.getElementById('detail-end') as HTMLInputElement).value = toDatetimeLocalValue(ev.end)
  ;(document.getElementById('detail-location') as HTMLInputElement).value = ''
  ;(document.getElementById('detail-description') as HTMLTextAreaElement).value = ''
  ;(document.getElementById('detail-recurring-badge') as HTMLElement).classList.add('hidden')
  btnDeleteDetail.classList.add('hidden')
  populateDetailCalendarSelect(calendarUrl || '', false)
  fillDetailTagsAndAlarms(ev)
  const tagInput = document.getElementById('detail-tag-input') as HTMLInputElement | null
  if (tagInput) tagInput.value = ''

  eventDetail.classList.remove('hidden')
  eventDetail.removeAttribute('hidden')
  eventDetail.setAttribute('aria-hidden', 'false')
  ;(document.getElementById('detail-summary') as HTMLInputElement).focus()
}

async function applyEventDetail(event: Event): Promise<void> {
  event.preventDefault()
  if (!detailEventUid) return
  const idx = events.findIndex((e) => e.uid === detailEventUid)
  if (idx < 0) return

  const summary = (document.getElementById('detail-summary') as HTMLInputElement).value.trim()
  const allDay = (document.getElementById('detail-allday') as HTMLInputElement).checked
  const location = (document.getElementById('detail-location') as HTMLInputElement).value.trim()
  const description = (
    document.getElementById('detail-description') as HTMLTextAreaElement
  ).value.trim()
  const calendarSel = document.getElementById('detail-calendar-url') as HTMLSelectElement | null
  const calendarUrl = calendarSel && !calendarSel.disabled ? calendarSel.value.trim() : ''
  const { start, end } = readDetailTimes(allDay)

  let scope: RecurrenceEditScope = 'all'
  if (isRecurrenceInstance(detailEventUid) || events[idx].recurrenceId) {
    const choice = await askRecurrenceScope('edit')
    if (!choice) return
    scope = choice
  }

  const next: CalendarEvent = {
    ...events[idx],
    summary: summary || '(No title)',
    start: start.toISOString(),
    end: end.toISOString(),
    allDay,
    location: location || undefined,
    description: description || undefined,
    calendarUrl: calendarUrl || events[idx].calendarUrl
  }
  events[idx] = next
  markDirty(next.uid)

  const mode = detailIsNew || !next.href ? 'create' : 'update'
  persistEvent(next, mode, scope)
  detailIsNew = false
  closeEventDetail()
  renderCalendar()
}

async function deleteEventByUid(uid: string): Promise<boolean> {
  const idx = events.findIndex((e) => e.uid === uid)
  if (idx < 0) return false
  const ev = events[idx]

  let scope: RecurrenceEditScope = 'all'
  if (isRecurrenceInstance(ev.uid) || ev.recurrenceId) {
    const choice = await askRecurrenceScope('delete')
    if (!choice) return false
    scope = choice
  } else {
    const ok = await askConfirm({
      title: 'Delete event',
      message: 'Delete this event? This cannot be undone.',
      confirmLabel: 'Delete',
      danger: true
    })
    if (!ok) return false
  }

  let removed: CalendarEvent[] = []
  if (scope === 'all' && isRecurrenceInstance(ev.uid)) {
    const base = ev.uid.split('#')[0]
    removed = events.filter(
      (e) => e.uid === ev.uid || e.uid.startsWith(`${base}#`) || e.uid === base
    )
    events = events.filter(
      (e) => e.uid !== ev.uid && !e.uid.startsWith(`${base}#`) && e.uid !== base
    )
  } else {
    removed = events.filter((e) => e.uid === uid)
    events = events.filter((e) => e.uid !== uid)
  }
  noteEventsReplaced()

  renderCalendar()

  if (isLiveCalDav() && ev.href) {
    for (const job of writeQueue) {
      if (job.uid === uid || removed.some((r) => r.uid === job.uid)) {
        // leave queued writes; delete should win — drop prior jobs for removed uids
      }
    }
    for (let i = writeQueue.length - 1; i >= 0; i--) {
      if (removed.some((r) => r.uid === writeQueue[i].uid)) writeQueue.splice(i, 1)
    }
    enqueueWrite({
      type: 'delete',
      label: scope === 'all' ? 'Deleting series…' : 'Deleting event…',
      uid: ev.uid,
      event: { ...ev },
      scope,
      restore: removed.map((r) => ({ ...r, categories: [...(r.categories || [])] }))
    })
  } else {
    clearDirty(ev.uid)
    setStatus('Deleted locally')
  }
  return true
}

async function deleteDetailEvent(): Promise<void> {
  if (!detailEventUid || detailIsNew) return
  const uid = detailEventUid
  const ok = await deleteEventByUid(uid)
  if (ok) closeEventDetail()
}

function openSearch(): void {
  searchBox.classList.remove('hidden')
  searchInput.focus()
  searchInput.select()
}

function clearSearch(): void {
  searchQuery = ''
  searchInput.value = ''
  searchBox.classList.add('hidden')
  renderCalendar()
}

function exportVisibleIcs(): void {
  const visible = events.filter((ev) => eventIsVisible(ev))
  if (visible.length === 0) {
    setStatus('No visible events to export')
    return
  }
  const ics = eventsToIcs(visible)
  const blob = new Blob([ics], { type: 'text/calendar;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `calendar-export-${dayKey(viewAnchor())}.ics`
  a.click()
  URL.revokeObjectURL(url)
  setStatus(`Exported ${visible.length} event(s)`)
}

function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el) return false
  const tag = el.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable
}

function setupAutoRefresh(): void {
  if (autoRefreshTimer) clearInterval(autoRefreshTimer)
  autoRefreshTimer = setInterval(() => {
    if (!canAutoRefresh()) return
    void syncInBackground(false)
  }, AUTO_REFRESH_MS)
}

function defaultCreateRange(): { start: Date; end: Date } {
  const now = new Date()
  const day = viewMode === 'day' ? viewAnchor() : now
  const base = new Date(day.getFullYear(), day.getMonth(), day.getDate(), now.getHours(), 0, 0, 0)
  const startMin = snapMinutes(base.getHours() * 60 + base.getMinutes())
  const start = dateAtDayMinutes(day, startMin)
  const end = dateAtDayMinutes(day, startMin + 30)
  return { start, end }
}

function makeEventChip(ev: CalendarEvent): HTMLDivElement {
  const chip = document.createElement('div')
  chip.className = 'event-chip tag-colored'
  chip.style.background = eventTagBackground(ev, 0.28)
  const start = localDateFromIso(ev.start)
  const end = localDateFromIso(ev.end)
  const timeOpts: Intl.DateTimeFormatOptions = {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }
  const timeLabel = ev.allDay
    ? 'All day'
    : `${start.toLocaleTimeString(undefined, timeOpts)} – ${end.toLocaleTimeString(undefined, timeOpts)}`
  const cats = orderedTagsForEvent(ev).join(', ')
  const recurring = isRecurrenceInstance(ev.uid) || Boolean(ev.recurrenceId)
  if (recurring) chip.classList.add('is-recurring')
  if (ev.isException) chip.classList.add('is-exception')
  chip.title = [
    ev.summary,
    timeLabel,
    cats || null,
    recurring ? (ev.isException ? 'modified occurrence' : 'recurring') : null,
    'right-click for options'
  ]
    .filter(Boolean)
    .join(' · ')

  const body = document.createElement('div')
  body.className = 'event-chip-body'
  const titleRow = document.createElement('div')
  titleRow.className = 'event-title-row'
  const title = document.createElement('div')
  title.className = 'title'
  title.textContent = ev.summary
  titleRow.appendChild(title)
  if (recurring) {
    const icon = document.createElement('i')
    icon.className = 'fa-solid fa-repeat event-recur-icon'
    icon.title = ev.isException ? 'Modified occurrence' : 'Recurring'
    icon.setAttribute('aria-hidden', 'true')
    titleRow.appendChild(icon)
  }
  body.appendChild(titleRow)
  if (!ev.allDay) {
    const time = document.createElement('div')
    time.className = 'time'
    time.textContent = timeLabel
    body.appendChild(time)
  }
  chip.appendChild(body)
  applyEventTagAccent(chip, ev)
  bindEventContextMenu(chip, ev.uid)
  chip.addEventListener('click', (e) => {
    e.stopPropagation()
    openEventDetail(ev.uid)
  })
  return chip
}

function syncViewChooser(): void {
  for (const btn of viewChooser.querySelectorAll('button[data-view]')) {
    const mode = btn.getAttribute('data-view') as ViewMode
    const active = mode === viewMode
    btn.classList.toggle('active', active)
    btn.setAttribute('aria-selected', active ? 'true' : 'false')
  }
}

function setViewMode(mode: ViewMode): void {
  const leavingMonth = viewMode === 'month' && mode !== 'month'
  viewMode = mode
  syncViewChooser()
  const isMonth = mode === 'month'
  monthView.classList.toggle('hidden', !isMonth)
  rangeView.classList.toggle('hidden', isMonth)
  if (isMonth) rangeView.setAttribute('hidden', '')
  else rangeView.removeAttribute('hidden')
  try {
    localStorage.setItem(VIEW_KEY, mode)
  } catch {
    // ignore
  }
  // First open of day/week (from month) should land near "now"; later re-renders keep scroll.
  if (leavingMonth) scrollRangeToNow = true
  renderCalendar()
}

function minutesSinceDayStart(date: Date, day: Date): number {
  const start = new Date(day.getFullYear(), day.getMonth(), day.getDate())
  return Math.max(0, Math.min(DAY_MINUTES, (date.getTime() - start.getTime()) / 60000))
}

function eventDayBounds(ev: CalendarEvent, day: Date): { startMin: number; endMin: number } | null {
  const dayStart = new Date(day.getFullYear(), day.getMonth(), day.getDate())
  const dayEnd = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1)
  const start = localDateFromIso(ev.start)
  let end = localDateFromIso(ev.end)
  if (ev.allDay && end.getTime() <= start.getTime()) {
    end = new Date(end.getTime() + 24 * 60 * 60 * 1000)
  }
  if (start >= dayEnd || end <= dayStart) return null
  const clippedStart = start < dayStart ? dayStart : start
  const clippedEnd = end > dayEnd ? dayEnd : end
  const startMin = minutesSinceDayStart(clippedStart, day)
  let endMin = minutesSinceDayStart(clippedEnd, day)
  if (endMin <= startMin) endMin = Math.min(DAY_MINUTES, startMin + 30)
  return { startMin, endMin }
}

type LaidOutEvent = {
  ev: CalendarEvent
  startMin: number
  endMin: number
  col: number
  colCount: number
}

function layoutTimedEvents(day: Date, dayEvents: CalendarEvent[]): LaidOutEvent[] {
  const timed = dayEvents
    .filter((ev) => !ev.allDay)
    .map((ev) => {
      const bounds = eventDayBounds(ev, day)
      return bounds ? { ev, ...bounds } : null
    })
    .filter((x): x is { ev: CalendarEvent; startMin: number; endMin: number } => Boolean(x))
    .sort((a, b) => a.startMin - b.startMin || b.endMin - a.endMin)

  const active: LaidOutEvent[] = []
  const result: LaidOutEvent[] = []

  for (const item of timed) {
    for (let i = active.length - 1; i >= 0; i--) {
      if (active[i].endMin <= item.startMin) active.splice(i, 1)
    }
    const used = new Set(active.map((a) => a.col))
    let col = 0
    while (used.has(col)) col += 1
    const laid: LaidOutEvent = { ...item, col, colCount: 1 }
    active.push(laid)
    result.push(laid)
    const groupCount = Math.max(...active.map((a) => a.col)) + 1
    for (const a of active) a.colCount = Math.max(a.colCount, groupCount)
  }

  // Propagate max colCount within overlapping clusters
  for (let i = 0; i < result.length; i++) {
    let maxCols = result[i].colCount
    for (let j = 0; j < result.length; j++) {
      if (i === j) continue
      const a = result[i]
      const b = result[j]
      if (a.startMin < b.endMin && b.startMin < a.endMin) {
        maxCols = Math.max(maxCols, a.colCount, b.colCount)
      }
    }
    result[i].colCount = maxCols
  }

  return result
}

function formatHourLabel(hour: number): string {
  return `${String(hour).padStart(2, '0')}:00`
}

function formatClock(totalMinutes: number): string {
  const clamped = Math.max(0, Math.min(DAY_MINUTES, Math.round(totalMinutes)))
  const h = Math.floor(clamped / 60) % 24
  const m = clamped % 60
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
}

function snapMinutes(value: number): number {
  return Math.round(value / SNAP_MINUTES) * SNAP_MINUTES
}

function clampMinutes(value: number, min = 0, max = DAY_MINUTES): number {
  return Math.max(min, Math.min(max, value))
}

function minutesToPx(minutes: number, totalHeight: number): number {
  return (minutes / DAY_MINUTES) * totalHeight
}

function pxToMinutes(px: number): number {
  return (px / HOUR_HEIGHT_PX) * 60
}

function dateAtDayMinutes(day: Date, minutes: number): Date {
  const clamped = clampMinutes(minutes)
  const h = Math.floor(clamped / 60)
  const m = clamped % 60
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m, 0, 0)
}

async function updateEventLocalTimes(uid: string, start: Date, end: Date): Promise<void> {
  const idx = events.findIndex((ev) => ev.uid === uid)
  if (idx < 0) return
  const previous = events[idx]
  events[idx] = {
    ...events[idx],
    start: start.toISOString(),
    end: end.toISOString(),
    allDay: false
  }
  markDirty(uid)
  events.sort((a, b) => a.start.localeCompare(b.start))
  renderCalendar()

  let scope: RecurrenceEditScope = 'all'
  if (isRecurrenceInstance(uid) || previous.recurrenceId) {
    const choice = await askRecurrenceScope('move')
    if (!choice) {
      const restoreIdx = events.findIndex((e) => e.uid === uid)
      if (restoreIdx >= 0) events[restoreIdx] = previous
      clearDirty(uid)
      renderCalendar()
      return
    }
    scope = choice
  }

  const current = events.find((e) => e.uid === uid)
  if (!current) return
  void persistEvent(current, current.href ? 'update' : 'create', scope)
}

function applyBlockColumnLayout(
  block: HTMLElement,
  col: number,
  colCount: number
): void {
  const m = EVENT_MARGIN_PX
  const n = Math.max(1, colCount)
  const c = Math.max(0, Math.min(col, n - 1))
  block.style.left = `calc(${m * (c + 1)}px + ${c} * (100% - ${(n + 1) * m}px) / ${n})`
  block.style.width = `calc((100% - ${(n + 1) * m}px) / ${n})`
  block.style.right = 'auto'
}

function applyBlockGeometry(
  block: HTMLElement,
  startMin: number,
  endMin: number,
  totalHeight: number
): void {
  const duration = Math.max(0, endMin - startMin)
  const rawHeight = minutesToPx(duration, totalHeight)
  const height = Math.max(rawHeight - EVENT_MARGIN_PX, Math.min(18, rawHeight))
  block.style.top = `${minutesToPx(startMin, totalHeight)}px`
  block.style.height = `${height}px`
  block.classList.toggle('short', duration <= SNAP_MINUTES)
  block.classList.toggle('compact', duration > SNAP_MINUTES && duration < 60)
  const timeLabel = `${formatClock(startMin)} – ${formatClock(endMin)}`
  const timeEl = block.querySelector('.time')
  if (timeEl) timeEl.textContent = timeLabel
  const titleText = block.querySelector('.title')?.textContent || ''
  if (titleText) {
    block.title = `${titleText} · ${timeLabel} · drag to move · right-click for options`
  }
}

function clearDragGuide(drag: ActiveDrag): void {
  drag.guide?.remove()
  drag.guide = null
}

function placeDragGuide(drag: ActiveDrag, minutes: number): void {
  const totalHeight = HOUR_HEIGHT_PX * 24
  const col =
    drag.columnsEl.querySelector(
      `.time-view-day-col[data-day-index="${drag.previewDayIndex}"]`
    ) || drag.sourceCol
  if (!drag.guide) {
    drag.guide = document.createElement('div')
    drag.guide.className = 'time-view-drag-guide'
  }
  if (drag.guide.parentElement !== col) col.appendChild(drag.guide)
  drag.guide.style.top = `${minutesToPx(minutes, totalHeight)}px`
}

function computeDragPreview(drag: ActiveDrag, clientX: number, clientY: number): void {
  const deltaMin = pxToMinutes(clientY - drag.originClientY)
  let startMin = drag.startMin
  let endMin = drag.endMin
  let dayIndex = drag.dayIndex

  if (drag.mode === 'move') {
    const duration = drag.durationMin
    startMin = snapMinutes(clampMinutes(drag.startMin + deltaMin, 0, DAY_MINUTES - MIN_DURATION_MINUTES))
    endMin = clampMinutes(startMin + duration, startMin + MIN_DURATION_MINUTES, DAY_MINUTES)
    if (endMin - startMin !== duration && startMin + duration <= DAY_MINUTES) {
      endMin = startMin + duration
    }
    const cols = [...drag.columnsEl.querySelectorAll('.time-view-day-col')]
    for (let i = 0; i < cols.length; i++) {
      const rect = cols[i].getBoundingClientRect()
      if (clientX >= rect.left && clientX < rect.right) {
        dayIndex = i
        break
      }
    }
  } else if (drag.mode === 'resize-start') {
    startMin = snapMinutes(
      clampMinutes(drag.startMin + deltaMin, 0, drag.endMin - MIN_DURATION_MINUTES)
    )
    endMin = drag.endMin
  } else {
    startMin = drag.startMin
    endMin = snapMinutes(
      clampMinutes(drag.endMin + deltaMin, drag.startMin + MIN_DURATION_MINUTES, DAY_MINUTES)
    )
  }

  drag.previewStartMin = startMin
  drag.previewEndMin = endMin
  drag.previewDayIndex = dayIndex
}

function paintDragPreview(drag: ActiveDrag): void {
  const totalHeight = HOUR_HEIGHT_PX * 24
  const targetCol =
    (drag.columnsEl.querySelector(
      `.time-view-day-col[data-day-index="${drag.previewDayIndex}"]`
    ) as HTMLElement | null) || drag.sourceCol

  if (drag.block.parentElement !== targetCol) {
    targetCol.appendChild(drag.block)
    applyBlockColumnLayout(drag.block, 0, 1)
  }

  applyBlockGeometry(drag.block, drag.previewStartMin, drag.previewEndMin, totalHeight)
  placeDragGuide(
    drag,
    drag.mode === 'resize-end' ? drag.previewEndMin : drag.previewStartMin
  )
}

function endActiveDrag(commit: boolean): void {
  const drag = activeDrag
  if (!drag) return
  activeDrag = null

  document.body.classList.remove('is-event-dragging', 'is-event-resizing')
  drag.block.classList.remove('dragging', 'resizing')
  clearDragGuide(drag)

  try {
    drag.block.releasePointerCapture(drag.pointerId)
  } catch {
    // ignore
  }

  if (!commit) {
    renderCalendar()
    return
  }

  const day = drag.days[drag.previewDayIndex] || drag.days[drag.dayIndex]
  const start = dateAtDayMinutes(day, drag.previewStartMin)
  const end = dateAtDayMinutes(day, drag.previewEndMin)
  if (end <= start) {
    renderCalendar()
    return
  }
  void updateEventLocalTimes(drag.uid, start, end)
}

function onDragPointerMove(event: PointerEvent): void {
  const drag = activeDrag
  if (!drag || event.pointerId !== drag.pointerId) return
  event.preventDefault()
  const moved =
    Math.abs(event.clientX - drag.originClientX) > 3 ||
    Math.abs(event.clientY - drag.originClientY) > 3
  if (moved) dragMoved = true
  computeDragPreview(drag, event.clientX, event.clientY)
  paintDragPreview(drag)
}

function onDragPointerUp(event: PointerEvent): void {
  const drag = activeDrag
  if (!drag || event.pointerId !== drag.pointerId) return
  event.preventDefault()
  const uid = drag.uid
  const wasClick = !dragMoved && drag.mode === 'move'
  window.removeEventListener('pointermove', onDragPointerMove)
  window.removeEventListener('pointerup', onDragPointerUp)
  window.removeEventListener('pointercancel', onDragPointerCancel)
  endActiveDrag(!wasClick)
  if (wasClick) openEventDetail(uid)
}

function onDragPointerCancel(event: PointerEvent): void {
  const drag = activeDrag
  if (!drag || event.pointerId !== drag.pointerId) return
  window.removeEventListener('pointermove', onDragPointerMove)
  window.removeEventListener('pointerup', onDragPointerUp)
  window.removeEventListener('pointercancel', onDragPointerCancel)
  endActiveDrag(false)
}

function beginEventDrag(
  event: PointerEvent,
  mode: DragMode,
  item: LaidOutEvent,
  dayIndex: number,
  days: Date[],
  block: HTMLDivElement,
  sourceCol: HTMLElement,
  columnsEl: HTMLElement
): void {
  if (event.button !== 0 || activeDrag) return
  event.preventDefault()
  event.stopPropagation()

  dragMoved = false
  activeDrag = {
    mode,
    pointerId: event.pointerId,
    uid: item.ev.uid,
    dayIndex,
    days,
    startMin: item.startMin,
    endMin: item.endMin,
    durationMin: Math.max(MIN_DURATION_MINUTES, item.endMin - item.startMin),
    originClientY: event.clientY,
    originClientX: event.clientX,
    block,
    sourceCol,
    columnsEl,
    guide: null,
    previewStartMin: item.startMin,
    previewEndMin: item.endMin,
    previewDayIndex: dayIndex
  }

  block.classList.add(mode === 'move' ? 'dragging' : 'resizing')
  document.body.classList.add('is-event-dragging')
  document.body.classList.toggle('is-event-resizing', mode !== 'move')
  try {
    block.setPointerCapture(event.pointerId)
  } catch {
    // ignore
  }

  window.addEventListener('pointermove', onDragPointerMove, { passive: false })
  window.addEventListener('pointerup', onDragPointerUp)
  window.addEventListener('pointercancel', onDragPointerCancel)
}

function syncTimeViewScrollbarGutter(): void {
  const gutter = Math.max(0, rangeScroll.offsetWidth - rangeScroll.clientWidth)
  rangeHeader.style.paddingRight = `${gutter}px`
  rangeAllDay.style.paddingRight = `${gutter}px`
}

function renderRangeView(): void {
  const days = daysForCurrentView()
  const byDay = buildDayEventIndex(days)
  const todayKey = dayKey(new Date())
  const cols = days.length
  const dayNameFmt = new Intl.DateTimeFormat(undefined, { weekday: 'short' })
  const dayDateFmt = new Intl.DateTimeFormat(undefined, {
    day: 'numeric',
    month: 'short',
    year: viewMode === 'day' ? 'numeric' : undefined
  })
  const totalHeight = HOUR_HEIGHT_PX * 24
  // Capture before wiping the grid — clearing children collapses scrollTop to 0.
  if (rangeScroll.scrollTop > 0) rangeScrollTop = rangeScroll.scrollTop
  const savedScroll = rangeScrollTop
  const jumpToNow = scrollRangeToNow
  scrollRangeToNow = false

  rangeHeader.innerHTML = ''
  rangeAllDay.innerHTML = ''
  rangeGrid.innerHTML = ''

  const headerGutter = document.createElement('div')
  headerGutter.className = 'time-view-header-gutter'
  const headerDays = document.createElement('div')
  headerDays.className = 'time-view-days'
  headerDays.style.gridTemplateColumns = `repeat(${cols}, 1fr)`

  const allDayLabel = document.createElement('div')
  allDayLabel.className = 'time-view-allday-label'
  allDayLabel.textContent = 'All day'
  const allDayCols = document.createElement('div')
  allDayCols.className = 'time-view-allday-cols'
  allDayCols.style.gridTemplateColumns = `repeat(${cols}, 1fr)`

  for (const day of days) {
    const head = document.createElement('div')
    head.className = 'time-view-day-head'
    if (dayKey(day) === todayKey) head.classList.add('today')
    const name = document.createElement('div')
    name.className = 'time-view-day-name'
    name.textContent = dayNameFmt.format(day)
    const num = document.createElement('div')
    num.className = 'time-view-day-num'
    num.textContent = dayDateFmt.format(day)
    head.append(name, num)
    headerDays.appendChild(head)

    const allDayCol = document.createElement('div')
    allDayCol.className = 'time-view-allday-col'
    for (const ev of eventsForDay(day, byDay).filter((e) => e.allDay)) {
      allDayCol.appendChild(makeEventChip(ev))
    }
    allDayCols.appendChild(allDayCol)
  }

  rangeHeader.append(headerGutter, headerDays)
  rangeAllDay.append(allDayLabel, allDayCols)

  const gutter = document.createElement('div')
  gutter.className = 'time-view-gutter'
  gutter.style.height = `${totalHeight}px`
  for (let hour = 0; hour < 24; hour++) {
    const label = document.createElement('div')
    label.className = 'time-view-hour-label'
    label.style.top = `${hour * HOUR_HEIGHT_PX}px`
    label.textContent = hour === 0 ? '' : formatHourLabel(hour)
    gutter.appendChild(label)
  }

  const columns = document.createElement('div')
  columns.className = 'time-view-columns'
  columns.style.gridTemplateColumns = `repeat(${cols}, 1fr)`
  columns.style.height = `${totalHeight}px`

  days.forEach((day, dayIndex) => {
    const col = document.createElement('div')
    col.className = 'time-view-day-col'
    col.dataset.dayIndex = String(dayIndex)
    col.dataset.dayKey = dayKey(day)
    col.style.height = `${totalHeight}px`
    if (dayKey(day) === todayKey) col.classList.add('today')
    const workingDay = isWorkDay(day)
    appendOffHoursBands(col, totalHeight, workingDay)

    for (let hour = 0; hour < 24; hour++) {
      const line = document.createElement('div')
      line.className = 'time-view-hour-line'
      line.style.top = `${hour * HOUR_HEIGHT_PX}px`
      col.appendChild(line)
      const half = document.createElement('div')
      half.className = 'time-view-hour-line half'
      half.style.top = `${hour * HOUR_HEIGHT_PX + HOUR_HEIGHT_PX / 2}px`
      col.appendChild(half)
    }

    col.addEventListener('dblclick', (e) => {
      if ((e.target as HTMLElement).closest('.time-view-event')) return
      const rect = col.getBoundingClientRect()
      const localY = e.clientY - rect.top
      const minutes = snapMinutes(clampMinutes(pxToMinutes(localY)))
      const start = dateAtDayMinutes(day, minutes)
      const end = dateAtDayMinutes(day, minutes + 30)
      openCreateEventDetail(start, end)
    })

    // Empty-slot drag to create
    let slotDrag: { pointerId: number; startMin: number } | null = null
    col.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || activeDrag) return
      if ((e.target as HTMLElement).closest('.time-view-event')) return
      const rect = col.getBoundingClientRect()
      const localY = e.clientY - rect.top
      const startMin = snapMinutes(clampMinutes(pxToMinutes(localY)))
      slotDrag = { pointerId: e.pointerId, startMin }
      try {
        col.setPointerCapture(e.pointerId)
      } catch {
        // ignore
      }
    })
    col.addEventListener('pointerup', (e) => {
      if (!slotDrag || slotDrag.pointerId !== e.pointerId) return
      const rect = col.getBoundingClientRect()
      const localY = e.clientY - rect.top
      let endMin = snapMinutes(clampMinutes(pxToMinutes(localY)))
      let startMin = slotDrag.startMin
      slotDrag = null
      if (Math.abs(endMin - startMin) < MIN_DURATION_MINUTES) return
      if (endMin < startMin) [startMin, endMin] = [endMin, startMin]
      if (endMin - startMin < MIN_DURATION_MINUTES) endMin = startMin + MIN_DURATION_MINUTES
      openCreateEventDetail(dateAtDayMinutes(day, startMin), dateAtDayMinutes(day, endMin))
    })

    const laidOut = layoutTimedEvents(day, eventsForDay(day, byDay))
    for (const item of laidOut) {
      const block = document.createElement('div')
      block.className = 'time-view-event tag-colored'
      block.style.background = eventTagBackground(item.ev, 0.88)
      applyBlockColumnLayout(block, item.col, item.colCount)
      const resizeTop = document.createElement('div')
      resizeTop.className = 'time-view-event-resize top'
      resizeTop.title = 'Resize start'
      const resizeBottom = document.createElement('div')
      resizeBottom.className = 'time-view-event-resize bottom'
      resizeBottom.title = 'Resize end'

      const recurring =
        isRecurrenceInstance(item.ev.uid) || Boolean(item.ev.recurrenceId)
      if (recurring) block.classList.add('is-recurring')
      if (item.ev.isException) block.classList.add('is-exception')

      const body = document.createElement('div')
      body.className = 'time-view-event-body'
      const titleRow = document.createElement('div')
      titleRow.className = 'event-title-row'
      const title = document.createElement('div')
      title.className = 'title'
      title.textContent = item.ev.summary
      titleRow.appendChild(title)
      if (recurring) {
        const icon = document.createElement('i')
        icon.className = 'fa-solid fa-repeat event-recur-icon'
        icon.title = item.ev.isException ? 'Modified occurrence' : 'Recurring'
        icon.setAttribute('aria-hidden', 'true')
        titleRow.appendChild(icon)
      }
      const time = document.createElement('div')
      time.className = 'time'
      time.textContent = `${formatClock(item.startMin)} – ${formatClock(item.endMin)}`
      body.append(titleRow, time)

      block.append(resizeTop, body)
      applyEventTagAccent(block, item.ev)
      block.append(resizeBottom)
      applyBlockGeometry(block, item.startMin, item.endMin, totalHeight)
      bindEventContextMenu(block, item.ev.uid)
      const baseTitle = block.title || item.ev.summary
      block.title = recurring
        ? `${baseTitle} · ${item.ev.isException ? 'modified occurrence' : 'recurring'}`
        : baseTitle

      resizeTop.addEventListener('pointerdown', (e) => {
        beginEventDrag(e, 'resize-start', item, dayIndex, days, block, col, columns)
      })
      resizeBottom.addEventListener('pointerdown', (e) => {
        beginEventDrag(e, 'resize-end', item, dayIndex, days, block, col, columns)
      })
      block.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return
        if ((e.target as HTMLElement).closest('.time-view-event-resize')) return
        closeEventContextMenu()
        beginEventDrag(e, 'move', item, dayIndex, days, block, col, columns)
      })
      col.appendChild(block)
    }

    if (dayKey(day) === todayKey) {
      const now = new Date()
      const mins = now.getHours() * 60 + now.getMinutes()
      const nowLine = document.createElement('div')
      nowLine.className = 'time-view-now'
      nowLine.style.top = `${(mins / DAY_MINUTES) * totalHeight}px`
      col.appendChild(nowLine)
    }

    columns.appendChild(col)
  })

  rangeGrid.append(gutter, columns)

  requestAnimationFrame(() => {
    if (jumpToNow) {
      const anchorHour = new Date().getHours()
      rangeScroll.scrollTop = Math.max(0, (anchorHour - 1) * HOUR_HEIGHT_PX)
    } else {
      rangeScroll.scrollTop = savedScroll
    }
    rangeScrollTop = rangeScroll.scrollTop
    syncTimeViewScrollbarGutter()
  })
}

function renderMonthGrid(): void {
  monthGrid.innerHTML = ''
  const todayKey = dayKey(new Date())
  const gridDays = buildGridDays(viewYear, viewMonth)
  const byDay = buildDayEventIndex(gridDays)

  for (const day of gridDays) {
    const cell = document.createElement('div')
    cell.className = 'day-cell'
    if (day.getMonth() !== viewMonth) cell.classList.add('outside')
    if (dayKey(day) === todayKey) cell.classList.add('today')
    if (!isWorkDay(day)) cell.classList.add('off-day')

    const number = document.createElement('div')
    number.className = 'day-number'
    number.textContent = String(day.getDate())
    cell.appendChild(number)

    const list = document.createElement('div')
    list.className = 'event-list'
    const dayEvents = eventsForDay(day, byDay)
    const visible = dayEvents.slice(0, MAX_VISIBLE_EVENTS)
    for (const ev of visible) list.appendChild(makeEventChip(ev))
    if (dayEvents.length > MAX_VISIBLE_EVENTS) {
      const more = document.createElement('button')
      more.type = 'button'
      more.className = 'event-more'
      more.textContent = `+${dayEvents.length - MAX_VISIBLE_EVENTS} more`
      more.addEventListener('click', (e) => {
        e.stopPropagation()
        setViewAnchor(day)
        setViewMode('day')
        ensureCalendarReady()
      })
      list.appendChild(more)
    }
    cell.appendChild(list)
    monthGrid.appendChild(cell)
  }
}

function renderCalendarViews(): void {
  renderMonthLabel()
  renderMiniGrid()
  if (viewMode === 'month') renderMonthGrid()
  else renderRangeView()
}

function renderCalendar(): void {
  renderSidebarTags()
  if (appRoot.classList.contains('settings-open')) renderSettingsTags()
  renderCalendarViews()
}

/** Week/day/month navigation — skip rebuilding tag sidebars (was a big cost every flip). */
function renderCalendarNavigation(): void {
  renderCalendarViews()
}

let renderViewsRaf = 0

/** Coalesce bursty view rebuilds onto the next frame. */
function scheduleRenderCalendarViews(): void {
  if (renderViewsRaf) return
  renderViewsRaf = requestAnimationFrame(() => {
    renderViewsRaf = 0
    renderCalendarViews()
  })
}

function visibleQueryRange(): { start: Date; end: Date } {
  const days = daysForCurrentView()
  if (days.length === 0) {
    const a = viewAnchor()
    return {
      start: new Date(a.getFullYear(), a.getMonth(), a.getDate()),
      end: new Date(a.getFullYear(), a.getMonth(), a.getDate() + 1)
    }
  }
  const first = days[0]
  const last = days[days.length - 1]
  // Small buffer so week edges / all-day spanning stay covered.
  return {
    start: new Date(first.getFullYear(), first.getMonth(), first.getDate() - 1),
    end: new Date(last.getFullYear(), last.getMonth(), last.getDate() + 2)
  }
}

/** How far beyond the visible range we keep expanded in memory for instant week flips. */
const HYDRATE_PAD_DAYS = 56

/** Inclusive ms range currently loaded into `events` from the object store. */
let hydratedRangeMs: { start: number; end: number } | null = null

function paddedQueryRange(): { start: Date; end: Date } {
  const { start, end } = visibleQueryRange()
  return {
    start: new Date(start.getFullYear(), start.getMonth(), start.getDate() - HYDRATE_PAD_DAYS),
    end: new Date(end.getFullYear(), end.getMonth(), end.getDate() + HYDRATE_PAD_DAYS)
  }
}

function visibleCoveredByHydrated(): boolean {
  if (!hydratedRangeMs) return false
  const { start, end } = visibleQueryRange()
  return start.getTime() >= hydratedRangeMs.start && end.getTime() <= hydratedRangeMs.end
}

function invalidateHydratedRange(): void {
  hydratedRangeMs = null
}

async function hydrateEventsFromStore(opts: { pruneTags?: boolean } = {}): Promise<void> {
  const { start, end } = paddedQueryRange()
  const result = await api().getCalendarEvents(start.toISOString(), end.toISOString())
  events = mergeRemoteWithDirty(result.events)
  noteEventsReplaced()
  hydratedRangeMs = { start: start.getTime(), end: end.getTime() }
  calendarLoaded = true
  if (result.lastSyncAt && result.lastSyncAt > 0) lastSyncedAt = result.lastSyncAt
  if (opts.pruneTags !== false) await pruneTagSettingsToDiscovered()
  renderCalendar()
}

async function syncInBackground(forceRefresh = false): Promise<void> {
  if (syncInFlight) {
    await syncInFlight
    if (!forceRefresh) return
  }

  // Already fresh in this session — skip the spinner entirely.
  if (
    !forceRefresh &&
    calendarLoaded &&
    lastSyncedAt > 0 &&
    Date.now() - lastSyncedAt < AUTO_REFRESH_MS
  ) {
    return
  }

  const { start, end } = visibleQueryRange()
  // Quiet routine syncs: spinner made week nav / edits feel stuck whenever a
  // large mailbox was refreshing in the background.
  const showSpinner = forceRefresh || !calendarLoaded
  if (showSpinner) {
    calendarSyncing = true
    updateSyncIndicator()
  }
  setError(null)

  syncInFlight = (async () => {
    try {
      const result = await api().syncCalendarEvents(
        forceRefresh,
        start.toISOString(),
        end.toISOString()
      )
      lastSyncedAt = Date.now()
      // Only re-expand when the object store actually changed — noop syncs were
      // freezing the UI by re-parsing hundreds of ICS objects every few minutes.
      if (result.updated || !calendarLoaded || forceRefresh) {
        invalidateHydratedRange()
        await hydrateEventsFromStore()
      }
      if (result.updated) setStatus('Calendar updated')
    } catch (err) {
      if (!calendarLoaded && dirtyUids.size === 0) {
        events = []
        noteEventsReplaced()
        invalidateHydratedRange()
        renderCalendar()
      }
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (showSpinner) calendarSyncing = false
      syncInFlight = null
      updateSyncIndicator()
    }
  })()

  // Don't await here — callers use void syncInBackground(); awaiting blocked the
  // renderer whenever something did wait on sync (focus / refresh / loadEvents).
  if (forceRefresh) await syncInFlight
}

async function loadEvents(forceRefresh = false): Promise<void> {
  // Always paint from local store first (instant when present).
  try {
    await hydrateEventsFromStore()
  } catch {
    // ignore — sync below may still populate
  }

  if (
    calendarLoaded &&
    !forceRefresh &&
    Date.now() - lastSyncedAt < AUTO_REFRESH_MS &&
    lastSyncedAt > 0
  ) {
    return
  }

  await syncInBackground(forceRefresh)
}

/**
 * Navigation: paint immediately from in-memory events. Only re-expand from the
 * object store when the visible range falls outside the padded cache.
 */
function ensureCalendarReady(): void {
  renderCalendarNavigation()
  if (visibleCoveredByHydrated()) return

  const seq = ++navHydrateSeq
  if (navHydrateTimer) clearTimeout(navHydrateTimer)
  navHydrateTimer = setTimeout(() => {
    navHydrateTimer = null
    void (async () => {
      if (seq !== navHydrateSeq) return
      try {
        await hydrateEventsFromStore({ pruneTags: false })
      } catch {
        // Keep the instant paint
      }
      if (seq !== navHydrateSeq) return
      // Only pull from the network if we have never synced this session.
      if (!calendarLoaded || lastSyncedAt <= 0) {
        void syncInBackground(false)
      }
    })()
  }, 16)
}

async function onTestConnection(): Promise<void> {
  const serverUrl = (document.getElementById('serverUrl') as HTMLInputElement).value.trim()
  const username = (document.getElementById('username') as HTMLInputElement).value.trim()
  const password = (document.getElementById('password') as HTMLInputElement).value
  const accountId = (document.getElementById('account-edit-id') as HTMLInputElement).value.trim()

  const hasCreds = Boolean(serverUrl && username && password)
  if (!hasCreds && !accountId) {
    setError('Fill in server URL, username, and password first.')
    return
  }

  btnTest.disabled = true
  setError(null)
  setStatus('Connecting…')
  try {
    const target: string | CaldavAccountCredentials = hasCreds
      ? { serverUrl, username, password }
      : accountId
    const result = await api().testConnection(target)
    if (draftEnabledCalendarUrls.length === 0) {
      draftEnabledCalendarUrls = result.calendars.map((c) => c.url)
    }
    renderAccountCalendarList(result.calendars)
    const selected =
      calendarSelect.value ||
      (result.calendars.length === 1 ? result.calendars[0].url : '') ||
      ''
    populateCalendarSelect(result.calendars, selected)
    setStatus(`Connected. Found ${result.calendars.length} calendar(s).`)
  } catch (err) {
    setStatus(null)
    setError(err instanceof Error ? err.message : String(err))
  } finally {
    btnTest.disabled = false
  }
}

async function onSaveSettings(event: Event): Promise<void> {
  event.preventDefault()
  const theme = selectedTheme()
  const work = readWorkSettingsFromForm()
  const defaultUrl =
    (document.getElementById('default-calendar-url') as HTMLSelectElement | null)?.value || ''

  applyTheme(theme)

  try {
    settings = await api().saveSettings({
      theme,
      defaultCalendarUrl: defaultUrl,
      ...work
    })
    populateDefaultCalendarSelect()
    renderSidebarCalendars()
    setError(null)
    setStatus('Settings saved')
    calendarLoaded = false
    lastSyncedAt = 0
    await loadEvents(true)
  } catch (err) {
    setError(err instanceof Error ? err.message : String(err))
  }
}

async function persistWorkSettingsLive(): Promise<void> {
  const work = readWorkSettingsFromForm()
  settings = await api().saveSettings(work)
  populateWorkHourSelects(settings)
  renderCalendar()
}

function shiftView(delta: number): void {
  const anchor = viewAnchor()
  if (viewMode === 'day') {
    anchor.setDate(anchor.getDate() + delta)
  } else if (viewMode === 'week' || viewMode === 'workweek') {
    anchor.setDate(anchor.getDate() + delta * 7)
  } else {
    anchor.setMonth(anchor.getMonth() + delta, 1)
  }
  setViewAnchor(anchor)
  ensureCalendarReady()
}

function shiftMonthOnly(delta: number): void {
  const d = new Date(viewYear, viewMonth + delta, Math.min(viewDay, 28))
  setViewAnchor(d)
  ensureCalendarReady()
}

function setSidebarCollapsed(collapsed: boolean): void {
  appRoot.classList.toggle('sidebar-collapsed', collapsed)
  btnMenu.setAttribute('aria-expanded', collapsed ? 'false' : 'true')
  btnMenu.title = collapsed ? 'Show sidebar' : 'Hide sidebar'
  try {
    localStorage.setItem(SIDEBAR_KEY, collapsed ? '1' : '0')
  } catch {
    // ignore
  }
}

function toggleSidebar(): void {
  setSidebarCollapsed(!appRoot.classList.contains('sidebar-collapsed'))
}

function bindUi(): void {
  btnMenu.addEventListener('click', () => toggleSidebar())
  btnPrev.addEventListener('click', () => shiftView(-1))
  btnNext.addEventListener('click', () => shiftView(1))
  btnMiniPrev.addEventListener('click', () => shiftMonthOnly(-1))
  btnMiniNext.addEventListener('click', () => shiftMonthOnly(1))
  btnToday.addEventListener('click', () => {
    if (viewMode !== 'month') scrollRangeToNow = true
    setViewAnchor(new Date())
    ensureCalendarReady()
  })
  btnRefresh.addEventListener('click', () => void loadEvents(true))
  btnSearch.addEventListener('click', () => openSearch())
  btnSearchClear.addEventListener('click', () => clearSearch())
  btnExport.addEventListener('click', () => exportVisibleIcs())
  btnAdd.disabled = false
  btnAdd.title = 'Add event'
  btnAdd.removeAttribute('disabled')
  btnAdd.addEventListener('click', () => {
    const { start, end } = defaultCreateRange()
    openCreateEventDetail(start, end)
  })
  btnDeleteDetail.addEventListener('click', () => void deleteDetailEvent())
  btnCloseDetail.addEventListener('click', () => closeEventDetail())
  bindEventDetailResize()
  // Only dismiss when the gesture started on the backdrop — selecting text and
  // releasing outside the card used to fire click on the overlay and close it.
  let eventDetailBackdropPointer = false
  eventDetail.addEventListener('pointerdown', (e) => {
    eventDetailBackdropPointer = e.target === eventDetail
  })
  eventDetail.addEventListener('click', (e) => {
    if (e.target === eventDetail && eventDetailBackdropPointer) closeEventDetail()
    eventDetailBackdropPointer = false
  })
  eventDetailForm.addEventListener('submit', (e) => void applyEventDetail(e))
  document.getElementById('detail-allday')?.addEventListener('change', (e) => {
    syncDetailTimeInputs((e.target as HTMLInputElement).checked)
  })
  document.getElementById('detail-calendar-url')?.addEventListener('change', (e) => {
    if (!detailEventUid) return
    const idx = events.findIndex((ev) => ev.uid === detailEventUid)
    if (idx < 0) return
    const url = (e.target as HTMLSelectElement).value.trim()
    events[idx] = { ...events[idx], calendarUrl: url || undefined }
  })
  document.getElementById('btn-detail-add-tag')?.addEventListener('click', () => {
    void addDetailTagFromInput()
  })
  document.getElementById('detail-tag-input')?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return
    e.preventDefault()
    void addDetailTagFromInput()
  })
  btnAppPromptClose.addEventListener('click', () => closeAppPrompt(null))
  let appPromptBackdropPointer = false
  appPrompt.addEventListener('pointerdown', (e) => {
    appPromptBackdropPointer = e.target === appPrompt
  })
  appPrompt.addEventListener('click', (e) => {
    if (e.target === appPrompt && appPromptBackdropPointer) closeAppPrompt(null)
    appPromptBackdropPointer = false
  })
  searchInput.addEventListener('input', () => {
    searchQuery = searchInput.value
    if (searchQuery.trim() && searchBox.classList.contains('hidden')) {
      searchBox.classList.remove('hidden')
    }
    renderCalendar()
  })
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation()
      clearSearch()
    }
  })
  btnSettings.addEventListener('click', () => openSettings())
  btnCloseSettings.addEventListener('click', () => closeSettings())
  settingsNav.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest(
      'button[data-settings-section]'
    ) as HTMLButtonElement | null
    if (!btn) return
    const sectionId = btn.getAttribute('data-settings-section')
    if (sectionId) scrollToSettingsSection(sectionId)
  })
  viewChooser.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest('button[data-view]') as HTMLButtonElement | null
    if (!btn) return
    setViewMode(btn.getAttribute('data-view') as ViewMode)
  })
  btnTest.addEventListener('click', () => void onTestConnection())
  settingsForm.addEventListener('submit', (e) => void onSaveSettings(e))
  document.getElementById('btn-add-account')?.addEventListener('click', () => {
    openAccountEditor(null)
  })
  document.getElementById('btn-save-account')?.addEventListener('click', () => {
    void onSaveAccount()
  })
  document.getElementById('btn-cancel-account')?.addEventListener('click', () => {
    closeAccountEditor()
  })
  document.getElementById('default-calendar-url')?.addEventListener('change', (e) => {
    const value = (e.target as HTMLSelectElement).value
    void (async () => {
      settings = await api().saveSettings({ defaultCalendarUrl: value })
      populateDefaultCalendarSelect()
      renderSidebarCalendars()
    })()
  })
  document.getElementById('btn-add-merge-member')?.addEventListener('click', () => {
    appendTagMergeMemberRow()
  })
  document.getElementById('btn-save-tag-merge')?.addEventListener('click', () => {
    void onSaveTagMerge()
  })
  bindSettingsScrollSpy()

  document.getElementById('btn-check-updates')?.addEventListener('click', () => {
    void runUpdateCheck({ manual: true })
  })
  document.getElementById('autoCheckUpdates')?.addEventListener('change', (e) => {
    void persistUpdateSetting({
      autoCheckUpdates: (e.target as HTMLInputElement).checked
    })
  })
  document.getElementById('autoDownloadUpdates')?.addEventListener('change', (e) => {
    void persistUpdateSetting({
      autoDownloadUpdates: (e.target as HTMLInputElement).checked
    })
  })
  document.getElementById('allowPrereleaseUpdates')?.addEventListener('change', (e) => {
    void persistUpdateSetting({
      allowPrereleaseUpdates: (e.target as HTMLInputElement).checked
    })
  })

  if (api().onUpdaterEvent) {
    api().onUpdaterEvent('updater:progress', (payload) => {
      const p = payload as { percent?: number }
      if (typeof p.percent === 'number') {
        setUpdateStatus(`Downloading… ${Math.round(p.percent)}%`)
      }
    })
    api().onUpdaterEvent('updater:error', (payload) => {
      setUpdateStatus(typeof payload === 'string' ? payload : 'Update error')
    })
  }

  for (const input of settingsForm.querySelectorAll('input[name="theme"]')) {
    input.addEventListener('change', () => {
      const theme = selectedTheme()
      applyTheme(theme)
      void api().saveSettings({ theme })
    })
  }

  document.getElementById('showEventTimes')?.addEventListener('change', (e) => {
    const show = (e.target as HTMLInputElement).checked
    applyShowEventTimes(show)
    void (async () => {
      settings = await api().saveSettings({ showEventTimes: show })
      renderCalendar()
    })()
  })

  const workStart = document.getElementById('workDayStart') as HTMLSelectElement
  const workEnd = document.getElementById('workDayEnd') as HTMLSelectElement
  workStart.addEventListener('change', () => void persistWorkSettingsLive())
  workEnd.addEventListener('change', () => void persistWorkSettingsLive())
  document.getElementById('work-days')?.addEventListener('change', (e) => {
    if ((e.target as HTMLElement).matches('input[name="workDays"]')) {
      void persistWorkSettingsLive()
    }
  })

  tagColorHex.addEventListener('input', () => {
    if (!colorPickerTag) return
    const hex = normalizeHexColor(tagColorHex.value)
    if (!hex) return
    if (colorPickerMode === 'merge') {
      const btn = document.getElementById('tag-merge-color-btn') as HTMLButtonElement | null
      if (btn) btn.style.background = hex
      return
    }
    previewTagColor(colorPickerTag, hex)
  })
  tagColorHex.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || !colorPickerTag) return
    e.preventDefault()
    const hex = normalizeHexColor(tagColorHex.value)
    if (!hex) return
    applyColorPickerSelection(hex)
  })

  document.getElementById('tag-merge-color-btn')?.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    openMergeColorPicker(e.currentTarget as HTMLElement)
  })

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!appPrompt.classList.contains('hidden')) {
        closeAppPrompt(null)
        return
      }
      if (colorPickerTag) {
        closeTagColorPicker()
        return
      }
      if (!eventContextMenu.classList.contains('hidden')) {
        closeEventContextMenu()
        return
      }
      if (!eventDetail.classList.contains('hidden')) {
        closeEventDetail()
        return
      }
      if (!searchBox.classList.contains('hidden') && searchQuery.trim() === '') {
        clearSearch()
        return
      }
      if (appRoot.classList.contains('settings-open')) {
        closeSettings()
        return
      }
      return
    }

    if (isTypingTarget(e.target)) return
    if (appRoot.classList.contains('settings-open')) return

    if (e.key === 't' || e.key === 'T') {
      e.preventDefault()
      setViewAnchor(new Date())
      ensureCalendarReady()
      return
    }
    if (e.key === 'ArrowLeft') {
      e.preventDefault()
      shiftView(-1)
      return
    }
    if (e.key === 'ArrowRight') {
      e.preventDefault()
      shiftView(1)
      return
    }
    if (e.key === '/') {
      e.preventDefault()
      openSearch()
    }
  })

  document.addEventListener('pointerdown', (e) => {
    const target = e.target as Node
    if (colorPickerTag) {
      if (!tagColorPicker.contains(target) && !colorPickerAnchor?.contains(target)) {
        closeTagColorPicker()
      }
    }
    if (eventContextMenu.classList.contains('hidden')) return
    if (eventContextMenu.contains(target)) return
    closeEventContextMenu()
  })

  window.addEventListener('resize', () => {
    if (viewMode !== 'month') syncTimeViewScrollbarGutter()
    if (!eventContextMenu.classList.contains('hidden')) closeEventContextMenu()
    if (colorPickerTag && colorPickerAnchor) positionTagColorPicker(colorPickerAnchor)
  })

  window.addEventListener('focus', () => {
    if (!canAutoRefresh()) return
    if (Date.now() - lastSyncedAt < AUTO_REFRESH_MS) return
    void syncInBackground(false)
  })

  rangeScroll.addEventListener(
    'scroll',
    () => {
      rangeScrollTop = rangeScroll.scrollTop
      if (ignoreScrollMenuClose) return
      if (!eventContextMenu.classList.contains('hidden')) closeEventContextMenu()
    },
    { passive: true }
  )

  setupAutoRefresh()
}

async function init(): Promise<void> {
  setViewAnchor(new Date())

  try {
    setSidebarCollapsed(localStorage.getItem(SIDEBAR_KEY) === '1')
  } catch {
    setSidebarCollapsed(false)
  }

  let savedView: ViewMode = 'month'
  try {
    const raw = localStorage.getItem(VIEW_KEY)
    if (raw === 'day' || raw === 'workweek' || raw === 'week' || raw === 'month') savedView = raw
  } catch {
    // ignore
  }

  renderWeekdays()
  setViewMode(savedView)

  try {
    settings = await api().getSettings()
    await migrateTagPrefsForMerges()
    applyTheme(settings.theme || 'light')
    fillSettingsForm(settings)

    if (isLiveCalDav()) {
      try {
        knownCalendars = await api().listCalendars()
        populateDefaultCalendarSelect()
        renderSidebarCalendars()
      } catch {
        // Keep offline UI if listing fails
      }
    }

    await loadEvents()

    if (settings.autoCheckUpdates !== false) {
      // Don't block calendar load; check after first paint.
      window.setTimeout(() => {
        void runUpdateCheck({ manual: false })
      }, 1500)
    }
  } catch (err) {
    setError(err instanceof Error ? err.message : String(err))
  }
}

bindUi()
void init()
