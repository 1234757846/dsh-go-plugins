import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readAccount, readStore } from '../lib/store.js'

const CLI = fileURLToPath(new URL('../lib/cli.js', import.meta.url))

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', ...options })
}

function tempAuth() {
  const dir = mkdtempSync(join(tmpdir(), 'wb-cli-'))
  return { dir, authFile: join(dir, 'auth.json'), cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

test('cli: --version and --help', () => {
  const version = execFileSync(process.execPath, [CLI, '--version'], { encoding: 'utf8' }).trim()
  assert.match(version, /^\d+\.\d+\.\d+/)
  const help = runCli(['--help'])
  assert.equal(help.status, 0)
  assert.match(help.stdout, /dsh-workbuddy login/)
  assert.match(help.stdout, /--site <workbuddy\|workbuddy-ai\|all>/)
})

test('cli: login with an API key (offline, --no-verify) saves the account', () => {
  const tmp = tempAuth()
  try {
    const res = runCli(['login', '--site', 'workbuddy-ai', '--api-key', 'sk_test_1234567890', '--no-verify', '--auth-file', tmp.authFile, '--json'])
    assert.equal(res.status, 0, res.stderr)
    const stored = readAccount(tmp.authFile, 'workbuddy-ai')
    assert.equal(stored.source, 'key')
    assert.equal(stored.apiKey, 'sk_test_1234567890')
    assert.equal(stored.uid, 'anonymous_34567890')
  } finally {
    tmp.cleanup()
  }
})

test('cli: status, models and logout work on the stored account', () => {
  const tmp = tempAuth()
  try {
    let res = runCli(['status', '--auth-file', tmp.authFile, '--json'])
    assert.equal(res.status, 0)
    let json = JSON.parse(res.stdout)
    assert.equal(json.sites.length, 2)
    assert.ok(json.sites.every((s) => s.signedIn === false))

    runCli(['login', '--site', 'workbuddy', '--api-key', 'sk_local_key_abcdef12', '--no-verify', '--auth-file', tmp.authFile])
    res = runCli(['status', '--auth-file', tmp.authFile])
    assert.match(res.stdout, /API Key 登录/)
    assert.match(res.stdout, /sk_loc…ef12/)

    res = runCli(['models', '--site', 'workbuddy', '--auth-file', tmp.authFile, '--json'])
    assert.equal(res.status, 0, res.stderr)
    json = JSON.parse(res.stdout)
    assert.ok(json.workbuddy.some((m) => m.id === 'glm-5.3'))

    res = runCli(['logout', '--auth-file', tmp.authFile, '--json'])
    assert.equal(res.status, 0)
    assert.equal(JSON.parse(res.stdout).removed, 1)
    assert.equal(readAccount(tmp.authFile, 'workbuddy'), null)
    assert.deepEqual(readStore(tmp.authFile).accounts, {})
  } finally {
    tmp.cleanup()
  }
})

test('cli: unknown command exits with code 2 and explains usage', () => {
  const res = runCli(['frobnicate'])
  assert.equal(res.status, 2)
  assert.match(res.stderr, /未知命令/)
})

test('cli: missing API key in non-interactive mode fails cleanly', () => {
  const tmp = tempAuth()
  try {
    const res = spawnSync(process.execPath, [CLI, 'login', '--site', 'workbuddy', '--api-key', '--no-verify', '--auth-file', tmp.authFile], {
      encoding: 'utf8',
      input: '',
      env: { ...process.env, WORKBUDDY_API_KEY: '', WORKBUDDY_AI_API_KEY: '' },
    })
    assert.notEqual(res.status, 0)
    assert.match(res.stderr, /没有提供 API Key/)
  } finally {
    tmp.cleanup()
  }
})
