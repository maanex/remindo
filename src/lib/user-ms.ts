type DurationUnit = 'year' | 'month' | 'week' | 'day' | 'hour' | 'minute' | 'second'

/** Every unit alias users may type. Lookup is exact first ("M" = month, "m" = minute), then lowercase. */
const UNITS: Record<string, DurationUnit> = {
	years: 'year', year: 'year', yrs: 'year', yr: 'year', y: 'year', jahre: 'year', jahr: 'year', j: 'year',
	months: 'month', month: 'month', mo: 'month', M: 'month', monate: 'month', monat: 'month',
	weeks: 'week', week: 'week', w: 'week', wochen: 'week', woche: 'week',
	days: 'day', day: 'day', d: 'day', tage: 'day', tag: 'day', t: 'day',
	hours: 'hour', hour: 'hour', hrs: 'hour', hr: 'hour', h: 'hour', stunden: 'hour', stunde: 'hour',
	minutes: 'minute', minute: 'minute', mins: 'minute', min: 'minute', m: 'minute', minuten: 'minute',
	seconds: 'second', second: 'second', secs: 'second', sec: 'second', s: 'second', sekunden: 'second', sekunde: 'second',
}

/** Regex source matching any unit alias (longest first), for use with the `i` flag */
export const DURATION_UNIT_PATTERN = `(?:${Object.keys(UNITS).sort((a, b) => b.length - a.length).join('|')})`

const TOKEN = /([+-]?\d+(?:[.,]\d+)?)\s*(\p{L}+)/gu
/** What may sit between duration tokens. Not "and"/"und": those separate multiple reminders, see resolveTimeRules */
const SEPARATORS = /^[\s,]*$/

function unitOf(str: string): DurationUnit | undefined {
	return UNITS[str] ?? UNITS[str.toLowerCase()]
}

/**
 * Parses a user-typed relative duration ("5m", "1h 30m", "1,5 hours", "in 2 tage") into milliseconds
 * from `reference`. Months and years use calendar arithmetic. Returns undefined unless the whole
 * input is a duration, so "5h example text" is not a duration.
 */
export function userMs(str: string, reference = new Date()): number | undefined {
	switch (str.trim().toLowerCase()) {
		case 'surprise':
		case 'surprise me':
		case 'random':
			return Math.floor(Math.random() * 1000 * 60 * 60 * 24 * 7) + 1000 * 60 * 5 // random between 5 minutes and 7 days
	}

	const input = str.trim().replace(/^in\s+/i, '')
	const tokens = Array.from(input.matchAll(TOKEN))
	if (!tokens.length || !SEPARATORS.test(input.replace(TOKEN, ' ')))
		return undefined

	const start = new Date(reference.getTime())
	for (const [ , amountStr, unitStr ] of tokens) {
		const unit = unitOf(unitStr!)
		if (!unit)
			return undefined
		addDuration(start, Number(amountStr!.replace(',', '.')), unit)
	}

	return start.getTime() - reference.getTime()
}

/** Adds `amount` of `unit` to `date` in place; fractional calendar units carry over into the next smaller unit */
function addDuration(date: Date, amount: number, unit: DurationUnit): void {
	const whole = Math.trunc(amount)
	const fraction = amount - whole
	switch (unit) {
		case 'year':
			date.setFullYear(date.getFullYear() + whole)
			if (fraction) addDuration(date, fraction * 12, 'month')
			return
		case 'month':
			date.setMonth(date.getMonth() + whole)
			if (fraction) addDuration(date, fraction * 30.4375, 'day')
			return
		case 'week':
			date.setDate(date.getDate() + whole * 7)
			if (fraction) addDuration(date, fraction * 7, 'day')
			return
		case 'day':
			date.setDate(date.getDate() + whole)
			if (fraction) addDuration(date, fraction * 24, 'hour')
			return
		case 'hour':
			date.setTime(date.getTime() + amount * 60 * 60 * 1000)
			return
		case 'minute':
			date.setTime(date.getTime() + amount * 60 * 1000)
			return
		case 'second':
			date.setTime(date.getTime() + amount * 1000)
			return
	}
}
