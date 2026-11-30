export type ThemeMode = 'light' | 'dark'

/** Sunday = 0 … Saturday = 6 (Date.getDay()) */
export type WeekdayIndex = 0 | 1 | 2 | 3 | 4 | 5 | 6

/** Suggested colors when a tag name matches; not auto-listed in Settings. */
export const DEFAULT_TAG_COLORS: Record<string, string> = {
  Work: '#60a5fa',
  Personal: '#f472b6',
  Family: '#34d399',
  Projects: '#fb923c'
}

/** @deprecated Kept for older settings; tag lists come from events only. */
export const DEFAULT_TAG_ORDER: string[] = []

/** Mon–Fri */
export const DEFAULT_WORK_DAYS: WeekdayIndex[] = [1, 2, 3, 4, 5]

/** Minutes from midnight, snapped to 30-minute steps */
export const DEFAULT_WORK_DAY_START = 9 * 60
export const DEFAULT_WORK_DAY_END = 17 * 60
export const WORK_TIME_STEP_MINUTES = 30

export interface EventAlarm {
  /** Human-readable trigger, e.g. "15 minutes before" */
  trigger: string
  description?: string
}

export interface CaldavAccount {
  id: string
  label: string
  serverUrl: string
  username: string
  password: string
  /** Calendars from this account shown in the grid */
  enabledCalendarUrls: string[]
  /** Preferred write calendar for this account */
  calendarUrl: string
  calendarDisplayName: string
}

export interface TagMergeMember {
  accountId: string
  /** Exact CATEGORIES value on that account’s events */
  rawTag: string
}

/** UI identity that maps raw per-account tags to one label + color. */
export interface TagMerge {
  id: string
  label: string
  color: string
  members: TagMergeMember[]
}

export interface CaldavSettings {
  /**
   * @deprecated Migrated into accounts[]; kept for older installs / sync mirrors.
   */
  serverUrl: string
  /** @deprecated Migrated into accounts[] */
  username: string
  /** @deprecated Migrated into accounts[] */
  password: string
  /** @deprecated Prefer defaultCalendarUrl */
  calendarUrl: string
  /** @deprecated Prefer account.calendarDisplayName */
  calendarDisplayName: string
  /** CalDAV accounts (separate servers/credentials) */
  accounts: CaldavAccount[]
  /** Where new events are written (must be an enabled calendar URL) */
  defaultCalendarUrl: string
  theme: ThemeMode
  /** Show 15:00 – 16:00 on calendar event chips and blocks */
  showEventTimes: boolean
  tagColors: Record<string, string>
  /** Sidebar filter: hide events that only have these tags (raw or merge:id) */
  hiddenTags: string[]
  /**
   * Hide tags from sidebar + calendar color UI only.
   * Events stay visible; tag chrome (filter row / dots / tint) is suppressed.
   */
  suppressedTags: string[]
  /** Tag names / merge ids highest-priority first */
  tagOrder: string[]
  /** Cross-account tag display merges */
  tagMerges: TagMerge[]
  /**
   * @deprecated Derived from accounts[].enabledCalendarUrls
   * Calendars synced from the server (multi-select)
   */
  enabledCalendarUrls: string[]
  /**
   * Sidebar visibility filter only. Hidden calendars stay synced / in the local
   * store — they are just omitted from the grid.
   */
  hiddenCalendarUrls: string[]
  /** Inclusive start, minutes from midnight (0–1410), 30-min steps */
  workDayStart: number
  /** Exclusive end, minutes from midnight (30–1440), 30-min steps */
  workDayEnd: number
  workDays: WeekdayIndex[]
  /** Check GitHub Releases for a newer AppImage when the app starts */
  autoCheckUpdates: boolean
  /** Download updates without asking (still prompts before restart/install) */
  autoDownloadUpdates: boolean
  /** Consider GitHub prereleases when checking */
  allowPrereleaseUpdates: boolean
  /** Epoch ms of last successful update check (null if never) */
  lastUpdateCheckAt: number | null
}

export interface AppUpdateInfo {
  version: string
  releaseName?: string | null
  releaseNotes?: string | null
  releaseDate?: string
}

export type UpdateCheckResult =
  | { status: 'available'; update: AppUpdateInfo; currentVersion: string }
  | { status: 'not-available'; currentVersion: string }
  | { status: 'dev-disabled'; currentVersion: string }
  | { status: 'error'; message: string; currentVersion: string }

export interface CalendarInfo {
  url: string
  displayName: string
  description?: string
  color?: string
  accountId?: string
  accountLabel?: string
}

/** Draft credentials for test/list before an account is saved. */
export interface CaldavAccountCredentials {
  serverUrl: string
  username: string
  password: string
}

export interface CalendarEvent {
  uid: string
  summary: string
  start: string
  end: string
  allDay: boolean
  description?: string
  location?: string
  categories: string[]
  href?: string
  etag?: string
  calendarUrl?: string
  alarms?: EventAlarm[]
  /** Original occurrence start (ISO) for expanded RRULE instances / exceptions */
  recurrenceId?: string
  /** True when this row came from a RECURRENCE-ID exception (overrides the series instance) */
  isException?: boolean
}

export interface CaldavWriteResult {
  href: string
  etag?: string
}

export type RecurrenceEditScope = 'this' | 'all'

/** Events expanded locally for a visible range. */
export interface CalendarEventsResult {
  events: CalendarEvent[]
  rangeStart: string
  rangeEnd: string
  fromStore: boolean
  lastSyncAt: number | null
}

/** Result of a background / manual calendar sync (no full event dump). */
export interface CalendarSyncResult {
  updated: boolean
  fetchedAt: number
  objectCount: number
  /** @deprecated Prefer getCalendarEvents; kept for older callers during transition */
  events?: CalendarEvent[]
  fromCache?: boolean
  rangeStart?: string
  rangeEnd?: string
}

/** @deprecated Use CalendarSyncResult */
export type MonthEventsResult = CalendarSyncResult
