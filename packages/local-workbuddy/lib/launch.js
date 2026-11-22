// Brings the WorkBuddy console app up through adb when its gateway is asleep.
// Android's binder is not mounted inside this Ubuntu rootfs, so `am` cannot run
// here directly; the adb client that the ADB-link plugin keeps connected can.
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { dshHome } from './gateway.js'

export const APP_PACKAGE = process.env.WORKBUDDY_PACKAGE || 'com.workbuddy2api.panel'
export const APP_ACTIVITY = process.env.WORKBUDDY_ACTIVITY || '.MainActivity'

const CANDIDATES = [
  '/usr/bin/adb',
  '/usr/local/bin/adb',
  '/usr/lib/android-sdk/platform-tools/adb',
  '/opt/android-sdk/platform-tools/adb',
  '/root/bin/adb',
]

function executable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Absolute path to an adb client, or null. */
export function resolveAdb() {
  for (const file of [process.env.ADB_PATH, process.env.ADB].filter(Boolean)) {
    if (executable(String(file))) return String(file)
  }
  for (const file of CANDIDATES) if (executable(file)) return file
  for (const dir of String(process.env.PATH ?? '').split(':').filter(Boolean)) {
    const file = path.join(dir, 'adb')
    if (executable(file)) return file
  }
  return null
}

function run(adb, args, timeoutMs = 15_000) {
  return new Promise((resolve) => {
    execFile(adb, args, { timeout: timeoutMs }, (error, stdout, stderr) => {
      resolve({ ok: error === null, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

/** Serial numbers of the connected, ready devices. */
export function parseDevices(text) {
  return String(text)
    .split('\n')
    .slice(1)
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => line.split(/\s+/))
    .filter((parts) => parts[1] === 'device')
    .map((parts) => parts[0])
}

/** The port the ADB-link plugin last connected through, when it remembers one. */
function rememberedPort() {
  try {
    const file = path.join(dshHome(), 'dsh-go', 'adb-link', 'state.json')
    const state = JSON.parse(fs.readFileSync(file, 'utf8'))
    return Number.isInteger(state?.port) && state.port > 0 && state.port < 65536 ? state.port : null
  } catch {
    return null
  }
}

/**
 * Start the console app (idempotent: an already-running app is brought up).
 * @returns {Promise<{ok: boolean, reason?: string}>}
 */
export async function launchApp() {
  const adb = resolveAdb()
  if (adb === null) return { ok: false, reason: 'no-adb' }
  let devices = parseDevices((await run(adb, ['devices'])).stdout)
  if (devices.length === 0) {
    const port = rememberedPort()
    if (port === null) return { ok: false, reason: 'no-device' }
    await run(adb, ['connect', `127.0.0.1:${port}`], 10_000)
    devices = parseDevices((await run(adb, ['devices'])).stdout)
  }
  if (devices.length === 0) return { ok: false, reason: 'no-device' }
  const out = await run(adb, ['-s', devices[0], 'shell', 'am', 'start', '-n', `${APP_PACKAGE}/${APP_ACTIVITY}`], 20_000)
  const text = `${out.stdout}${out.stderr}`.trim()
  if (!out.ok || /(^|\n)\s*(Error|Exception|java\.)/.test(text)) {
    return { ok: false, reason: text.slice(0, 120) || 'am-failed' }
  }
  return { ok: true }
}
