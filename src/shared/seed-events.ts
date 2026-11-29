import type { CalendarEvent } from './types'

function isoLocal(year: number, month: number, day: number, hour = 9, minute = 0): string {
  return new Date(year, month, day, hour, minute, 0, 0).toISOString()
}

function isoAllDay(year: number, month: number, day: number): string {
  return new Date(year, month, day, 0, 0, 0, 0).toISOString()
}

function add(
  events: CalendarEvent[],
  partial: Omit<CalendarEvent, 'categories'> & { categories?: string[] }
): void {
  events.push({
    ...partial,
    categories: partial.categories ?? []
  })
}

/** Demo events for UI testing when CalDAV is not connected. */
export function seedEventsForMonth(year: number, month: number): CalendarEvent[] {
  const daysInMonth = new Date(year, month + 1, 0).getDate()
  const clamp = (d: number): number => Math.min(Math.max(d, 1), daysInMonth)
  const events: CalendarEvent[] = []
  const uid = (key: string): string => `seed-${key}-${year}-${month}`

  // Weekday standing meetings
  for (let day = 1; day <= daysInMonth; day++) {
    const date = new Date(year, month, day)
    const dow = date.getDay() // 0 Sun .. 6 Sat
    const isWeekday = dow >= 1 && dow <= 5

    if (isWeekday) {
      add(events, {
        uid: uid(`standup-${day}`),
        summary: 'Daily standup',
        start: isoLocal(year, month, day, 9, 15),
        end: isoLocal(year, month, day, 9, 30),
        allDay: false,
        categories: ['Work'],
        description: 'Quick sync on blockers and priorities.',
        location: 'Meet',
        alarms: [{ trigger: '5 minutes before', description: 'Standup soon' }]
      })
      add(events, {
        uid: uid(`focus-${day}`),
        summary: 'Focus block',
        start: isoLocal(year, month, day, 10, 0),
        end: isoLocal(year, month, day, 11, 30),
        allDay: false,
        categories: ['Work', 'Projects']
      })
      if (dow === 1 || dow === 3 || dow === 5) {
        add(events, {
          uid: uid(`lunch-${day}`),
          summary: 'Lunch',
          start: isoLocal(year, month, day, 12, 15),
          end: isoLocal(year, month, day, 13, 0),
          allDay: false,
          categories: ['Personal']
        })
      }
      if (dow === 2 || dow === 4) {
        add(events, {
          uid: uid(`1on1-${day}`),
          summary: '1:1 sync',
          start: isoLocal(year, month, day, 15, 0),
          end: isoLocal(year, month, day, 15, 45),
          allDay: false,
          categories: ['Work']
        })
      }
    }

    if (dow === 2 || dow === 5) {
      add(events, {
        uid: uid(`gym-${day}`),
        summary: 'Gym',
        start: isoLocal(year, month, day, 18, 30),
        end: isoLocal(year, month, day, 19, 30),
        allDay: false,
        categories: ['Personal']
      })
    }

    if (dow === 0) {
      add(events, {
        uid: uid(`family-brunch-${day}`),
        summary: 'Family brunch',
        start: isoLocal(year, month, day, 11, 0),
        end: isoLocal(year, month, day, 13, 0),
        allDay: false,
        categories: ['Family'],
        location: 'Home',
        description: 'Pancakes and catch-up.',
        alarms: [{ trigger: '1 hour before' }]
      })
    }
  }

  // Named one-offs (dense through the month)
  const named: Array<{
    day: number
    summary: string
    startH: number
    startM: number
    endH: number
    endM: number
    categories: string[]
    allDay?: boolean
    location?: string
  }> = [
    { day: 1, summary: 'Month kickoff', startH: 14, startM: 0, endH: 15, endM: 0, categories: ['Work'] },
    {
      day: 2,
      summary: 'Design review',
      startH: 11,
      startM: 0,
      endH: 12,
      endM: 0,
      categories: ['Projects', 'Work']
    },
    {
      day: 3,
      summary: 'Team sync',
      startH: 16,
      startM: 0,
      endH: 17,
      endM: 0,
      categories: ['Work'],
      location: 'Meet'
    },
    {
      day: 4,
      summary: 'Vendor demo',
      startH: 13,
      startM: 30,
      endH: 14,
      endM: 30,
      categories: ['Projects']
    },
    {
      day: 5,
      summary: 'Client call',
      startH: 14,
      startM: 0,
      endH: 15,
      endM: 0,
      categories: ['Work', 'Projects'],
      location: 'Phone'
    },
    {
      day: 5,
      summary: 'Overlap workshop',
      startH: 14,
      startM: 15,
      endH: 15,
      endM: 45,
      categories: ['Projects']
    },
    { day: 6, summary: 'Grocery run', startH: 17, startM: 0, endH: 18, endM: 0, categories: ['Personal'] },
    {
      day: 7,
      summary: 'Board game night',
      startH: 19,
      startM: 0,
      endH: 22,
      endM: 0,
      categories: ['Family', 'Personal']
    },
    {
      day: 8,
      summary: 'Family dinner',
      startH: 19,
      startM: 0,
      endH: 21,
      endM: 0,
      categories: ['Family'],
      location: 'Home'
    },
    {
      day: 9,
      summary: 'Architecture discussion',
      startH: 10,
      startM: 0,
      endH: 11,
      endM: 30,
      categories: ['Work', 'Projects']
    },
    {
      day: 10,
      summary: 'Doctor appointment',
      startH: 8,
      startM: 30,
      endH: 9,
      endM: 15,
      categories: ['Personal']
    },
    {
      day: 11,
      summary: 'Release checklist',
      startH: 15,
      startM: 0,
      endH: 16,
      endM: 30,
      categories: ['Projects']
    },
    {
      day: 12,
      summary: 'Project review',
      startH: 11,
      startM: 0,
      endH: 12,
      endM: 30,
      categories: ['Projects', 'Work']
    },
    {
      day: 12,
      summary: 'Budget planning',
      startH: 14,
      startM: 0,
      endH: 15,
      endM: 0,
      categories: ['Work']
    },
    { day: 13, summary: 'Coffee with Sam', startH: 8, startM: 0, endH: 8, endM: 45, categories: ['Personal'] },
    {
      day: 14,
      summary: 'Weekend hike',
      startH: 8,
      startM: 0,
      endH: 12,
      endM: 0,
      categories: ['Personal', 'Family']
    },
    { day: 15, summary: 'Dentist', startH: 10, startM: 0, endH: 10, endM: 45, categories: ['Personal'] },
    {
      day: 16,
      summary: 'Customer workshop',
      startH: 13,
      startM: 0,
      endH: 16,
      endM: 0,
      categories: ['Work', 'Projects']
    },
    {
      day: 17,
      summary: 'Code freeze prep',
      startH: 9,
      startM: 45,
      endH: 11,
      endM: 0,
      categories: ['Projects']
    },
    {
      day: 18,
      summary: 'Sprint planning',
      startH: 9,
      startM: 30,
      endH: 11,
      endM: 0,
      categories: ['Work']
    },
    {
      day: 18,
      summary: 'Retro',
      startH: 15,
      startM: 0,
      endH: 16,
      endM: 0,
      categories: ['Work']
    },
    {
      day: 19,
      summary: 'Parent-teacher meeting',
      startH: 17,
      startM: 30,
      endH: 18,
      endM: 15,
      categories: ['Family']
    },
    {
      day: 20,
      summary: 'School holiday',
      startH: 0,
      startM: 0,
      endH: 0,
      endM: 0,
      categories: ['Family'],
      allDay: true
    },
    {
      day: 21,
      summary: 'Museum visit',
      startH: 14,
      startM: 0,
      endH: 17,
      endM: 0,
      categories: ['Family', 'Personal']
    },
    {
      day: 22,
      summary: 'Ship milestone',
      startH: 16,
      startM: 0,
      endH: 17,
      endM: 0,
      categories: ['Projects']
    },
    {
      day: 23,
      summary: 'Incident review',
      startH: 11,
      startM: 0,
      endH: 12,
      endM: 0,
      categories: ['Work']
    },
    {
      day: 24,
      summary: 'Partner call',
      startH: 15,
      startM: 30,
      endH: 16,
      endM: 15,
      categories: ['Work', 'Projects']
    },
    { day: 25, summary: 'Quick note', startH: 13, startM: 0, endH: 13, endM: 30, categories: [] },
    {
      day: 25,
      summary: 'QA walkthrough',
      startH: 13,
      startM: 15,
      endH: 14,
      endM: 0,
      categories: ['Projects']
    },
    {
      day: 26,
      summary: 'Thanksgiving prep',
      startH: 18,
      startM: 0,
      endH: 20,
      endM: 0,
      categories: ['Family']
    },
    {
      day: 27,
      summary: 'Thanksgiving',
      startH: 0,
      startM: 0,
      endH: 0,
      endM: 0,
      categories: ['Family'],
      allDay: true
    },
    {
      day: 28,
      summary: 'Black Friday shopping',
      startH: 10,
      startM: 0,
      endH: 13,
      endM: 0,
      categories: ['Personal']
    },
    {
      day: 28,
      summary: 'Weekend hike',
      startH: 8,
      startM: 0,
      endH: 12,
      endM: 0,
      categories: ['Personal', 'Family']
    },
    {
      day: 29,
      summary: 'Inbox zero block',
      startH: 15,
      startM: 0,
      endH: 16,
      endM: 0,
      categories: ['Work']
    },
    {
      day: 29,
      summary: 'Planning next month',
      startH: 16,
      startM: 0,
      endH: 17,
      endM: 30,
      categories: ['Work', 'Projects']
    },
    {
      day: 30,
      summary: 'Month wrap-up',
      startH: 10,
      startM: 0,
      endH: 11,
      endM: 30,
      categories: ['Work']
    }
  ]

  named.forEach((item, index) => {
    const day = clamp(item.day)
    if (item.allDay) {
      add(events, {
        uid: uid(`named-allday-${index}`),
        summary: item.summary,
        start: isoAllDay(year, month, day),
        end: isoAllDay(year, month, clamp(day + 1)),
        allDay: true,
        categories: item.categories,
        location: item.location
      })
      return
    }
    add(events, {
      uid: uid(`named-${index}`),
      summary: item.summary,
      start: isoLocal(year, month, day, item.startH, item.startM),
      end: isoLocal(year, month, day, item.endH, item.endM),
      allDay: false,
      categories: item.categories,
      location: item.location
    })
  })

  // Extra dense blocks for November specifically
  if (month === 10) {
    const extras = [
      [2, 16, 0, 17, 0, 'Ops handoff', ['Work']],
      [4, 9, 0, 10, 0, 'Security review', ['Work', 'Projects']],
      [6, 20, 0, 21, 30, 'Movie night', ['Family']],
      [9, 14, 0, 15, 30, 'API design session', ['Projects']],
      [11, 8, 0, 8, 45, 'School drop-off', ['Family']],
      [13, 19, 0, 20, 0, 'Dinner reservation', ['Personal']],
      [16, 17, 0, 18, 0, 'Deploy window', ['Projects', 'Work']],
      [19, 12, 0, 12, 45, 'Product demo', ['Work']],
      [22, 9, 0, 10, 30, 'Launch war room', ['Projects']],
      [24, 18, 0, 19, 0, 'Yoga', ['Personal']],
      [26, 11, 0, 12, 0, 'Travel booking', ['Personal']],
      [29, 9, 45, 10, 30, 'Support triage', ['Work']],
      [30, 14, 0, 15, 0, 'Roadmap draft', ['Projects', 'Work']]
    ] as const

    extras.forEach(([day, sh, sm, eh, em, summary, categories], index) => {
      add(events, {
        uid: uid(`nov-extra-${index}`),
        summary,
        start: isoLocal(year, month, clamp(day), sh, sm),
        end: isoLocal(year, month, clamp(day), eh, em),
        allDay: false,
        categories: [...categories]
      })
    })

    // A busy afternoon with several overlaps
    for (let i = 0; i < 4; i++) {
      add(events, {
        uid: uid(`nov-overlap-${i}`),
        summary: `Parallel session ${i + 1}`,
        start: isoLocal(year, month, clamp(12), 13, 0 + i * 10),
        end: isoLocal(year, month, clamp(12), 14, 30),
        allDay: false,
        categories: i % 2 === 0 ? ['Work'] : ['Projects']
      })
    }
  }

  return events.sort((a, b) => a.start.localeCompare(b.start))
}

/** Demo events across an inclusive month span covering [start, end). */
export function seedEventsForRange(start: Date, end: Date): CalendarEvent[] {
  const byUid = new Map<string, CalendarEvent>()
  let year = start.getFullYear()
  let month = start.getMonth()
  const endYear = end.getFullYear()
  const endMonth = end.getMonth()
  while (year < endYear || (year === endYear && month <= endMonth)) {
    for (const ev of seedEventsForMonth(year, month)) {
      byUid.set(ev.uid, ev)
    }
    month += 1
    if (month > 11) {
      month = 0
      year += 1
    }
  }
  return [...byUid.values()].sort((a, b) => a.start.localeCompare(b.start))
}
