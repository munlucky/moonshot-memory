// Real-repository paired pilot: A (memory off) vs C (Moonshot with one approved past-issue note).
// Spends model usage. Raw transcripts and workspaces stay under --out (outside the repository).
//   node run.mjs --fe <functional-eval> --tasks <task dir> --out <dir> --cli <moonmem main.js>
//                [--model sonnet] [--repeat 3] [--only id,id] [--minutes 20] [--preflight] [--with-direct | --location-study]
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statfsSync, writeFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const arg = (n, f) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : f }
const fe = arg('--fe'), tasksDir = arg('--tasks'), out = resolve(arg('--out')), cli = arg('--cli')
const model = arg('--model', 'sonnet'), repeat = Number(arg('--repeat', '3')), minutes = Number(arg('--minutes', '20'))
const only = arg('--only')?.split(',')
const direct = process.argv.includes('--with-direct')
const locationStudy = process.argv.includes('--location-study')
if (direct && locationStudy) throw new Error('choose one comparison')
const design = locationStudy ? 'CD' : direct ? 'ACE' : 'AC'
const usesMemory = arm => arm === 'C' || arm === 'D'
function withoutLocations(t) {
  const note = t.experience.memory
  const boundary = note.lastIndexOf('\n\nThe merged fix changed: ')
  if (boundary <= 0) throw new Error('missing location suffix: ' + t.instance)
  return note.slice(0, boundary)
}
function orderFor(k, i) {
  if (locationStudy) return (k + i) % 2 ? ['C', 'D'] : ['D', 'C']
  if (!direct) return (k + i) % 2 ? ['C', 'A'] : ['A', 'C']
  const arms = i % 2 ? 'AEC' : 'ACE'
  const first = (k - 1 + i) % 3
  return [...arms.slice(first), ...arms.slice(0, first)]
}
const here = fileURLToPath(new URL('.', import.meta.url))
const py = join(fe, 'venv', 'Scripts', 'python.exe'), repair = join(fe, 'repair')
const tasks = readdirSync(tasksDir).filter(f => f.endsWith('.json')).sort()
  .map(f => JSON.parse(readFileSync(join(tasksDir, f), 'utf8'))).filter(t => !only || only.includes(t.instance))
for (const t of tasks) if (t.leaks.length) throw new Error('leak in ' + t.instance)

const sh = (bin, args, opts = {}) => {
  const r = spawnSync(bin, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...opts })
  if (r.status !== 0) throw new Error(bin + ' ' + args.slice(0, 2).join(' ') + ': ' + (r.stderr || r.stdout || r.error).toString().slice(-400))
  return r.stdout
}
if (locationStudy) tasks.forEach(withoutLocations)
if (only && only.length !== tasks.length) throw new Error('missing or duplicate selection')
sh(py, ['-I', join(here, 'harness.py'), 'preflight', repair],
  { input: JSON.stringify(tasks.map(({ instance, base }) => ({ instance, base }))) })
if (process.argv.includes('--preflight')) {
  console.log(JSON.stringify(tasks.map((t, i) => direct || locationStudy ? { instance: t.instance,
    orders: Array.from({length: repeat}, (_, k) => orderFor(k + 1, i).join('')) } : t.instance)))
  process.exit(0)
}
mkdirSync(out, { recursive: true })
const mm = (cwd, home, args, input) => JSON.parse(sh(process.execPath, [cli, args[0], '--json', ...args.slice(1)],
  { cwd, env: { ...process.env, MOONSHOT_MEMORY_HOME: home, MOONSHOT_MEMORY_BINDING: '' }, input: input === undefined ? '' : JSON.stringify(input) }))

function seed(ws, home, t, arm) {
  mm(ws, home, ['init']); mm(ws, home, ['bind', '--root', ws])
  const { proposal_id } = mm(ws, home, ['propose'], { task_id: 'history', request_id: 'past-1', kind: 'decision',
    basis: 'user_statement', claim: arm === 'D' ? withoutLocations(t) : t.experience.memory, evidence_ids: [], topics: [t.repo.split('/')[1]] })
  const { digest } = mm(ws, home, ['review', proposal_id])
  mm(ws, home, ['approve', proposal_id, '--digest', digest])
}

const prompt = (t, arm) => [
  `This directory is a checkout of ${t.repo} at an older commit. Fix the issue below by editing the library source files in this directory.`,
  'You cannot run commands or tests. Work only inside this directory. Do not edit or add tests. Do not ask questions; stop when the fix is in place.',
  usesMemory(arm) ? 'This project has a memory server (moonmem) with approved notes from past work on this repository. Before editing, call memory_recall with words from the issue, read what is relevant, and use it only where it applies to this issue.' : '',
  arm === 'E' ? 'Approved note from past work on this repository. Use it only where it applies to this issue:\n' + t.experience.memory : '',
  '', 'Issue:', t.problem].filter(x => x !== '').join('\n')

const memoryTools = ['mcp__moonmem__memory_recall', 'mcp__moonmem__memory_read']
function solve(t, arm, ws, home) {
  const cfg = ws + '-mcp.json'
  writeFileSync(cfg, JSON.stringify({ mcpServers: usesMemory(arm)
    ? { moonmem: { command: process.execPath, args: [cli, 'serve'], env: { MOONSHOT_MEMORY_HOME: home } } } : {} }))
  const t0 = Date.now()
  const tools = ['Read', 'Grep', 'Glob', 'Edit', 'Write']
  const r = spawnSync('claude', ['-p', prompt(t, arm), '--restricted', '--no-session-persistence',
    '--tools', ...tools, '--setting-sources', '', '--strict-mcp-config', '--mcp-config', cfg,
    '--permission-mode', 'acceptEdits', '--model', model, '--output-format', 'stream-json', '--verbose',
    '--allowedTools', ...tools, ...(usesMemory(arm) ? memoryTools : [])],
  { cwd: ws, env: { ...process.env, MOONSHOT_MEMORY_HOME: home, MOONSHOT_MEMORY_BINDING: '' }, encoding: 'utf8', input: '', timeout: minutes * 60000, maxBuffer: 256 * 1024 * 1024 })
  writeFileSync(ws + '-claude.jsonl', r.stdout ?? '')
  const status = r.error?.code === 'ETIMEDOUT' ? 'timeout' : r.status === 0 ? 'ok' : 'infrastructure'
  writeFileSync(ws + '-exit.json', JSON.stringify({ status, ms: Date.now() - t0 }))
}
function parse(ws, exit, ms, pr) {
  const lines = readFileSync(ws + '-claude.jsonl', 'utf8').split('\n').flatMap(l => { try { return [JSON.parse(l)] } catch { return [] } })
  const calls = lines.filter(l => l.type === 'assistant').flatMap(l => l.message.content ?? []).filter(c => c.type === 'tool_use')
  const result = lines.find(l => l.type === 'result')
  const memory = calls.filter(c => memoryTools.includes(c.name))
  const replies = lines.filter(l => l.type === 'user').flatMap(l => l.message.content ?? [])
    .filter(c => c.type === 'tool_result' && memory.some(m => m.id === c.tool_use_id))
  const root = resolve(ws).toLowerCase()
  const outside = calls.filter(c => {
    const p = c.input?.file_path ?? c.input?.path
    return p && !resolve(ws, p).toLowerCase().startsWith(root + sep) && resolve(ws, p).toLowerCase() !== root
  }).map(c => c.name + ' ' + (c.input.file_path ?? c.input.path))
  const status = exit === 'ok' && (!result || result.is_error || result.subtype !== 'success') ? 'infrastructure' : exit
  ms ??= result?.duration_ms ?? null
  const models = [...new Set(lines.filter(l => l.type === 'assistant').map(l => l.message.model).filter(Boolean))]
  return { status, models, ms, turns: result?.num_turns ?? null, cost: result?.total_cost_usd ?? null,
    memoryCalls: memory.map(c => c.name.replace('mcp__moonmem__', '')),
    pastPrReturned: replies.some(c => !c.is_error && JSON.stringify(c.content ?? '').includes(pr)),
    locationsReturned: replies.some(c => !c.is_error && JSON.stringify(c.content ?? '').includes('The merged fix changed: ')),
    edits: calls.filter(c => c.name === 'Edit' || c.name === 'Write').length,
    denied: (result?.permission_denials ?? []).map(d => d.tool_name), outside }
}

const results = join(out, 'results.jsonl')
const done = new Set(readFileSync(results, { flag: 'a+', encoding: 'utf8' }).split('\n').filter(Boolean)
  .map(l => JSON.parse(l)).map(r => {
    if (r.design !== design || r.model !== model || r.minutes !== minutes) throw new Error('incompatible output directory')
    return `${r.repeat}|${r.instance}|${r.arm}`
  }))
for (let k = 1; k <= repeat; k++) tasks.forEach((t, i) => {
  const order = orderFor(k, i)
  for (const arm of order) {
    if (done.has(`${k}|${t.instance}|${arm}`)) continue
    // Avoid spending a model run while the local grading engine is unavailable.
    const space = statfsSync(out)
    if (space.bavail * space.bsize < 5 * 1024 ** 3) throw new Error('less than 5 GiB free')
    sh('docker', ['version', '--format', '{{.Server.Version}}'], { timeout: 15000 })
    const ws = join(out, `r${k}-${t.instance}-${arm}`), home = ws + '-home'
    const resumed = existsSync(ws + '-claude.jsonl')
    if (!resumed) {
      sh(py, ['-I', join(here, 'harness.py'), 'extract', repair, t.instance, ws])
      if (usesMemory(arm)) seed(ws, home, t, arm)
      solve(t, arm, ws, home)
    }
    const exit = JSON.parse(readFileSync(ws + '-exit.json', 'utf8'))
    const run = parse(ws, exit.status, exit.ms, t.experience.pr)
    if (run.status !== 'ok' || run.outside.length || (!usesMemory(arm) && run.memoryCalls.length))
      throw new Error(`invalid session ${ws}: ${run.status}, outside=${run.outside.length}, memory=${run.memoryCalls.length}`)
    if (!existsSync(ws + '-grade.json')) sh(py, ['-I', join(here, 'harness.py'), 'grade', repair, t.instance, ws, `swe-real-${k}-${arm}`, ws + '-grade.json'], { timeout: 1650000 })
    const grade = JSON.parse(readFileSync(ws + '-grade.json', 'utf8'))
    const row = { repeat: k, instance: t.instance, arm, model, design, minutes, ...run, grade: grade.status,
      resolved: grade.status === 'error' ? null : grade.resolved,
      changed: grade.changed, skipped: grade.skipped, summary: grade.summary ?? null }
    appendFileSync(results, JSON.stringify(row) + '\n')
    console.log(JSON.stringify({ k, i: t.instance, arm, status: run.status, resolved: row.resolved, mem: run.memoryCalls.length, edits: run.edits, outside: run.outside.length, min: Math.round(run.ms / 600) / 100 }))
  }
})
