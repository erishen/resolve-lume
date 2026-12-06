#!/usr/bin/env node
// Child half of an async tool job. Invoked by run-long-tool.mjs (not by the
// sidecar directly) so the whole thing survives a sidecar restart.
//
// It deliberately calls the SAME BUSINESS handler the synchronous tool uses —
// no second implementation of article-write's project resolution, env setup,
// outcome markers or quarantine rules. The only new bit is an atomic
// tool-result.json next to the wrapper's result.json, so a recovered sidecar
// can read the model-facing text even when the pipeline exits non-zero after
// the article already landed (the "late failure" case).

import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

function die(msg) {
  process.stderr.write(`run-tool-child: ${msg}\n`)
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
const tool = String(opts.tool || '')
const resultPath = path.resolve(String(opts.result || ''))
if (!tool) die('--tool is required')
if (!resultPath) die('--result is required')

let args = {}
if (opts.args) {
  try {
    args = JSON.parse(opts.args)
  } catch {
    die('--args is not valid JSON')
  }
}
if (!args || typeof args !== 'object' || Array.isArray(args)) die('--args must be a JSON object')

const { BUSINESS } = require('../builtin-business.js')
if (typeof BUSINESS[tool] !== 'function') die(`unknown business tool: ${tool}`)

function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp.${process.pid}`
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(tmp, `${JSON.stringify(value)}\n`)
  fs.renameSync(tmp, file)
}

let text
try {
  text = await BUSINESS[tool](args)
} catch (err) {
  text = `error: ${tool} 执行失败：${err && err.message ? err.message : String(err)}`
}
text = String(text == null ? '' : text)

writeJsonAtomic(resultPath, {
  tool,
  args,
  text,
  finishedAt: new Date().toISOString(),
})

// The wrapper captures this into stdoutTail + result.json. Keep it small: the
// model never needs the full article in a tool result, only the paths.
process.stdout.write(`${text.slice(0, 6000)}\n`)
process.exit(/^error:/i.test(text) ? 1 : 0)
