#!/usr/bin/env node
// Generic detached runner for long sidecar pipelines (article-write, pse-review).
//
// Why a wrapper instead of letting server.js own the child:
//   - the sidecar may restart mid-run (observed 2026-12-02/03); a child spawned
//     by the server dies with it or, worse, finishes with nobody left to read
//     its stdout and turn it into a tool result;
//   - this wrapper is spawned detached, keeps its own child in a separate
//     process group, and writes the terminal result atomically to disk, so a
//     restarted sidecar can recover the outcome from result.json alone.
//
// The wrapper is intentionally tool-agnostic: it captures raw stdout/stderr
// and exit status. Article-specific success markers stay in business-pse.js /
// business-helpers.js where they already live.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const MAX_TAIL = 64 * 1024
const MAX_LOG_BYTES = 8 * 1024 * 1024
const KILL_GRACE_MS = 5000

function die(msg) {
  process.stderr.write(`run-long-tool: ${msg}\n`)
  process.exit(2)
}

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i]
    if (!key.startsWith('--')) continue
    if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) die(`missing value for ${key}`)
    out[key.slice(2)] = argv[++i]
  }
  return out
}

const opts = parseArgs(process.argv.slice(2))
const jobId = String(opts['job-id'] || '')
const logPath = path.resolve(String(opts.log || ''))
const resultPath = path.resolve(String(opts.result || ''))
const heartbeatPath = path.resolve(String(opts.heartbeat || ''))
const cwd = path.resolve(String(opts.cwd || process.cwd()))
const timeoutMs = Number(opts['timeout-ms'] || 1_800_000)

if (!/^[A-Za-z0-9_-]+$/.test(jobId)) die('job-id must be [A-Za-z0-9_-]+')
if (!opts.cmd) die('cmd (JSON array) is required')
let cmd
try {
  cmd = JSON.parse(opts.cmd)
} catch {
  die('cmd is not valid JSON')
}
if (!Array.isArray(cmd) || cmd.length === 0 || cmd.some((s) => typeof s !== 'string')) {
  die('cmd must be a non-empty JSON array of strings')
}
if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) die('timeout-ms must be positive')

for (const p of [logPath, resultPath, heartbeatPath]) {
  fs.mkdirSync(path.dirname(p), { recursive: true })
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp.${process.pid}`
  fs.writeFileSync(tmp, `${JSON.stringify(value)}\n`)
  fs.renameSync(tmp, file)
}

const startedAt = new Date().toISOString()
const startedMs = Date.now()
let childPid = null
let timedOut = false
let cancelled = false
let logBytes = 0
let logCapped = false
let stdoutTail = ''
let stderrTail = ''

function heartbeat(status) {
  writeJsonAtomic(heartbeatPath, {
    jobId,
    pid: process.pid,
    childPid,
    status,
    updatedAt: new Date().toISOString(),
  })
}

const logFd = fs.openSync(logPath, 'a')
function log(chunk, sink) {
  if (!logCapped) {
    if (logBytes + chunk.length > MAX_LOG_BYTES) {
      fs.writeSync(logFd, '\n[run-long-tool] log size cap reached; further output dropped\n')
      logCapped = true
    } else {
      fs.writeSync(logFd, chunk)
      logBytes += chunk.length
    }
  }
  const key = sink === 'stdout' ? 'stdoutTail' : 'stderrTail'
  const merged = (key === 'stdoutTail' ? stdoutTail : stderrTail) + chunk.toString()
  if (key === 'stdoutTail') stdoutTail = merged.slice(-MAX_TAIL)
  else stderrTail = merged.slice(-MAX_TAIL)
}

let child
try {
  child = spawn(cmd[0], cmd.slice(1), {
    cwd,
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  })
} catch (err) {
  fs.closeSync(logFd)
  die(`spawn failed: ${err.message}`)
}

childPid = child.pid
heartbeat('running')
log(`[run-long-tool] job=${jobId} pid=${childPid} cwd=${cwd} cmd=${JSON.stringify(cmd)}\n`, 'stdout')

child.stdout.on('data', (chunk) => log(chunk, 'stdout'))
child.stderr.on('data', (chunk) => log(chunk, 'stderr'))

const killer = setTimeout(() => {
  timedOut = true
  log(`[run-long-tool] timeout after ${timeoutMs}ms; sending SIGTERM to process group ${childPid}\n`, 'stderr')
  try { process.kill(-childPid, 'SIGTERM') } catch { /* already gone */ }
  setTimeout(() => {
    try { process.kill(-childPid, 'SIGKILL') } catch { /* already gone */ }
  }, KILL_GRACE_MS).unref()
}, timeoutMs)

function onWrapperSignal(signal) {
  if (cancelled) return
  cancelled = true
  log(`[run-long-tool] wrapper received ${signal}; cancelling process group ${childPid}\n`, 'stderr')
  try { process.kill(-childPid, 'SIGTERM') } catch { /* already gone */ }
  setTimeout(() => {
    try { process.kill(-childPid, 'SIGKILL') } catch { /* already gone */ }
  }, KILL_GRACE_MS).unref()
}
process.on('SIGTERM', () => onWrapperSignal('SIGTERM'))
process.on('SIGINT', () => onWrapperSignal('SIGINT'))

child.on('error', (err) => {
  log(`[run-long-tool] child error: ${err.message}\n`, 'stderr')
})
child.on('close', (code, signal) => {
  clearTimeout(killer)
  const result = {
    jobId,
    ok: !timedOut && !cancelled && code === 0,
    timedOut,
    cancelled,
    code,
    signal: signal || null,
    stdoutTail,
    stderrTail,
    startedAt,
    endedAt: new Date().toISOString(),
    durationMs: Date.now() - startedMs,
    logPath,
  }
  log(`[run-long-tool] exit code=${code} signal=${signal} ok=${result.ok}\n`, 'stdout')
  fs.closeSync(logFd)
  writeJsonAtomic(resultPath, result)
  heartbeat(result.ok ? 'succeeded' : 'failed')
  process.exit(0)
})
