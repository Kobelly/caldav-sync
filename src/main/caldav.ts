import { createDAVClient, DAVCalendar } from 'tsdav'
import ICAL from 'ical.js'
import type {
  CalendarEvent,
  CalendarInfo,
  CaldavSettings,
  CalendarSyncResult,
  CaldavWriteResult,
  EventAlarm,
  RecurrenceEditScope
} from '../shared/types'
import { seedEventsForRange } from '../shared/seed-events'
import {
  baseEventUid,
  eventToIcs,
  formatEventTime,
  isRecurrenceInstance
} from '../shared/ics-export'
import {
  eventCacheFingerprint,
  getCachedCalendar,
  getSettings,
  hasCredentials,
  invalidateEventCache,
  setCachedCalendar
} from './store'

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

async function createClient(settings: CaldavSettings = getSettings()) {
  if (!hasCredentials(settings)) {
    throw new Error('CalDAV credentials are not configured')
  }

  return createDAVClient({
    serverUrl: normalizeServerUrl(settings.serverUrl),
    credentials: {
      username: settings.username,
      password: settings.password
    },
    authMethod: 'Basic',
    defaultAccountType: 'caldav'
  })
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

export async function listCalendars(): Promise<CalendarInfo[]> {
  try {
    const client = await createClient()
    const calendars = await client.fetchCalendars()

    return calendars.map((calendar) => ({
      url: calendar.url,
      displayName: calendarDisplayName(calendar),
      description: typeof calendar.description === 'string' ? calendar.description : undefined,
      color: typeof calendar.calendarColor === 'string' ? calendar.calendarColor : undefined
    }))
  } catch (err) {
    throw formatAuthError(err)
  }
}

/** Wide window: 1 year back through 2 years ahead (covers navigation without refetch). */
function defaultSyncWindow(now = new Date()): { start: Date; end: Date } {
  const start = new Date(Date.UTC(now.getUTCFullYear() - 1, now.getUTCMonth(), 1))
  const end = new Date(Date.UTC(now.getUTCFullYear() + 2, now.getUTCMonth() + 1, 1))
  return { start, end }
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

function parseTime(value: ICAL.Time): { iso: string; allDay: boolean } {
  const allDay = value.isDate
  let working = value
  if (!allDay && value.zone && value.zone.tzid && value.zone.tzid !== 'UTC') {
    try {
      working = value.convertToZone(ICAL.Timezone.utcTimezone)
    } catch {
      working = value
    }
  }
  const jsDate = working.toJSDate()
  return { iso: jsDate.toISOString(), allDay }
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
    const iterator = event.iterator()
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
    const vevents = comp.getAllSubcomponents('vevent')
    if (vevents.length === 0) return []

    // Exchange/DavMail packs series master + exceptions in one VCALENDAR.
    // Expand masters (iterator applies same-file overrides); also parse standalone exceptions.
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
  } catch {
    return []
  }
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

async function fetchCalendarRange(
  client: Awaited<ReturnType<typeof createClient>>,
  calendarUrl: string,
  start: Date,
  end: Date
): Promise<CalendarEvent[]> {
  const objects = await client.fetchCalendarObjects({
    calendar: { url: calendarUrl },
    timeRange: {
      // tsdav validates ISO-8601 then converts to CalDAV DATE-TIME itself
      start: start.toISOString(),
      end: end.toISOString()
    },
    // Expand recurrences server-side when supported (helps DavMail/Exchange).
    expand: true,
    // DavMail/Exchange uses .EML; Nextcloud/etc. use .ics. Default tsdav filter is .ics-only.
    urlFilter: isCalendarObjectUrl
  })

  const events: CalendarEvent[] = []
  for (const obj of objects) {
    if (!obj.data) continue
    const expanded = expandVevent(obj.data, start, end, {
      href: obj.url,
      etag: obj.etag,
      calendarUrl
    })
    events.push(...expanded)
  }
  return events
}

export async function syncCalendarEvents(
  options: { forceRefresh?: boolean } = {}
): Promise<CalendarSyncResult> {
  const settings = getSettings()
  const { start, end } = defaultSyncWindow()

  if (!hasCredentials(settings)) {
    const events = seedEventsForRange(start, end)
    return {
      events,
      fromCache: false,
      fetchedAt: Date.now(),
      rangeStart: start.toISOString(),
      rangeEnd: end.toISOString()
    }
  }

  const urls =
    settings.enabledCalendarUrls.length > 0
      ? settings.enabledCalendarUrls
      : settings.calendarUrl
        ? [settings.calendarUrl]
        : []

  if (urls.length === 0) {
    const events = seedEventsForRange(start, end)
    return {
      events,
      fromCache: false,
      fetchedAt: Date.now(),
      rangeStart: start.toISOString(),
      rangeEnd: end.toISOString()
    }
  }

  const fingerprint = eventCacheFingerprint(settings)
  if (!options.forceRefresh) {
    const cached = getCachedCalendar(fingerprint)
    if (cached) {
      return {
        events: cached.events,
        fromCache: true,
        fetchedAt: cached.fetchedAt,
        rangeStart: cached.rangeStart,
        rangeEnd: cached.rangeEnd
      }
    }
  }

  try {
    const client = await createClient(settings)
    const bundles = await Promise.all(
      urls.map((url) => fetchCalendarRange(client, url, start, end))
    )
    const events = mergeCalendarEvents(bundles.flat())
    const entry = setCachedCalendar(events, start, end, fingerprint)
    return {
      events,
      fromCache: false,
      fetchedAt: entry.fetchedAt,
      rangeStart: entry.rangeStart,
      rangeEnd: entry.rangeEnd
    }
  } catch (err) {
    const cached = getCachedCalendar(fingerprint)
    if (cached) {
      return {
        events: cached.events,
        fromCache: true,
        fetchedAt: cached.fetchedAt,
        rangeStart: cached.rangeStart,
        rangeEnd: cached.rangeEnd
      }
    }
    throw formatAuthError(err)
  }
}

export async function testConnection(): Promise<{ ok: true; calendars: CalendarInfo[] }> {
  const calendars = await listCalendars()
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

function bumpCacheAfterWrite(): void {
  invalidateEventCache()
}

function writeResultFromResponse(res: Response, fallbackHref: string): CaldavWriteResult {
  const etag = res.headers.get('etag') || res.headers.get('ETag') || undefined
  const location = res.headers.get('location') || res.headers.get('Location')
  return {
    href: location || fallbackHref,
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
  const objects = await client.fetchCalendarObjects({
    calendar: { url: calendarUrl },
    objectUrls: [href],
    urlFilter: () => true
  })
  const obj = objects[0]
  if (!obj?.data) throw new Error('Could not load calendar object for update')
  return { url: obj.url || href, etag: obj.etag, data: String(obj.data) }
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
  if (!hasCredentials(settings)) throw new Error('CalDAV credentials are not configured')
  const calendarUrl = event.calendarUrl || settings.calendarUrl
  if (!calendarUrl) throw new Error('No calendar selected for create')

  try {
    const client = await createClient(settings)
    const filename = sanitizeFilename(event.uid || `new-${Date.now()}`)
    const href = joinCalendarHref(calendarUrl, filename)
    const iCalString = eventToIcs({
      ...event,
      uid: baseEventUid(event.uid) || event.uid
    })
    const res = await client.createCalendarObject({
      calendar: { url: calendarUrl },
      filename,
      iCalString
    })
    assertWriteOk(res, 'Create')
    bumpCacheAfterWrite()
    return writeResultFromResponse(res, href)
  } catch (err) {
    throw formatAuthError(err)
  }
}

export async function updateEvent(
  event: CalendarEvent,
  scope: RecurrenceEditScope = 'all'
): Promise<CaldavWriteResult> {
  const settings = getSettings()
  if (!hasCredentials(settings)) throw new Error('CalDAV credentials are not configured')
  const calendarUrl = event.calendarUrl || settings.calendarUrl
  if (!calendarUrl) throw new Error('No calendar selected for update')

  try {
    if (isRecurrenceInstance(event.uid) && scope === 'this') {
      return updateOccurrence(event)
    }

    const client = await createClient(settings)

    if (isRecurrenceInstance(event.uid) || event.href) {
      const href = event.href
      if (!href) throw new Error('Missing href for series update')
      const raw = await fetchObjectRaw(client, calendarUrl, href)
      const patched = patchMasterIcs(raw.data, {
        summary: event.summary,
        description: event.description || '',
        location: event.location || '',
        categories: event.categories || [],
        start: event.start,
        end: event.end,
        allDay: event.allDay
      })
      const res = await client.updateCalendarObject({
        calendarObject: {
          url: raw.url,
          etag: event.etag || raw.etag,
          data: patched
        }
      })
      assertWriteOk(res, 'Update')
      bumpCacheAfterWrite()
      return writeResultFromResponse(res, raw.url)
    }

    if (!event.href) {
      return createEvent(event)
    }

    const iCalString = eventToIcs(event)
    const res = await client.updateCalendarObject({
      calendarObject: {
        url: event.href,
        etag: event.etag,
        data: iCalString
      }
    })
    assertWriteOk(res, 'Update')
    bumpCacheAfterWrite()
    return writeResultFromResponse(res, event.href)
  } catch (err) {
    throw formatAuthError(err)
  }
}

export async function updateOccurrence(event: CalendarEvent): Promise<CaldavWriteResult> {
  const settings = getSettings()
  if (!hasCredentials(settings)) throw new Error('CalDAV credentials are not configured')
  const calendarUrl = event.calendarUrl || settings.calendarUrl
  if (!calendarUrl) throw new Error('No calendar selected for update')

  const recurrenceId = event.recurrenceId || event.start
  const baseUid = baseEventUid(event.uid)
  const iCalString = eventToIcs(event, {
    uid: baseUid,
    recurrenceId,
    recurrenceIdAllDay: event.allDay
  })

  try {
    const client = await createClient(settings)
    // Exception objects are typically separate resources
    const filename = sanitizeFilename(`${baseUid}-${formatEventTime(recurrenceId, event.allDay)}-exception`)
    const href = event.href?.includes('exception')
      ? event.href
      : joinCalendarHref(calendarUrl, filename)

    if (event.href && event.etag && /exception|RECURRENCE-ID/i.test(event.href)) {
      const res = await client.updateCalendarObject({
        calendarObject: {
          url: event.href,
          etag: event.etag,
          data: iCalString
        }
      })
      assertWriteOk(res, 'Update occurrence')
      bumpCacheAfterWrite()
      return writeResultFromResponse(res, event.href)
    }

    const res = await client.createCalendarObject({
      calendar: { url: calendarUrl },
      filename,
      iCalString
    })
    assertWriteOk(res, 'Create occurrence exception')
    bumpCacheAfterWrite()
    return writeResultFromResponse(res, href)
  } catch (err) {
    throw formatAuthError(err)
  }
}

export async function deleteEvent(
  event: CalendarEvent,
  scope: RecurrenceEditScope = 'all'
): Promise<void> {
  const settings = getSettings()
  if (!hasCredentials(settings)) throw new Error('CalDAV credentials are not configured')
  const calendarUrl = event.calendarUrl || settings.calendarUrl
  if (!calendarUrl) throw new Error('No calendar selected for delete')

  try {
    if (isRecurrenceInstance(event.uid) && scope === 'this') {
      await deleteOccurrence(event)
      return
    }

    if (!event.href) throw new Error('Missing href for delete')
    const client = await createClient(settings)
    const res = await client.deleteCalendarObject({
      calendarObject: {
        url: event.href,
        etag: event.etag
      }
    })
    assertWriteOk(res, 'Delete')
    bumpCacheAfterWrite()
  } catch (err) {
    throw formatAuthError(err)
  }
}

export async function deleteOccurrence(event: CalendarEvent): Promise<CaldavWriteResult> {
  const settings = getSettings()
  if (!hasCredentials(settings)) throw new Error('CalDAV credentials are not configured')
  const calendarUrl = event.calendarUrl || settings.calendarUrl
  if (!calendarUrl) throw new Error('No calendar selected for delete')
  if (!event.href) throw new Error('Missing href for occurrence delete')

  const recurrenceId = event.recurrenceId || event.start
  try {
    const client = await createClient(settings)
    const raw = await fetchObjectRaw(client, calendarUrl, event.href)
    const patched = patchMasterIcs(raw.data, {
      addExdate: recurrenceId,
      addExdateAllDay: event.allDay
    })
    const res = await client.updateCalendarObject({
      calendarObject: {
        url: raw.url,
        etag: event.etag || raw.etag,
        data: patched
      }
    })
    assertWriteOk(res, 'Delete occurrence')
    bumpCacheAfterWrite()
    return writeResultFromResponse(res, raw.url)
  } catch (err) {
    throw formatAuthError(err)
  }
}
