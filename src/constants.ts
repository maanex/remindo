/** The bot's reference timezone: used to interpret user input ("tomorrow at 9") and to decide what counts as "today". */
export const DEFAULT_TIMEZONE = 'Europe/Berlin'

/** Sent with requests to third-party APIs (xkcd, explainxkcd, urban dictionary) */
export const USER_AGENT = 'Remindo/1.0 (https://github.com/maanex/remindo)'

/** Maximum total tasks a user can have when creating a new task through the REST/CalDAV API */
export const API_MAX_TASKS = 100

/** HTTP API rate limit configuration */
export const API_RATE_LIMIT_WINDOW_MS = 60_000
export const API_RATE_LIMIT_READ = 120
export const API_RATE_LIMIT_WRITE = 60
