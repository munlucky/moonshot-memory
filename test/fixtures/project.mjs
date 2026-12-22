import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { catalog } from '../../dist/domain/records.js'

export const entry = resolve('dist/cli/main.js')
const ajv = new Ajv2020({strict:false})
const valid = Object.fromEntries(catalog.map(t => [t.name, ajv.compile(t.outputSchema)]))
export function fixture(t) {
  const dir = mkdtempSync(resolve('p1-'))
  t.after(() => rmSync(dir, {recursive:true, force:true,maxRetries:3}))
  const root = join(dir,'캐시 작업')
  const home = join(dir,'home')
  mkdirSync(root)
  const env = {...process.env, MOONSHOT_MEMORY_HOME:home}
  function run(args, input, exit = 0, cwd = root) {
    const r = spawnSync(process.execPath, [entry, args[0], '--json', ...args.slice(1)],
      {cwd, env, input:JSON.stringify(input), encoding:'utf8', timeout:12000})
    assert.equal(r.status, exit, String(r.error ?? r.stdout + r.stderr))
    const result = JSON.parse(r.stdout)
    const validate = valid['memory_' + args[0]]
    if (validate && exit === 0) assert.ok(validate(result), JSON.stringify(validate.errors))
    return result
  }
  run(['init'])
  const {project_id} = run(['bind','--root',root])
  const data = join(home,'projects',project_id)
  const db = () => new DatabaseSync(join(data,'index.sqlite'))
  return {dir, root, env, run, data, db, project_id}
}
export const input = (request_id, task_id = 'T1') => ({
  request_id, task_id, progress:'캐시 경계 확인', next_action:'재검사', evidence_ids:[]
})
