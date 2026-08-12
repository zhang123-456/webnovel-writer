import { DatabaseSync } from 'node:sqlite'

export type Row = Record<string, unknown>

export function openReadonly(path: string): DatabaseSync {
  return new DatabaseSync(path, { readOnly: true })
}

export function all(db: DatabaseSync, sql: string, ...params: any[]): Row[] {
  try { return db.prepare(sql).all(...params) as Row[] }
  catch (error) {
    const message = error instanceof Error ? error.message.toLowerCase() : ''
    if (message.includes('no such table') || message.includes('no such column')) return []
    throw error
  }
}

export function one(db: DatabaseSync, sql: string, ...params: any[]): Row | undefined {
  try { return db.prepare(sql).get(...params) as Row | undefined }
  catch (error) {
    const message = error instanceof Error ? error.message.toLowerCase() : ''
    if (message.includes('no such table') || message.includes('no such column')) return undefined
    throw error
  }
}
