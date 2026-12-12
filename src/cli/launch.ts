import { spawnSync } from 'node:child_process'
import { delimiter, join, resolve } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { current, inside } from '../store/bindings.js'
import { Fault, requireThat } from '../domain/records.js'

function executable(name: string) {
  if (process.platform !== 'win32') return [name]
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const exe = join(dir,name + '.exe')
    if (existsSync(exe)) return [exe]
    // Resolve npm launchers without passing user arguments through cmd.exe.
    if (!existsSync(join(dir,name + '.cmd'))) continue
    const pkg = {codex:'@openai/codex',claude:'@anthropic-ai/claude-code',
      qwen:'@qwen-code/qwen-code'}[name]
    if (!pkg) continue
    const root = join(dir,'node_modules',pkg)
    const file = join(root,'package.json')
    if (!existsSync(file)) continue
    const manifest = JSON.parse(readFileSync(file,'utf8'))
    const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.[name]
    if (manifest.name !== pkg || !bin) continue
    const script = resolve(root,bin)
    if (inside(root,script) && existsSync(script)) return [process.execPath,script]
  }
  throw new Fault('CLIENT_UNAVAILABLE',4)
}

export function launch(args: string[]) {
  const [name,...rest] = args
  requireThat(name && ['codex','claude','agy','qwen'].includes(name))
  const binding = current()
  const [command,...prefix] = executable(name)
  const tail = rest[0] === '--' ? rest.slice(1) : rest
  const result = spawnSync(command!,[...prefix,...tail],{stdio:'inherit',shell:false,
    env:{...process.env,MOONSHOT_MEMORY_BINDING:binding.binding_id}})
  requireThat(result.status !== null && !result.error,'CLIENT_UNAVAILABLE',4)
  process.exitCode = result.status
}
