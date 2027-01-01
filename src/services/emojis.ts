import fs from 'node:fs'
import { join as pathJoin, resolve as pathResolve } from 'node:path'
import crypto from 'node:crypto'
import { db, type AppEmoji } from '../db'

export type EmojiInstance = {
  object: ({ name: string } | { id: string })
  string: string
  toString: () => string
}

type RegistryEmoji = {
  id: string
  name: string
}

const BASE_URL = 'https://discord.com/api/v10'
const EMOJIS_DIR = pathResolve(import.meta.dir, '../../res/emojis')
const ALLOWED_EXTENSIONS = new Set([ '.png', '.jpg', '.jpeg', '.gif', '.webp' ])

const nameIdMap = new Map<string, string>()

function getFileHash(path: string): string {
  const buf = fs.readFileSync(path)
  return crypto.createHash('sha1').update(buf).digest('hex')
}

function getMimeType(fileName: string): string {
  const ext = fileName.slice(fileName.lastIndexOf('.')).toLowerCase()
  if (ext === '.gif') return 'image/gif'
  if (ext === '.webp') return 'image/webp'
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg'
  return 'image/png'
}

function readImageDataUri(path: string, fileName: string): string {
  const file = fs.readFileSync(path)
  return `data:${getMimeType(fileName)};base64,${file.toString('base64')}`
}

function listLocalEmojiFiles(): Array<{ name: string, fileName: string, path: string }> {
  if (!fs.existsSync(EMOJIS_DIR))
    return []

  return fs.readdirSync(EMOJIS_DIR)
    .filter(fileName => {
      const dot = fileName.lastIndexOf('.')
      if (dot <= 0) return false
      return ALLOWED_EXTENSIONS.has(fileName.slice(dot).toLowerCase())
    })
    .map(fileName => ({
      name: fileName.slice(0, fileName.lastIndexOf('.')),
      fileName,
      path: pathJoin(EMOJIS_DIR, fileName),
    }))
}

async function discordRequest<T = any>(
  method: string,
  path: string,
  authToken: string,
  body?: unknown,
): Promise<T | null> {
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: {
      'Authorization': `Bot ${authToken}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })

  if (!res.ok) {
    const text = await res.text().catch(() => '')
    console.error(`[EMOJIS] ${method} ${path} failed (${res.status}): ${text}`)
    return null
  }

  if (res.status === 204)
    return null

  return (await res.json()) as T
}

export function loadEmojis() {
  nameIdMap.clear()
  const rows = db.query(`SELECT name, snowflake FROM emoji`).all() as Array<Pick<AppEmoji, 'name' | 'snowflake'>>
  for (const row of rows)
    nameIdMap.set(row.name, row.snowflake)
}

export async function syncEmojis(clientId: string, authToken: string) {
  console.log('[EMOJIS] Syncing emojis...')

  const apiRes = await discordRequest<{ items?: RegistryEmoji[] }>('GET', `/applications/${clientId}/emojis`, authToken)
  const apiList: RegistryEmoji[] = apiRes?.items ?? []
  console.log(`[EMOJIS] ${apiList.length} emojis found registered`)

  const dbList = db.query(`SELECT * FROM emoji`).all() as AppEmoji[]
  console.log(`[EMOJIS] ${dbList.length} emojis found in database`)

  const localFiles = listLocalEmojiFiles()
  const localNames = new Set(localFiles.map(f => f.name))
  console.log(`[EMOJIS] ${localFiles.length} emojis found locally`)

  const deleteFromRegistry = apiList.filter(emoji => !localNames.has(emoji.name))
  if (deleteFromRegistry.length > 0)
    console.log(`[EMOJIS] Removing ${deleteFromRegistry.length} emojis from registry that no longer exist`)
  for (const emoji of deleteFromRegistry) {
    console.log(`[EMOJIS] Removing emoji "${emoji.name}" (${emoji.id}) from registry`)
    await discordRequest('DELETE', `/applications/${clientId}/emojis/${emoji.id}`, authToken)
  }

  const deleteFromDb = dbList.filter(emoji => !localNames.has(emoji.name))
  if (deleteFromDb.length > 0)
    console.log(`[EMOJIS] Removing ${deleteFromDb.length} emojis from database that no longer exist`)
  for (const emoji of deleteFromDb) {
    console.log(`[EMOJIS] Removing emoji "${emoji.name}" (${emoji.snowflake}) from database`)
    db.query(`DELETE FROM emoji WHERE name = $name`).run({ $name: emoji.name })
  }

  let changesMade = 0
  for (const file of localFiles) {
    const hash = getFileHash(file.path)
    const stat = fs.statSync(file.path)

    if (stat.size >= 256_000) {
      console.warn(`[EMOJIS] Skipping ${file.name} because its file size is over 256kb`)
      continue
    }

    const foundInDb = dbList.find(item => item.name === file.name)
    const foundInApi = apiList.find(item => item.name === file.name)

    if (!foundInDb || !foundInApi) {
      if (foundInApi) {
        // Present in Discord registry but missing from local DB: replace so hash matches local file
        await discordRequest('DELETE', `/applications/${clientId}/emojis/${foundInApi.id}`, authToken)
      }
      console.log(`[EMOJIS] Adding emoji "${file.name}" to registry and database`)
      const created = await discordRequest<RegistryEmoji>('POST', `/applications/${clientId}/emojis`, authToken, {
        name: file.name,
        image: readImageDataUri(file.path, file.fileName),
      })
      if (created) {
        const now = Date.now()
        db.query(`
          INSERT INTO emoji (name, snowflake, hash, created_at, updated_at)
          VALUES ($name, $snowflake, $hash, $created_at, $updated_at)
          ON CONFLICT(name) DO UPDATE SET
            snowflake = excluded.snowflake,
            hash = excluded.hash,
            updated_at = excluded.updated_at
        `).run({
          $name: created.name,
          $snowflake: created.id,
          $hash: hash,
          $created_at: now,
          $updated_at: now,
        })
      }

      changesMade++
      await new Promise(res => setTimeout(res, 250))
    } else if (foundInDb.hash !== hash) {
      console.log(`[EMOJIS] Updating emoji "${file.name}" due to hash mismatch`)
      await discordRequest('DELETE', `/applications/${clientId}/emojis/${foundInDb.snowflake}`, authToken)
      const created = await discordRequest<RegistryEmoji>('POST', `/applications/${clientId}/emojis`, authToken, {
        name: file.name,
        image: readImageDataUri(file.path, file.fileName),
      })
      if (created) {
        db.query(`
          UPDATE emoji
          SET snowflake = $snowflake, hash = $hash, updated_at = $updated_at
          WHERE name = $name
        `).run({
          $name: foundInDb.name,
          $snowflake: created.id,
          $hash: hash,
          $updated_at: Date.now(),
        })
      }

      changesMade++
      await new Promise(res => setTimeout(res, 250))
    }
  }

  loadEmojis()
  console.log(`[EMOJIS] Emojis synced. ${changesMade} changes made.`)
}

export function fromName(name: string): EmojiInstance {
  const toString = () => {
    const id = nameIdMap.get(name)
    return id ? `<:${name}:${id}>` : '❔'
  }

  return {
    get object() {
      const id = nameIdMap.get(name)
      if (id)
        return { id }
      return { name: '❔' }
    },
    get string() {
      return toString()
    },
    toString,
  }
}

export function fromCamelCaseName(name: string): EmojiInstance {
  const fileName = name.replace(/[A-Z]/g, l => `_${l.toLowerCase()}`)
  return fromName(fileName)
}

const EmojiInterface = {
  load: loadEmojis,
  sync: syncEmojis,
  fromName,
  empty: fromName('empty'),
  plus1: fromName('plus1'),
  zzz: fromName('zzz'),
  task: fromName('task'),
  stop: fromName('stop'),
} as const

type EmojisType = typeof EmojiInterface & Record<string, EmojiInstance>

export const Emojis: EmojisType = new Proxy(EmojiInterface, {
  get(target, p) {
    if (p in target)
      return (target as any)[p]

    if (typeof p === 'string')
      return fromCamelCaseName(p)

    return undefined
  },
}) as any
