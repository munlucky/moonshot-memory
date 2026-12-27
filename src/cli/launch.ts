import { spawnSync } from 'node:child_process'
import { executable } from '../adapters/executable.js'
import { current } from '../store/bindings.js'
import { requireThat } from '../domain/records.js'

export function launch(args: string[]) {
  const [name,...rest] = args
  requireThat(name && ['codex','claude','agy','qwen'].includes(name))
  const binding = current()
  const [command,...prefix] = executable(name)
  requireThat(command,'CLIENT_UNAVAILABLE',4)
  const tail = rest[0] === '--' ? rest.slice(1) : rest
  const result = spawnSync(command,[...prefix,...tail],{stdio:'inherit',shell:false,
    env:{...process.env,MOONSHOT_MEMORY_BINDING:binding.binding_id}})
  requireThat(result.status !== null && !result.error,'CLIENT_UNAVAILABLE',4)
  process.exitCode = result.status
}
