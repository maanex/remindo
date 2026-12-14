import { readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { AttachmentBuilder, WebhookClient } from 'discord.js'
import { db, getMetadata, setMetadata } from '../db'

export const LAST_BACKUP_KEY = 'last_backup_timestamp'
const DEFAULT_INTERVAL_HOURS = 24

const CHECK_INTERVAL_MS = 15 * 60 * 1000

let checkInterval: ReturnType<typeof setInterval> | null = null
let isBackingUp = false

/**
 * Returns the configured Discord backup webhook URL, if any.
 */
export function getBackupWebhookUrl(): string | undefined {
  return (
    process.env.BACKUP_WEBHOOK_URL?.trim() ||
    process.env.DISCORD_BACKUP_WEBHOOK_URL?.trim() ||
    undefined
  )
}

/**
 * Returns the backup interval in milliseconds (default 24 hours).
 */
export function getBackupIntervalMs(): number {
  const hours = Number(process.env.BACKUP_INTERVAL_HOURS)
  const validHours = !isNaN(hours) && hours > 0 ? hours : DEFAULT_INTERVAL_HOURS
  return validHours * 60 * 60 * 1000
}

/**
 * Takes a safe, consistent snapshot of the SQLite database using SQLite's VACUUM INTO,
 * capturing all committed transactions (including WAL data).
 */
export async function createDatabaseBackup(): Promise<{ buffer: Buffer; filename: string }> {
  const now = new Date()
  const dateStr = now.toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const filename = `sqlite-backup-${dateStr}.db`
  const tempPath = join(
    tmpdir(),
    `cluelessbot-backup-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.db`
  )

  try {
    // VACUUM INTO creates a clean, checkpointed standalone SQLite file
    db.exec(`VACUUM INTO '${tempPath.replace(/'/g, "''")}';`)
    const buffer = await readFile(tempPath)
    return { buffer, filename }
  } finally {
    await unlink(tempPath).catch(() => {})
  }
}

/**
 * Sends a database file buffer to a Discord webhook URL.
 */
export async function sendBackupToWebhook(
  webhookUrl: string,
  fileBuffer: Buffer,
  filename: string
): Promise<void> {
  const sizeFormatted = (fileBuffer.byteLength / 1024).toFixed(1) + ' KB'
  const timestamp = Math.floor(Date.now() / 1000)
  const content = `📦 **SQLite Database Backup**\n📅 Date: <t:${timestamp}:F> (<t:${timestamp}:R>)\n📊 Size: \`${sizeFormatted}\``

  try {
    const webhook = new WebhookClient({ url: webhookUrl })
    await webhook.send({
      content,
      files: [
        new AttachmentBuilder(fileBuffer, {
          name: filename,
          description: 'CluelessBot SQLite Database Backup',
        }),
      ],
    })
  } catch (err: any) {
    // If WebhookClient fails due to URL validation (e.g. non-standard or proxy URLs), fall back to fetch + FormData
    if (err?.code === 'WebhookURLInvalid') {
      const formData = new FormData()
      formData.append('content', content)
      formData.append('files[0]', new Blob([fileBuffer]), filename)

      const response = await fetch(webhookUrl, {
        method: 'POST',
        body: formData,
      })

      if (!response.ok) {
        throw new Error(`Webhook fetch failed: ${response.status} ${response.statusText}`)
      }
      return
    }

    throw err
  }
}

/**
 * Performs a single backup run. If webhook is configured, snapshots DB, sends to webhook,
 * and records last backup timestamp in bot_metadata.
 */
export async function performBackup(): Promise<boolean> {
  const webhookUrl = getBackupWebhookUrl()
  if (!webhookUrl) {
    console.warn('[Backup] No BACKUP_WEBHOOK_URL configured. Skipping backup.')
    return false
  }

  if (isBackingUp) {
    console.warn('[Backup] Backup is already in progress, skipping overlapping run.')
    return false
  }

  isBackingUp = true
  try {
    console.log('[Backup] Starting SQLite database backup...')
    const { buffer, filename } = await createDatabaseBackup()
    await sendBackupToWebhook(webhookUrl, buffer, filename)

    setMetadata(LAST_BACKUP_KEY, String(Date.now()))
    console.log(`[Backup] SQLite database backup successfully sent to Discord webhook (${filename}, ${(buffer.byteLength / 1024).toFixed(1)} KB).`)
    return true
  } catch (err) {
    console.error('[Backup] Failed to send database backup to Discord webhook:', err)
    return false
  } finally {
    isBackingUp = false
  }
}

/**
 * Runs a backup if the last successful one is older than the interval. Since only successful runs
 * record a timestamp, a failed backup is simply retried on the next check.
 */
async function backupIfDue(): Promise<void> {
  const lastBackup = Number(getMetadata(LAST_BACKUP_KEY) ?? 0)
  if (Date.now() - lastBackup < getBackupIntervalMs())
    return
  await performBackup()
}

/**
 * Starts the backup service: checks right away, then every CHECK_INTERVAL_MS.
 */
export function initBackup(): void {
  if (!getBackupWebhookUrl()) {
    console.log('[Backup] No BACKUP_WEBHOOK_URL configured in environment. Backup service is disabled.')
    return
  }

  console.log(`[Backup] Initialized. Backup interval: ${(getBackupIntervalMs() / (1000 * 60 * 60)).toFixed(1)} hours.`)

  const check = () => backupIfDue()
    .catch(err => console.error('[Backup] Backup check failed:', err))
  check()
  checkInterval ??= setInterval(check, CHECK_INTERVAL_MS)
}

export function stopBackup(): void {
  if (checkInterval) {
    clearInterval(checkInterval)
    checkInterval = null
  }
}
