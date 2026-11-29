import type { CalendarEvent } from './types'

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

export function escapeIcsText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\n/g, '\\n')
}

export function formatUtcStamp(date: Date): string {
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
  )
}

export function formatEventTime(iso: string, allDay: boolean): string {
  const d = new Date(iso)
  if (allDay) {
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`
  }
  return formatUtcStamp(d)
}

export function baseEventUid(uid: string): string {
  return (uid || '').split('#')[0]
}

export function isRecurrenceInstance(uid: string): boolean {
  return uid.includes('#')
}

export interface EventToIcsOptions {
  /** Override UID (defaults to base uid) */
  uid?: string
  /** Original occurrence start for RECURRENCE-ID */
  recurrenceId?: string
  recurrenceIdAllDay?: boolean
  /** Extra raw ICS lines inside VEVENT (e.g. RRULE, EXDATE) */
  extraLines?: string[]
}

/** Build a single-event VCALENDAR document. */
export function eventToIcs(event: CalendarEvent, opts: EventToIcsOptions = {}): string {
  const uid = escapeIcsText(opts.uid || baseEventUid(event.uid) || `${event.start}-${event.summary}`)
  const stamp = formatUtcStamp(new Date())
  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//CalDAV Client//EN',
    'CALSCALE:GREGORIAN',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTAMP:${stamp}`
  ]

  if (opts.recurrenceId) {
    const ridAllDay = opts.recurrenceIdAllDay ?? event.allDay
    if (ridAllDay) {
      lines.push(`RECURRENCE-ID;VALUE=DATE:${formatEventTime(opts.recurrenceId, true)}`)
    } else {
      lines.push(`RECURRENCE-ID:${formatEventTime(opts.recurrenceId, false)}`)
    }
  }

  if (event.allDay) {
    lines.push(`DTSTART;VALUE=DATE:${formatEventTime(event.start, true)}`)
    lines.push(`DTEND;VALUE=DATE:${formatEventTime(event.end, true)}`)
  } else {
    lines.push(`DTSTART:${formatEventTime(event.start, false)}`)
    lines.push(`DTEND:${formatEventTime(event.end, false)}`)
  }

  lines.push(`SUMMARY:${escapeIcsText(event.summary || '(No title)')}`)
  if (event.description) lines.push(`DESCRIPTION:${escapeIcsText(event.description)}`)
  if (event.location) lines.push(`LOCATION:${escapeIcsText(event.location)}`)
  if (event.categories?.length) {
    lines.push(`CATEGORIES:${event.categories.map(escapeIcsText).join(',')}`)
  }
  if (opts.extraLines?.length) lines.push(...opts.extraLines)

  lines.push('END:VEVENT', 'END:VCALENDAR')
  return `${lines.join('\r\n')}\r\n`
}

/** Build a VCALENDAR document from in-memory events (export). */
export function eventsToIcs(events: CalendarEvent[]): string {
  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//CalDAV Client//EN',
    'CALSCALE:GREGORIAN'
  ]

  const stamp = formatUtcStamp(new Date())
  for (const ev of events) {
    const uid = escapeIcsText(baseEventUid(ev.uid) || `${ev.start}-${ev.summary}`)
    lines.push('BEGIN:VEVENT')
    lines.push(`UID:${uid}`)
    lines.push(`DTSTAMP:${stamp}`)
    if (ev.recurrenceId) {
      if (ev.allDay) {
        lines.push(`RECURRENCE-ID;VALUE=DATE:${formatEventTime(ev.recurrenceId, true)}`)
      } else {
        lines.push(`RECURRENCE-ID:${formatEventTime(ev.recurrenceId, false)}`)
      }
    }
    if (ev.allDay) {
      lines.push(`DTSTART;VALUE=DATE:${formatEventTime(ev.start, true)}`)
      lines.push(`DTEND;VALUE=DATE:${formatEventTime(ev.end, true)}`)
    } else {
      lines.push(`DTSTART:${formatEventTime(ev.start, false)}`)
      lines.push(`DTEND:${formatEventTime(ev.end, false)}`)
    }
    lines.push(`SUMMARY:${escapeIcsText(ev.summary || '(No title)')}`)
    if (ev.description) lines.push(`DESCRIPTION:${escapeIcsText(ev.description)}`)
    if (ev.location) lines.push(`LOCATION:${escapeIcsText(ev.location)}`)
    if (ev.categories?.length) {
      lines.push(`CATEGORIES:${ev.categories.map(escapeIcsText).join(',')}`)
    }
    lines.push('END:VEVENT')
  }

  lines.push('END:VCALENDAR')
  return `${lines.join('\r\n')}\r\n`
}
