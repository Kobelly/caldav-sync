import { createDAVClient, DAVCalendar } from 'tsdav'
import ICAL from 'ical.js'
import type {
  CalendarEvent,
  CalendarEventsResult,
  CalendarInfo,
  CaldavAccount,
  CaldavAccountCredentials,
  CaldavSettings,
  CalendarSyncResult,
  CaldavWriteResult,
  EventAlarm,
  RecurrenceEditScope
} from '../shared/types'
import {
  baseEventUid,
  eventToIcs,
  formatEventTime,
  isRecurrenceInstance
} from '../shared/ics-export'
import {
  accountById,
  accountForCalendarUrl,
  allEnabledCalendarUrls,
  clearEventCache,
  eventCacheFingerprint,
  getCachedCalendar,
  getSettings,
  hasAnyCredentials
} from './store'
import {
  setObjectStoreFingerprint,
  getCalendarSyncMeta,
  getStoredObject,
  listStoredObjects,
  markCalendarsStale,
  objectStoreHasData,
  persistObjectStoreNow,
  removeStoredObject,
  removeStoredObjects,
  replaceCalendarObjects,
  setCalendarSyncMeta,
  upsertStoredObject,
  upsertStoredObjects,
  type StoredCalendarObject
} from './object-store'

/** DavMail often stalls on REPORT/DELETE; fail the write instead of hanging the queue. */
const WRITE_TIMEOUT_MS = 20_000
/** Large shared mailboxes can take a while; still fail instead of spinning forever. */
const SYNC_FETCH_TIMEOUT_MS = 120_000
/** Soft sync freshness when the server has no usable ctag (common with DavMail). */
const LOCAL_SYNC_FRESH_MS = 5 * 60 * 1000
/**
 * Minimum gap between windowed fetches for one calendar. Stops DavMail ctag flaps
 * from stacking multi-minute pulls, without hiding real updates for 15 minutes.
 */
const MIN_CALENDAR_SYNC_GAP_MS = 45_000

function withTimeout<T>(promise: Promise<T>, label: string, ms = WRITE_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`))
    }, ms)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  }) as Promise<T>
}

export type { CalendarEvent, CalendarInfo }

function normalizeServerUrl(url: string): string {
  return url.replace(/\/+$/, '')
}

function formatAuthError(err: unknown): Error {
  const message = err instanceof Error ? err.message : String(err)
  const lower = message.toLowerCase()
  if (
    lower.includes('401') ||
    lower.includes('unauthorized') ||
    lower.includes('403') ||
    lower.includes('forbidden') ||
    lower.includes('ntlm') ||
    lower.includes('authentication')
  ) {
    return new Error(
      `${message} — Check username/password (use an app password if required). DavMail/Exchange often needs the account unlocked after failed NTLM attempts; this client uses HTTP Basic only.`
    )
  }
  return err instanceof Error ? err : new Error(message)
}

type AccountLike = Pick<CaldavAccount, 'serverUrl' | 'username' | 'password'> & {
  id?: string
  label?: string
}

async function createClient(account: AccountLike) {
  if (!account.serverUrl || !account.username || !account.password) {
    throw new Error('CalDAV credentials are not configured')
  }

  return createDAVClient({
    serverUrl: normalizeServerUrl(account.serverUrl),
    credentials: {
      username: account.username,
      password: account.password
    },
    authMethod: 'Basic',
    defaultAccountType: 'caldav'
  })
}

function resolveWriteAccount(calendarUrl?: string): CaldavAccount {
  const settings = getSettings()
  const url = calendarUrl || settings.defaultCalendarUrl || settings.calendarUrl
  const account = accountForCalendarUrl(url, settings)
  if (!account) {
    throw new Error('No CalDAV account is configured for this calendar')
  }
  if (!account.serverUrl || !account.username || !account.password) {
    throw new Error('CalDAV credentials are not configured')
  }
  return account
}

function calendarDisplayName(calendar: DAVCalendar): string {
  const name = calendar.displayName
  if (typeof name === 'string' && name.trim()) return name.trim()
  if (Array.isArray(name) && name[0]) return String(name[0])
  try {
    const path = new URL(calendar.url).pathname
    const parts = path.split('/').filter(Boolean)
    return parts[parts.length - 1] || calendar.url
  } catch {
    return calendar.url
  }
}

function mapCalendarInfo(
  calendar: DAVCalendar,
  account?: Pick<CaldavAccount, 'id' | 'label'>
): CalendarInfo {
  return {
    url: calendar.url,
    displayName: calendarDisplayName(calendar),
    description: typeof calendar.description === 'string' ? calendar.description : undefined,
    color: typeof calendar.calendarColor === 'string' ? calendar.calendarColor : undefined,
    accountId: account?.id,
    accountLabel: account?.label
  }
}

export async function listCalendars(accountId?: string): Promise<CalendarInfo[]> {
  const settings = getSettings()
  try {
    if (accountId) {
      const account = accountById(accountId, settings)
      if (!account) throw new Error('Account not found')
      const client = await createClient(account)
      const calendars = await client.fetchCalendars()
      return calendars.map((c) => mapCalendarInfo(c, account))
    }

    // All accounts
    if (settings.accounts.length > 0) {
      const out: CalendarInfo[] = []
      for (const account of settings.accounts) {
        if (!account.serverUrl || !account.username || !account.password) continue
        try {
          const client = await createClient(account)
          const calendars = await client.fetchCalendars()
          for (const c of calendars) out.push(mapCalendarInfo(c, account))
        } catch {
          // Skip accounts that fail to list; others still show
        }
      }
      return out
    }

    // Legacy single-account fallback
    if (!hasAnyCredentials(settings)) return []
    const client = await createClient(settings)
    const calendars = await client.fetchCalendars()
    return calendars.map((c) => mapCalendarInfo(c))
  } catch (err) {
    throw formatAuthError(err)
  }
}

export async function listCalendarsWithCredentials(
  creds: CaldavAccountCredentials
): Promise<CalendarInfo[]> {
  try {
    const client = await createClient(creds)
    const calendars = await client.fetchCalendars()
    return calendars.map((c) => mapCalendarInfo(c))
  } catch (err) {
    throw formatAuthError(err)
  }
}

/** Fallback seed window when the object store is empty (no server-side expand). */
function defaultSyncWindow(now = new Date()): { start: Date; end: Date } {
  const start = new Date(Date.UTC(now.getUTCFullYear() - 1, now.getUTCMonth(), 1))
  const end = new Date(Date.UTC(now.getUTCFullYear() + 2, now.getUTCMonth() + 1, 1))
  return { start, end }
}

/** Wide window for first fill / force refresh. */
export function viewportSyncWindow(
  rangeStart?: string | Date,
  rangeEnd?: string | Date,
  now = new Date()
): { start: Date; end: Date } {
  const baseStart = rangeStart ? new Date(rangeStart) : now
  const baseEnd = rangeEnd ? new Date(rangeEnd) : now
  const start = new Date(
    Date.UTC(baseStart.getUTCFullYear(), baseStart.getUTCMonth() - 1, 1)
  )
  const end = new Date(Date.UTC(baseEnd.getUTCFullYear(), baseEnd.getUTCMonth() + 2, 1))
  return { start, end }
}

/** Tight window for routine ctag-driven sync (visible range ± 7 days). */
export function incrementalSyncWindow(
  rangeStart?: string | Date,
  rangeEnd?: string | Date,
  now = new Date()
): { start: Date; end: Date } {
  const baseStart = rangeStart ? new Date(rangeStart) : now
  const baseEnd = rangeEnd ? new Date(rangeEnd) : now
  const start = new Date(baseStart)
  start.setDate(start.getDate() - 7)
  start.setHours(0, 0, 0, 0)
  const end = new Date(baseEnd)
  end.setDate(end.getDate() + 8)
  end.setHours(0, 0, 0, 0)
  return { start, end }
}

function enabledCalendarUrls(settings: CaldavSettings = getSettings()): string[] {
  return allEnabledCalendarUrls(settings)
}

function latestSyncAt(urls: string[]): number | null {
  let latest: number | null = null
  for (const url of urls) {
    const meta = getCalendarSyncMeta(url)
    if (!meta?.lastSyncAt) continue
    latest = latest == null ? meta.lastSyncAt : Math.max(latest, meta.lastSyncAt)
  }
  return latest
}

function registerTimezones(comp: ICAL.Component): void {
  for (const tzComp of comp.getAllSubcomponents('vtimezone')) {
    try {
      const tz = new ICAL.Timezone({ component: tzComp })
      if (tz.tzid) ICAL.TimezoneService.register(tz)
    } catch {
      // ignore malformed VTIMEZONE
    }
  }
}

/**
 * Convert a wall-clock datetime in an IANA timezone to a UTC Date.
 * Used when ICS has TZID but no embedded VTIMEZONE (ical.js leaves zone as floating).
 */
function wallTimeInZoneToDate(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timeZone: string
): Date | null {
  try {
    const wantedAsUtc = Date.UTC(year, month - 1, day, hour, minute, second)
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23'
    })
    // Find the UTC instant whose representation in `timeZone` equals the wall time.
    let guess = wantedAsUtc
    for (let i = 0; i < 5; i++) {
      const parts = dtf.formatToParts(new Date(guess))
      const get = (type: Intl.DateTimeFormatPartTypes): number => {
        const p = parts.find((x) => x.type === type)
        return p ? parseInt(p.value, 10) : NaN
      }
      let h = get('hour')
      if (h === 24) h = 0
      const gotAsUtc = Date.UTC(
        get('year'),
        get('month') - 1,
        get('day'),
        h,
        get('minute'),
        get('second')
      )
      const err = gotAsUtc - wantedAsUtc
      if (err === 0) break
      guess -= err
    }
    return new Date(guess)
  } catch {
    // Invalid / non-IANA tzid (e.g. Windows "Romance Standard Time")
    return null
  }
}

function unresolvedTzid(value: ICAL.Time): string | null {
  // ical.js keeps the original TZID on `.timezone` when TimezoneService has no match,
  // while `.zone` falls back to floating.
  const named = (value as ICAL.Time & { timezone?: string }).timezone
  if (typeof named === 'string' && named && named !== 'floating' && named !== 'UTC') {
    return named
  }
  return null
}

function parseTime(value: ICAL.Time): { iso: string; allDay: boolean } {
  const allDay = value.isDate
  if (allDay) {
    return { iso: value.toJSDate().toISOString(), allDay }
  }

  const zone = value.zone
  const isFloating =
    !zone || zone === ICAL.Timezone.localTimezone || zone.tzid === 'floating'

  if (isFloating) {
    const namedTzid = unresolvedTzid(value)
    if (namedTzid) {
      const resolved = wallTimeInZoneToDate(
        value.year,
        value.month,
        value.day,
        value.hour,
        value.minute,
        value.second,
        namedTzid
      )
      if (resolved) {
        return { iso: resolved.toISOString(), allDay }
      }
    }
    // Pure floating (or unresolvable Windows TZID): keep wall clock as local.
    // Do NOT convertToZone(UTC) — ical.js only relabels floating→UTC without shifting,
    // which treats wall time as UTC and shifts display by the local offset (+1h in CET).
    return { iso: value.toJSDate().toISOString(), allDay }
  }

  let working = value
  if (zone.tzid !== 'UTC') {
    try {
      working = value.convertToZone(ICAL.Timezone.utcTimezone)
    } catch {
      working = value
    }
  }
  return { iso: working.toJSDate().toISOString(), allDay }
}

function parseCategories(vevent: ICAL.Component): string[] {
  const seen = new Set<string>()
  const out: string[] = []

  const pushValue = (raw: unknown): void => {
    const parts = Array.isArray(raw) ? raw : [raw]
    for (const part of parts) {
      const name = String(part ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      for (const tag of name) {
        if (!seen.has(tag)) {
          seen.add(tag)
          out.push(tag)
        }
      }
    }
  }

  for (const prop of vevent.getAllProperties('categories')) {
    pushValue(prop.getValues())
  }

  return out
}

function formatAlarmTrigger(duration: ICAL.Duration): string {
  const totalMinutes =
    duration.weeks * 7 * 24 * 60 +
    duration.days * 24 * 60 +
    duration.hours * 60 +
    duration.minutes
  const abs = Math.abs(totalMinutes)
  const before = duration.isNegative || totalMinutes < 0
  let label: string
  if (abs % (24 * 60) === 0 && abs >= 24 * 60) {
    const days = abs / (24 * 60)
    label = `${days} day${days === 1 ? '' : 's'}`
  } else if (abs % 60 === 0 && abs >= 60) {
    const hours = abs / 60
    label = `${hours} hour${hours === 1 ? '' : 's'}`
  } else {
    label = `${abs} minute${abs === 1 ? '' : 's'}`
  }
  return before ? `${label} before` : `${label} after`
}

function parseAlarms(vevent: ICAL.Component): EventAlarm[] {
  const alarms: EventAlarm[] = []
  for (const alarmComp of vevent.getAllSubcomponents('valarm')) {
    const triggerProp = alarmComp.getFirstProperty('trigger')
    if (!triggerProp) continue
    let trigger = 'Reminder'
    try {
      const value = triggerProp.getFirstValue()
      if (value && typeof value === 'object' && 'isNegative' in (value as object)) {
        trigger = formatAlarmTrigger(value as ICAL.Duration)
      } else if (value) {
        trigger = String(value)
      }
    } catch {
      trigger = String(triggerProp.getFirstValue() ?? 'Reminder')
    }
    const description = alarmComp.getFirstPropertyValue('description')
    alarms.push({
      trigger,
      description: description ? String(description) : undefined
    })
  }
  return alarms
}

function instanceDateKey(time: ICAL.Time): string {
  const y = time.year
  const m = String(time.month).padStart(2, '0')
  const d = String(time.day).padStart(2, '0')
  if (time.isDate) return `${y}${m}${d}`
  const hh = String(time.hour).padStart(2, '0')
  const mm = String(time.minute).padStart(2, '0')
  return `${y}${m}${d}T${hh}${mm}`
}

function eventFromOccurrence(
  event: ICAL.Event,
  vevent: ICAL.Component,
  startTime: ICAL.Time,
  endTime: ICAL.Time,
  meta: { href?: string; etag?: string; calendarUrl?: string },
  opts: { instanceKeyTime?: ICAL.Time; recurrenceIdIso?: string; isException?: boolean } = {}
): CalendarEvent {
  const start = parseTime(startTime)
  const end = parseTime(endTime)
  const baseUid = event.uid || `${start.iso}-${event.summary}`
  const keyTime = opts.instanceKeyTime || startTime
  const isInstance = Boolean(opts.instanceKeyTime || opts.recurrenceIdIso || opts.isException)
  return {
    uid: isInstance ? `${baseUid}#${instanceDateKey(keyTime)}` : baseUid,
    summary: event.summary || '(No title)',
    start: start.iso,
    end: end.iso,
    allDay: start.allDay,
    description: event.description || undefined,
    location: event.location || undefined,
    categories: parseCategories(vevent),
    href: meta.href,
    etag: meta.etag,
    calendarUrl: meta.calendarUrl,
    alarms: parseAlarms(vevent),
    recurrenceId: opts.recurrenceIdIso || (isInstance ? start.iso : undefined),
    isException: opts.isException
  }
}

/** Parsed ICS cache — week nav was re-parsing ~1MB of objects on every flip. */
const parsedObjectCache = new Map<
  string,
  { etag?: string; root: ICAL.Component; vevents: ICAL.Component[] }
>()

function invalidateParsedObjectCache(href?: string): void {
  if (href) parsedObjectCache.delete(href)
  else parsedObjectCache.clear()
}

function getParsedObject(obj: StoredCalendarObject): {
  root: ICAL.Component
  vevents: ICAL.Component[]
} | null {
  const cached = parsedObjectCache.get(obj.href)
  if (cached && cached.etag === obj.etag) {
    return { root: cached.root, vevents: cached.vevents }
  }
  try {
    const jcal = ICAL.parse(obj.data)
    const root = new ICAL.Component(jcal)
    registerTimezones(root)
    const vevents = root.getAllSubcomponents('vevent')
    parsedObjectCache.set(obj.href, { etag: obj.etag, root, vevents })
    return { root, vevents }
  } catch {
    parsedObjectCache.delete(obj.href)
    return null
  }
}

function expandSingleVevent(
  vevent: ICAL.Component,
  rangeStart: Date,
  rangeEnd: Date,
  meta: { href?: string; etag?: string; calendarUrl?: string }
): CalendarEvent[] {
  const event = new ICAL.Event(vevent)
  if (!event.startDate) return []

  const rangeStartTime = ICAL.Time.fromJSDate(rangeStart, true)
  const rangeEndTime = ICAL.Time.fromJSDate(rangeEnd, true)
  const ridProp = vevent.getFirstProperty('recurrence-id')

  if (event.isRecurring()) {
    const out: CalendarEvent[] = []
    // Start near the visible window — walking from DTSTART on every nav freezes the UI.
    const iterStartMs = rangeStart.getTime() - 2 * 24 * 60 * 60 * 1000
    const iterStart = ICAL.Time.fromJSDate(new Date(iterStartMs), true)
    const iterator = event.iterator(iterStart)
    let next = iterator.next()
    let guard = 0
    while (next && guard < 5000) {
      guard += 1
      if (next.compare(rangeEndTime) >= 0) break
      const detail = event.getOccurrenceDetails(next)
      const occEnd = detail.endDate
      if (occEnd.compare(rangeStartTime) > 0 && detail.startDate.compare(rangeEndTime) < 0) {
        const ridIso = parseTime(detail.recurrenceId || next).iso
        out.push(
          eventFromOccurrence(event, vevent, detail.startDate, occEnd, meta, {
            instanceKeyTime: detail.recurrenceId || next,
            recurrenceIdIso: ridIso,
            isException: false
          })
        )
      }
      next = iterator.next()
    }
    return out
  }

  // Standalone exception (separate CalDAV object): key by RECURRENCE-ID, times by DTSTART/DTEND
  if (ridProp) {
    const ridValue = ridProp.getFirstValue()
    const ridTime =
      ridValue && typeof ridValue === 'object' && 'year' in (ridValue as object)
        ? (ridValue as ICAL.Time)
        : event.startDate
    const ridParsed = parseTime(ridTime)
    const start = parseTime(event.startDate)
    const end = event.endDate ? parseTime(event.endDate) : { iso: start.iso, allDay: start.allDay }
    const single = eventFromOccurrence(
      event,
      vevent,
      event.startDate,
      event.endDate || event.startDate,
      meta,
      {
        instanceKeyTime: ridTime,
        recurrenceIdIso: ridParsed.iso,
        isException: true
      }
    )
    single.start = start.iso
    single.end = end.iso
    single.allDay = start.allDay
    return eventOverlapsRange(single, rangeStart, rangeEnd) ? [single] : []
  }

  const single = eventFromOccurrence(
    event,
    vevent,
    event.startDate,
    event.endDate || event.startDate,
    meta
  )
  return eventOverlapsRange(single, rangeStart, rangeEnd) ? [single] : []
}

function expandVevent(
  data: string,
  rangeStart: Date,
  rangeEnd: Date,
  meta: { href?: string; etag?: string; calendarUrl?: string }
): CalendarEvent[] {
  try {
    const jcal = ICAL.parse(data)
    const comp = new ICAL.Component(jcal)
    registerTimezones(comp)
    return expandParsedVevents(comp.getAllSubcomponents('vevent'), rangeStart, rangeEnd, meta)
  } catch {
    return []
  }
}

function expandParsedVevents(
  vevents: ICAL.Component[],
  rangeStart: Date,
  rangeEnd: Date,
  meta: { href?: string; etag?: string; calendarUrl?: string }
): CalendarEvent[] {
  if (vevents.length === 0) return []
  // Exchange/DavMail packs series master + exceptions in one VCALENDAR.
  const out: CalendarEvent[] = []
  for (const vevent of vevents) {
    try {
      const event = new ICAL.Event(vevent)
      const isMaster = event.isRecurring()
      const isException = Boolean(vevent.getFirstProperty('recurrence-id'))
      if (isMaster || isException || vevents.length === 1) {
        out.push(...expandSingleVevent(vevent, rangeStart, rangeEnd, meta))
      }
    } catch {
      // skip malformed
    }
  }
  return out
}

/** Prefer RECURRENCE-ID exceptions over expanded series instances with the same uid. */
function mergeCalendarEvents(events: CalendarEvent[]): CalendarEvent[] {
  const byUid = new Map<string, CalendarEvent>()
  for (const ev of events) {
    const existing = byUid.get(ev.uid)
    if (!existing) {
      byUid.set(ev.uid, ev)
      continue
    }
    if (ev.isException && !existing.isException) {
      byUid.set(ev.uid, ev)
      continue
    }
    if (!ev.isException && existing.isException) continue
    byUid.set(ev.uid, ev)
  }
  return [...byUid.values()].sort((a, b) => a.start.localeCompare(b.start))
}

function isCalendarObjectUrl(url: string): boolean {
  const path = url.split('?')[0].toLowerCase()
  return path.endsWith('.ics') || path.endsWith('.eml')
}

function eventOverlapsRange(event: CalendarEvent, rangeStart: Date, rangeEnd: Date): boolean {
  const start = new Date(event.start)
  const end = new Date(event.end)
  return start < rangeEnd && end > rangeStart
}

function yieldMain(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/** Expand in batches so long sync/hydrate passes cannot freeze the UI. */
async function expandStoredObjectsAsync(
  objects: StoredCalendarObject[],
  start: Date,
  end: Date
): Promise<CalendarEvent[]> {
  const events: CalendarEvent[] = []
  const batchSize = 20
  for (let i = 0; i < objects.length; i++) {
    const obj = objects[i]
    if (obj?.data) {
      const parsed = getParsedObject(obj)
      if (parsed) {
        events.push(
          ...expandParsedVevents(parsed.vevents, start, end, {
            href: absoluteObjectHref(obj.href, obj.calendarUrl),
            etag: obj.etag,
            calendarUrl: obj.calendarUrl
          })
        )
      }
    }
    if ((i + 1) % batchSize === 0) await yieldMain()
  }
  return mergeCalendarEvents(events)
}

/** Local-only: expand stored ICS objects for a visible range. */
export async function getCalendarEvents(
  rangeStart: string | Date,
  rangeEnd: string | Date
): Promise<CalendarEventsResult> {
  const settings = getSettings()
  const start = new Date(rangeStart)
  const end = new Date(rangeEnd)
  const urls = enabledCalendarUrls(settings)
  const fingerprint = eventCacheFingerprint(settings)
  setObjectStoreFingerprint(fingerprint)

  if (urls.length === 0 || !hasAnyCredentials(settings)) {
    return {
      events: [],
      rangeStart: start.toISOString(),
      rangeEnd: end.toISOString(),
      fromStore: false,
      lastSyncAt: null
    }
  }

  if (objectStoreHasData()) {
    const objects = listStoredObjects(urls)
    return {
      events: await expandStoredObjectsAsync(objects, start, end),
      rangeStart: start.toISOString(),
      rangeEnd: end.toISOString(),
      fromStore: true,
      lastSyncAt: latestSyncAt(urls)
    }
  }

  // Temporary: paint from legacy expanded cache until first object sync.
  const legacy = getCachedCalendar(fingerprint)
  if (legacy) {
    const events = legacy.events.filter((ev) => eventOverlapsRange(ev, start, end))
    return {
      events,
      rangeStart: start.toISOString(),
      rangeEnd: end.toISOString(),
      fromStore: true,
      lastSyncAt: legacy.fetchedAt > 0 ? legacy.fetchedAt : null
    }
  }

  return {
    events: [],
    rangeStart: start.toISOString(),
    rangeEnd: end.toISOString(),
    fromStore: false,
    lastSyncAt: null
  }
}

/** DavMail sometimes returns path-only hrefs; fetch/delete need absolute URLs. */
function absoluteObjectHref(href: string, baseUrl: string): string {
  const raw = href.trim()
  if (!raw) return raw
  if (/^https?:\/\//i.test(raw)) return raw
  try {
    const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
    return new URL(raw, base).href
  } catch {
    return raw
  }
}

function lookupStoredObject(
  href: string,
  calendarUrl: string
): StoredCalendarObject | null {
  const direct = getStoredObject(href)
  if (direct) {
    return { ...direct, href: absoluteObjectHref(direct.href, calendarUrl) }
  }
  const abs = absoluteObjectHref(href, calendarUrl)
  if (abs !== href) {
    const byAbs = getStoredObject(abs)
    if (byAbs) return { ...byAbs, href: abs }
  }
  try {
    const u = new URL(abs)
    const path = `${u.pathname}${u.search}`
    const byPath = getStoredObject(path)
    if (byPath) return { ...byPath, href: abs }
  } catch {
    // ignore
  }
  return null
}

function toStoredObjects(
  calendarUrl: string,
  objects: Array<{ url?: string; etag?: string; data?: string | { _cdata?: string } }>
): StoredCalendarObject[] {
  const out: StoredCalendarObject[] = []
  for (const obj of objects) {
    if (!obj.url) continue
    const data =
      typeof obj.data === 'string'
        ? obj.data
        : obj.data && typeof obj.data === 'object' && '_cdata' in obj.data
          ? String((obj.data as { _cdata?: string })._cdata || '')
          : ''
    if (!data) continue
    out.push({
      href: absoluteObjectHref(obj.url, calendarUrl),
      etag: obj.etag,
      data,
      calendarUrl
    })
  }
  return out
}

function isCollectionQuery404(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err)
  return /collection query failed:\s*404/i.test(message) || /\b404\b.*not found/i.test(message)
}

/**
 * Fetch unexpanded calendar objects. DavMail often 404s calendar-query with a
 * time-range filter; only then fall back to an unfiltered fetch — and never for
 * calendars that already look huge locally (would pull tens of thousands of items).
 */
async function fetchRawObjectsInRange(
  client: Awaited<ReturnType<typeof createClient>>,
  calendarUrl: string,
  start: Date,
  end: Date
): Promise<StoredCalendarObject[]> {
  const calendar = { url: calendarUrl }
  try {
    const objects = await withTimeout(
      client.fetchCalendarObjects({
        calendar,
        timeRange: {
          start: start.toISOString(),
          end: end.toISOString()
        },
        expand: false,
        urlFilter: isCalendarObjectUrl
      }),
      `Calendar fetch (${calendarUrl})`,
      SYNC_FETCH_TIMEOUT_MS
    )
    return toStoredObjects(calendarUrl, objects)
  } catch (err) {
    if (!isCollectionQuery404(err)) throw err
  }

  // Unfiltered collection fetch is only safe for small calendars. Shared Exchange
  // mailboxes can have 20k+ objects and will hang the sync spinner for minutes.
  const existing = listStoredObjects([calendarUrl]).length
  if (existing > 200) {
    throw new Error(
      `Time-range query failed for ${calendarUrl}, and unfiltered fetch was skipped ` +
        `(${existing} local objects). Try a manual refresh later.`
    )
  }

  const objects = await withTimeout(
    client.fetchCalendarObjects({
      calendar,
      expand: false,
      urlFilter: isCalendarObjectUrl
    }),
    `Calendar full fetch (${calendarUrl})`,
    SYNC_FETCH_TIMEOUT_MS
  )
  return toStoredObjects(calendarUrl, objects)
}

type TokenSyncResult = 'unsupported' | 'unchanged' | 'updated'

async function syncCalendarByToken(
  client: Awaited<ReturnType<typeof createClient>>,
  calendarUrl: string,
  remote: { ctag?: string; syncToken?: string; reports?: string[] },
  serverUrl: string
): Promise<TokenSyncResult> {
  const meta = getCalendarSyncMeta(calendarUrl)
  // Require an explicit syncCollection report — a bare syncToken (DavMail) is unreliable.
  const supportsSync = Boolean(remote.reports?.includes('syncCollection'))
  if (!supportsSync) return 'unsupported'

  const localObjects = listStoredObjects([calendarUrl]).map((o) => ({
    url: o.href,
    etag: o.etag,
    data: o.data
  }))

  try {
    const root = normalizeServerUrl(serverUrl)
    const synced = await client.smartCollectionSync({
      collection: {
        url: calendarUrl,
        ctag: meta?.ctag ?? remote.ctag,
        syncToken: meta?.syncToken ?? remote.syncToken,
        reports: remote.reports,
        objects: localObjects,
        objectMultiGet: client.calendarMultiGet.bind(client),
        fetchObjects: async () => {
          const { start, end } = defaultSyncWindow()
          const raw = await fetchRawObjectsInRange(client, calendarUrl, start, end)
          return raw.map((o) => ({ url: o.href, etag: o.etag, data: o.data }))
        }
      },
      account: {
        accountType: 'caldav',
        serverUrl: root,
        homeUrl: calendarUrl,
        rootUrl: root
      },
      detailedResult: true
    })

    const bucket = synced.objects as {
      created?: Array<{ url?: string; etag?: string; data?: string }>
      updated?: Array<{ url?: string; etag?: string; data?: string }>
      deleted?: Array<{ url?: string }>
    }

    const upserts: StoredCalendarObject[] = []
    for (const obj of [...(bucket.created || []), ...(bucket.updated || [])]) {
      if (!obj.url || !obj.data) continue
      upserts.push({
        href: obj.url,
        etag: obj.etag,
        data: String(obj.data),
        calendarUrl
      })
    }
    const changedHrefs = upsertStoredObjects(upserts)
    for (const href of changedHrefs) invalidateParsedObjectCache(href)
    const deleted = (bucket.deleted || []).map((d) => d.url).filter(Boolean) as string[]
    removeStoredObjects(deleted)
    for (const href of deleted) invalidateParsedObjectCache(href)

    setCalendarSyncMeta({
      calendarUrl,
      ctag: synced.ctag || remote.ctag,
      syncToken: synced.syncToken || meta?.syncToken,
      lastSyncAt: Date.now(),
      coveredStart: meta?.coveredStart,
      coveredEnd: meta?.coveredEnd
    })
    return changedHrefs.length > 0 || deleted.length > 0 ? 'updated' : 'unchanged'
  } catch {
    return 'unsupported'
  }
}

function calendarNeedsSync(
  calendarUrl: string,
  remote: { ctag?: string },
  force: boolean
): boolean {
  if (force) return true
  if (listStoredObjects([calendarUrl]).length === 0) return true

  const meta = getCalendarSyncMeta(calendarUrl)
  if (!meta?.lastSyncAt || meta.lastSyncAt <= 0) return true

  const age = Date.now() - meta.lastSyncAt
  // Brief anti-thrash only — long gaps hid new events from other clients.
  if (age < MIN_CALENDAR_SYNC_GAP_MS) return false

  // Prefer ctag when both sides expose it.
  if (meta.ctag && remote.ctag) {
    return `${meta.ctag}` !== `${remote.ctag}`
  }

  // No reliable ctag (some DavMail paths): time-throttle.
  return age >= LOCAL_SYNC_FRESH_MS
}

async function syncCalendarWindowed(
  client: Awaited<ReturnType<typeof createClient>>,
  calendarUrl: string,
  remote: { ctag?: string; syncToken?: string },
  rangeStart?: string | Date,
  rangeEnd?: string | Date,
  force = false
): Promise<boolean> {
  if (!calendarNeedsSync(calendarUrl, remote, force)) return false

  const emptyStore = listStoredObjects([calendarUrl]).length === 0
  // First fill / force: wider window. Routine ctag sync: tight visible ±7d (fast).
  const window =
    emptyStore || force
      ? viewportSyncWindow(rangeStart, rangeEnd)
      : incrementalSyncWindow(rangeStart, rangeEnd)
  const objects = await fetchRawObjectsInRange(client, calendarUrl, window.start, window.end)

  let changed = emptyStore
  if (emptyStore) {
    replaceCalendarObjects(calendarUrl, objects)
    invalidateParsedObjectCache()
  } else {
    // Upsert window hits; leave unrelated hrefs alone (no reliable deletion without sync-token).
    const changedHrefs = upsertStoredObjects(objects)
    for (const href of changedHrefs) invalidateParsedObjectCache(href)
    changed = changedHrefs.length > 0
  }

  const meta = getCalendarSyncMeta(calendarUrl)
  setCalendarSyncMeta({
    calendarUrl,
    ctag: remote.ctag || meta?.ctag,
    syncToken: remote.syncToken || meta?.syncToken,
    lastSyncAt: Date.now(),
    coveredStart: window.start.toISOString(),
    coveredEnd: window.end.toISOString()
  })
  // Persist per calendar so a slow second mailbox cannot lose the first's progress.
  if (changed || emptyStore) persistObjectStoreNow()
  return changed
}

/**
 * Incremental / viewport sync into the local object store.
 * Does not return expanded events — call getCalendarEvents for the UI range.
 */
export async function syncCalendarEvents(
  options: {
    forceRefresh?: boolean
    rangeStart?: string | Date
    rangeEnd?: string | Date
  } = {}
): Promise<CalendarSyncResult> {
  const settings = getSettings()
  const fetchedAt = Date.now()
  const urls = enabledCalendarUrls(settings)
  const fingerprint = eventCacheFingerprint(settings)
  setObjectStoreFingerprint(fingerprint)

  if (!hasAnyCredentials(settings) || urls.length === 0) {
    return { updated: false, fetchedAt, objectCount: 0 }
  }

  const accounts =
    settings.accounts.length > 0
      ? settings.accounts
      : [
          {
            id: 'legacy',
            label: settings.username || 'Account',
            serverUrl: settings.serverUrl,
            username: settings.username,
            password: settings.password,
            enabledCalendarUrls: urls,
            calendarUrl: settings.calendarUrl,
            calendarDisplayName: settings.calendarDisplayName
          } satisfies CaldavAccount
        ]

  let updated = false
  let lastError: unknown = null
  const hidden = new Set(settings.hiddenCalendarUrls || [])
  const force = Boolean(options.forceRefresh)

  // Visible calendars first so the UI updates before a huge hidden mailbox runs.
  const rankedUrls = (accountUrls: string[]) => {
    const shown = accountUrls.filter((u) => !hidden.has(u))
    const hid = accountUrls.filter((u) => hidden.has(u))
    return force ? [...shown, ...hid] : [...shown, ...hid]
  }

  for (const account of accounts) {
    const accountUrls = rankedUrls(
      account.enabledCalendarUrls.filter((u) => urls.includes(u))
    )
    if (accountUrls.length === 0) continue
    if (!account.serverUrl || !account.username || !account.password) continue

    try {
      const client = await createClient(account)
      const calendars = await client.fetchCalendars()
      const byUrl = new Map(calendars.map((c) => [c.url, c]))

      for (const url of accountUrls) {
        // Hidden calendars: skip routine pulls (still sync on force refresh).
        if (!force && hidden.has(url)) {
          const meta = getCalendarSyncMeta(url)
          if (meta?.lastSyncAt && Date.now() - meta.lastSyncAt < LOCAL_SYNC_FRESH_MS * 3) {
            continue
          }
        }

        const remote = byUrl.get(url) || {
          url,
          ctag: undefined,
          syncToken: undefined,
          reports: []
        }
        if (!calendarNeedsSync(url, remote, force)) continue

        try {
          const viaToken = await syncCalendarByToken(
            client,
            url,
            {
              ctag: remote.ctag,
              syncToken: remote.syncToken,
              reports: remote.reports
            },
            account.serverUrl
          )
          if (viaToken === 'updated') {
            updated = true
            persistObjectStoreNow()
            continue
          }
          if (viaToken === 'unchanged') continue

          const changed = await syncCalendarWindowed(
            client,
            url,
            { ctag: remote.ctag, syncToken: remote.syncToken },
            options.rangeStart,
            options.rangeEnd,
            force
          )
          if (changed) updated = true
        } catch (err) {
          // One calendar must not block the rest (large shared mailboxes).
          lastError = err
          console.warn('[caldav] sync failed for', url, err)
        }
      }
    } catch (err) {
      lastError = err
      console.warn('[caldav] sync failed for account', account.label || account.id, err)
    }
  }

  if (updated) {
    clearEventCache()
  }

  if (!updated && lastError && !objectStoreHasData() && !getCachedCalendar(fingerprint)) {
    throw formatAuthError(lastError)
  }

  return {
    updated,
    fetchedAt,
    objectCount: listStoredObjects(urls).length
  }
}

export async function testConnection(
  target?: string | CaldavAccountCredentials
): Promise<{ ok: true; calendars: CalendarInfo[] }> {
  if (target && typeof target === 'object') {
    const calendars = await listCalendarsWithCredentials(target)
    return { ok: true, calendars }
  }
  const calendars = await listCalendars(typeof target === 'string' ? target : undefined)
  return { ok: true, calendars }
}

function assertWriteOk(res: Response, action: string): void {
  if (res.status === 412) {
    throw new Error(
      `Conflict (412): the event changed on the server. Refresh and retry (${action}).`
    )
  }
  if (!res.ok && res.status !== 204) {
    throw formatAuthError(new Error(`${action} failed: HTTP ${res.status}`))
  }
}

function isPreconditionFailed(err: unknown): boolean {
  return err instanceof Error && /\b412\b/.test(err.message)
}

function isTransientWriteError(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  const msg = err.message.toLowerCase()
  return (
    isPreconditionFailed(err) ||
    msg.includes('timed out') ||
    msg.includes('could not load calendar object')
  )
}

/** Quote ETags the way If-Match expects; drop empty placeholders. */
function normalizeEtag(etag?: string): string | undefined {
  if (!etag) return undefined
  const t = etag.trim()
  if (!t) return undefined
  if (t === '*') return t
  if (t.startsWith('W/"') || (t.startsWith('"') && t.endsWith('"'))) return t
  return `"${t.replace(/"/g, '')}"`
}

/** Prefer a just-fetched ETag; never Prefer an empty placeholder over a real fallback. */
function etagForWrite(fresh?: string, fallback?: string): string | undefined {
  return normalizeEtag(fresh) || normalizeEtag(fallback)
}

/**
 * DavMail ETags are often stale in the local store. Try store → network refresh →
 * force write without If-Match.
 */
async function withEtagConflictRetry<T>(
  attempt: (preferNetwork: boolean, force: boolean) => Promise<T>
): Promise<T> {
  try {
    return await attempt(false, false)
  } catch (err) {
    if (!isPreconditionFailed(err)) throw err
    try {
      return await attempt(true, false)
    } catch (err2) {
      if (!isTransientWriteError(err2)) throw err2
      return await attempt(false, true)
    }
  }
}

function icsHasRecurrenceId(icsData: string): boolean {
  try {
    const jcal = ICAL.parse(icsData)
    const comp = new ICAL.Component(jcal)
    const vevent = comp.getFirstSubcomponent('vevent')
    return Boolean(vevent?.getFirstProperty('recurrence-id'))
  } catch {
    return /(?:^|\r?\n)RECURRENCE-ID[:;]/i.test(icsData)
  }
}

function bumpCacheAfterWrite(calendarUrl?: string): void {
  markCalendarsStale(calendarUrl ? [calendarUrl] : undefined)
  clearEventCache()
  invalidateParsedObjectCache()
}

async function refreshStoredObjectAfterWrite(
  _client: Awaited<ReturnType<typeof createClient>>,
  calendarUrl: string,
  href: string,
  fallbackData?: string,
  fallbackEtag?: string
): Promise<void> {
  // Prefer the ICS we just wrote — a follow-up REPORT often hangs on DavMail.
  if (fallbackData) {
    if (
      upsertStoredObject({
        href,
        etag: fallbackEtag,
        data: fallbackData,
        calendarUrl
      })
    ) {
      invalidateParsedObjectCache(href)
    }
    persistObjectStoreNow()
    return
  }
  try {
    const raw = await fetchObjectRaw(_client, calendarUrl, href)
    if (
      upsertStoredObject({
        href: raw.url,
        etag: raw.etag || fallbackEtag,
        data: raw.data,
        calendarUrl
      })
    ) {
      invalidateParsedObjectCache(raw.url)
    }
  } catch {
    // Leave store as-is; next sync will reconcile.
  }
  persistObjectStoreNow()
}

function writeResultFromResponse(
  res: Response,
  fallbackHref: string,
  baseUrl?: string
): CaldavWriteResult {
  const etag = res.headers.get('etag') || res.headers.get('ETag') || undefined
  const location = res.headers.get('location') || res.headers.get('Location')
  const href = location || fallbackHref
  return {
    href: baseUrl ? absoluteObjectHref(href, baseUrl) : href,
    etag: etag || undefined
  }
}

function sanitizeFilename(uid: string): string {
  const safe = baseEventUid(uid).replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return `${safe || `event-${Date.now()}`}.ics`
}

function joinCalendarHref(calendarUrl: string, filename: string): string {
  const base = calendarUrl.endsWith('/') ? calendarUrl : `${calendarUrl}/`
  return new URL(filename, base).href
}

async function fetchObjectRaw(
  client: Awaited<ReturnType<typeof createClient>>,
  calendarUrl: string,
  href: string
): Promise<{ url: string; etag?: string; data: string }> {
  const objectUrl = absoluteObjectHref(href, calendarUrl)
  const objects = await withTimeout(
    client.fetchCalendarObjects({
      calendar: { url: calendarUrl },
      objectUrls: [objectUrl],
      urlFilter: () => true
    }),
    'Load calendar object'
  )
  const obj = objects[0]
  if (!obj?.data) throw new Error('Could not load calendar object for update')
  return {
    url: absoluteObjectHref(obj.url || objectUrl, calendarUrl),
    etag: obj.etag,
    data: String(obj.data)
  }
}

/** Prefer the local object store — avoids a DavMail REPORT round-trip on every write. */
async function loadObjectForWrite(
  client: Awaited<ReturnType<typeof createClient>>,
  calendarUrl: string,
  href: string,
  preferNetwork = false
): Promise<{ url: string; etag?: string; data: string }> {
  if (!preferNetwork) {
    const stored = lookupStoredObject(href, calendarUrl)
    if (stored?.data) {
      return { url: stored.href, etag: stored.etag, data: stored.data }
    }
  }
  return fetchObjectRaw(client, calendarUrl, href)
}

function patchMasterIcs(
  icsData: string,
  patch: {
    summary?: string
    description?: string
    location?: string
    categories?: string[]
    start?: string
    end?: string
    allDay?: boolean
    addExdate?: string
    addExdateAllDay?: boolean
  }
): string {
  const jcal = ICAL.parse(icsData)
  const comp = new ICAL.Component(jcal)
  const vevent = comp.getFirstSubcomponent('vevent')
  if (!vevent) throw new Error('Master event has no VEVENT')

  if (patch.summary !== undefined) {
    vevent.updatePropertyWithValue('summary', patch.summary)
  }
  if (patch.description !== undefined) {
    if (patch.description) vevent.updatePropertyWithValue('description', patch.description)
    else vevent.removeAllProperties('description')
  }
  if (patch.location !== undefined) {
    if (patch.location) vevent.updatePropertyWithValue('location', patch.location)
    else vevent.removeAllProperties('location')
  }
  if (patch.categories !== undefined) {
    vevent.removeAllProperties('categories')
    if (patch.categories.length) {
      vevent.addPropertyWithValue('categories', patch.categories.join(','))
    }
  }
  if (patch.start !== undefined && patch.end !== undefined && patch.allDay !== undefined) {
    vevent.removeAllProperties('dtstart')
    vevent.removeAllProperties('dtend')
    if (patch.allDay) {
      const startProp = new ICAL.Property('dtstart')
      startProp.setParameter('value', 'date')
      startProp.setValue(formatEventTime(patch.start, true))
      vevent.addProperty(startProp)
      const endProp = new ICAL.Property('dtend')
      endProp.setParameter('value', 'date')
      endProp.setValue(formatEventTime(patch.end, true))
      vevent.addProperty(endProp)
    } else {
      vevent.updatePropertyWithValue('dtstart', ICAL.Time.fromJSDate(new Date(patch.start), true))
      vevent.updatePropertyWithValue('dtend', ICAL.Time.fromJSDate(new Date(patch.end), true))
    }
  }
  if (patch.addExdate) {
    const ex = new ICAL.Property('exdate')
    if (patch.addExdateAllDay) {
      ex.setParameter('value', 'date')
      ex.setValue(formatEventTime(patch.addExdate, true))
    } else {
      ex.setValue(ICAL.Time.fromJSDate(new Date(patch.addExdate), true))
    }
    vevent.addProperty(ex)
  }

  return comp.toString()
}

export async function createEvent(event: CalendarEvent): Promise<CaldavWriteResult> {
  const settings = getSettings()
  const calendarUrl = event.calendarUrl || settings.defaultCalendarUrl || settings.calendarUrl
  if (!calendarUrl) throw new Error('No calendar selected for create')
  const account = resolveWriteAccount(calendarUrl)

  try {
    const client = await createClient(account)
    const filename = sanitizeFilename(event.uid || `new-${Date.now()}`)
    const href = joinCalendarHref(calendarUrl, filename)
    const iCalString = eventToIcs({
      ...event,
      uid: baseEventUid(event.uid) || event.uid
    })
    const res = await withTimeout(
      client.createCalendarObject({
        calendar: { url: calendarUrl },
        filename,
        iCalString
      }),
      'Create'
    )
    assertWriteOk(res, 'Create')
    const result = writeResultFromResponse(res, href, calendarUrl)
    await refreshStoredObjectAfterWrite(
      client,
      calendarUrl,
      result.href,
      iCalString,
      result.etag
    )
    bumpCacheAfterWrite(calendarUrl)
    return result
  } catch (err) {
    throw formatAuthError(err)
  }
}

export async function updateEvent(
  event: CalendarEvent,
  scope: RecurrenceEditScope = 'all'
): Promise<CaldavWriteResult> {
  const settings = getSettings()
  const calendarUrl = event.calendarUrl || settings.defaultCalendarUrl || settings.calendarUrl
  if (!calendarUrl) throw new Error('No calendar selected for update')
  const account = resolveWriteAccount(calendarUrl)

  try {
    if (isRecurrenceInstance(event.uid) && scope === 'this') {
      return updateOccurrence(event)
    }

    const client = await createClient(account)

    if (isRecurrenceInstance(event.uid) || event.href) {
      const href = event.href
      if (!href) throw new Error('Missing href for series update')
      const { result, data } = await withEtagConflictRetry(async (preferNetwork, force) => {
        const raw = await loadObjectForWrite(client, calendarUrl, href, preferNetwork)
        const patched = patchMasterIcs(raw.data, {
          summary: event.summary,
          description: event.description || '',
          location: event.location || '',
          categories: event.categories || [],
          start: event.start,
          end: event.end,
          allDay: event.allDay
        })
        const res = await withTimeout(
          client.updateCalendarObject({
            calendarObject: {
              url: raw.url,
              etag: force ? undefined : etagForWrite(raw.etag, event.etag),
              data: patched
            }
          }),
          'Update'
        )
        assertWriteOk(res, 'Update')
        return { result: writeResultFromResponse(res, raw.url, calendarUrl), data: patched }
      })
      await refreshStoredObjectAfterWrite(client, calendarUrl, result.href, data, result.etag)
      bumpCacheAfterWrite(calendarUrl)
      return result
    }

    if (!event.href) {
      return createEvent(event)
    }

    const { result, data } = await withEtagConflictRetry(async (preferNetwork, force) => {
      const raw = await loadObjectForWrite(client, calendarUrl, event.href!, preferNetwork)
      const iCalString = eventToIcs({ ...event, etag: etagForWrite(raw.etag, event.etag) })
      const res = await withTimeout(
        client.updateCalendarObject({
          calendarObject: {
            url: raw.url,
            etag: force ? undefined : etagForWrite(raw.etag, event.etag),
            data: iCalString
          }
        }),
        'Update'
      )
      assertWriteOk(res, 'Update')
      return { result: writeResultFromResponse(res, raw.url, calendarUrl), data: iCalString }
    })
    await refreshStoredObjectAfterWrite(client, calendarUrl, result.href, data, result.etag)
    bumpCacheAfterWrite(calendarUrl)
    return result
  } catch (err) {
    throw formatAuthError(err)
  }
}

export async function updateOccurrence(event: CalendarEvent): Promise<CaldavWriteResult> {
  const settings = getSettings()
  const calendarUrl = event.calendarUrl || settings.defaultCalendarUrl || settings.calendarUrl
  if (!calendarUrl) throw new Error('No calendar selected for update')
  const account = resolveWriteAccount(calendarUrl)

  const recurrenceId = event.recurrenceId || event.start
  const baseUid = baseEventUid(event.uid)
  const iCalString = eventToIcs(event, {
    uid: baseUid,
    recurrenceId,
    recurrenceIdAllDay: event.allDay
  })

  try {
    const client = await createClient(account)
    // Exception objects are typically separate resources
    const filename = sanitizeFilename(`${baseUid}-${formatEventTime(recurrenceId, event.allDay)}-exception`)
    const href = event.href?.includes('exception')
      ? event.href
      : joinCalendarHref(calendarUrl, filename)

    if (event.href && (event.isException || /exception|RECURRENCE-ID/i.test(event.href))) {
      const result = await withEtagConflictRetry(async (preferNetwork, force) => {
        const raw = await loadObjectForWrite(client, calendarUrl, event.href!, preferNetwork)
        const res = await withTimeout(
          client.updateCalendarObject({
            calendarObject: {
              url: raw.url,
              etag: force ? undefined : etagForWrite(raw.etag, event.etag),
              data: iCalString
            }
          }),
          'Update occurrence'
        )
        assertWriteOk(res, 'Update occurrence')
        return writeResultFromResponse(res, raw.url, calendarUrl)
      })
      await refreshStoredObjectAfterWrite(
        client,
        calendarUrl,
        result.href,
        iCalString,
        result.etag
      )
      bumpCacheAfterWrite(calendarUrl)
      return result
    }

    const res = await withTimeout(
      client.createCalendarObject({
        calendar: { url: calendarUrl },
        filename,
        iCalString
      }),
      'Create occurrence exception'
    )
    assertWriteOk(res, 'Create occurrence exception')
    const result = writeResultFromResponse(res, href, calendarUrl)
    await refreshStoredObjectAfterWrite(
      client,
      calendarUrl,
      result.href,
      iCalString,
      result.etag
    )
    bumpCacheAfterWrite(calendarUrl)
    return result
  } catch (err) {
    throw formatAuthError(err)
  }
}

export async function deleteEvent(
  event: CalendarEvent,
  scope: RecurrenceEditScope = 'all'
): Promise<void> {
  const settings = getSettings()
  const calendarUrl = event.calendarUrl || settings.defaultCalendarUrl || settings.calendarUrl
  if (!calendarUrl) throw new Error('No calendar selected for delete')
  const account = resolveWriteAccount(calendarUrl)

  try {
    if ((isRecurrenceInstance(event.uid) || event.recurrenceId || event.isException) && scope === 'this') {
      await deleteOccurrence(event)
      return
    }

    if (!event.href) throw new Error('Missing href for delete')
    const client = await createClient(account)
    const stored = lookupStoredObject(event.href, calendarUrl)
    const objectUrl = stored?.href || absoluteObjectHref(event.href, calendarUrl)
    const deleteOnce = async (etag?: string): Promise<Response> => {
      const res = await withTimeout(
        client.deleteCalendarObject({
          calendarObject: {
            url: objectUrl,
            etag
          }
        }),
        'Delete'
      )
      if (res.status === 404 || res.status === 410) return res
      assertWriteOk(res, 'Delete')
      return res
    }

    try {
      await deleteOnce(etagForWrite(stored?.etag, event.etag))
    } catch (err) {
      if (!isPreconditionFailed(err)) throw err
      // Stale etag: retry without If-Match rather than hanging on another REPORT.
      await deleteOnce(undefined)
    }
    removeStoredObject(objectUrl)
    removeStoredObject(event.href)
    persistObjectStoreNow()
    bumpCacheAfterWrite(calendarUrl)
  } catch (err) {
    throw formatAuthError(err)
  }
}

export async function deleteOccurrence(event: CalendarEvent): Promise<CaldavWriteResult> {
  const settings = getSettings()
  const calendarUrl = event.calendarUrl || settings.defaultCalendarUrl || settings.calendarUrl
  if (!calendarUrl) throw new Error('No calendar selected for delete')
  if (!event.href) throw new Error('Missing href for occurrence delete')
  const account = resolveWriteAccount(calendarUrl)

  const recurrenceId = event.recurrenceId || event.start
  try {
    const client = await createClient(account)

    const applyOnce = async (
      preferNetwork: boolean,
      /** When true, omit If-Match so a stale local ETag cannot block the write. */
      force = false
    ): Promise<{
      result: CaldavWriteResult
      deleted: boolean
      patchedData?: string
    }> => {
      const raw = await loadObjectForWrite(client, calendarUrl, event.href!, preferNetwork)
      const etag = force ? undefined : etagForWrite(raw.etag, event.etag)
      // Standalone exception object: delete that resource instead of EXDATE on it.
      if (event.isException || icsHasRecurrenceId(raw.data)) {
        const res = await withTimeout(
          client.deleteCalendarObject({
            calendarObject: {
              url: raw.url,
              etag
            }
          }),
          'Delete occurrence'
        )
        if (res.status !== 404 && res.status !== 410) assertWriteOk(res, 'Delete occurrence')
        return { result: writeResultFromResponse(res, raw.url, calendarUrl), deleted: true }
      }

      const patched = patchMasterIcs(raw.data, {
        addExdate: recurrenceId,
        addExdateAllDay: event.allDay
      })
      const res = await withTimeout(
        client.updateCalendarObject({
          calendarObject: {
            url: raw.url,
            etag,
            data: patched
          }
        }),
        'Delete occurrence'
      )
      assertWriteOk(res, 'Delete occurrence')
      return {
        result: writeResultFromResponse(res, raw.url, calendarUrl),
        deleted: false,
        patchedData: patched
      }
    }

    const commitLocal = (outcome: {
      result: CaldavWriteResult
      deleted: boolean
      patchedData?: string
    }): void => {
      if (outcome.deleted) {
        removeStoredObject(outcome.result.href)
        if (event.href && event.href !== outcome.result.href) removeStoredObject(event.href)
      } else if (outcome.patchedData) {
        // Write the patched ICS straight to the store — skip a follow-up REPORT.
        const href = absoluteObjectHref(outcome.result.href, calendarUrl)
        upsertStoredObject({
          href,
          etag: normalizeEtag(outcome.result.etag),
          data: outcome.patchedData,
          calendarUrl
        })
        if (event.href && event.href !== href) removeStoredObject(event.href)
      }
      persistObjectStoreNow()
      bumpCacheAfterWrite(calendarUrl)
    }

    const outcome = await withEtagConflictRetry((preferNetwork, force) =>
      applyOnce(preferNetwork, force)
    )
    commitLocal(outcome)
    return outcome.result
  } catch (err) {
    throw formatAuthError(err)
  }
}
