// Tiny JSON persistence: one file per key in the studio data folder, written atomically.
import fs from 'node:fs'
import path from 'node:path'
import { CONFIG } from './config.mjs'

fs.mkdirSync(CONFIG.dataDir, { recursive: true })
const file = (k) => path.join(CONFIG.dataDir, `${k}.json`)
export function load(key, fallback) {
  try { return JSON.parse(fs.readFileSync(file(key), 'utf8')) } catch { return fallback }
}
export function save(key, value) {
  const f = file(key), tmp = f + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(value))
  fs.renameSync(tmp, f)
}
