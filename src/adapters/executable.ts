import { delimiter, join, resolve } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { inside } from '../store/bindings.js'

export function executable(name: string) {
  if (process.platform !== 'win32') return [name]
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const exe = join(dir,name + '.exe')
    if (existsSync(exe)) return [exe]
    // Resolve npm launchers without passing user arguments through cmd.exe.
    if (!existsSync(join(dir,name + '.cmd'))) continue
    const pkg = {codex:'@openai/codex',claude:'@anthropic-ai/claude-code',
      qwen:'@qwen-code/qwen-code',relay:'moonshot-relay'}[name]
    if (!pkg) continue
    const root = join(dir,'node_modules',pkg)
    const file = join(root,'package.json')
    if (!existsSync(file)) continue
    let manifest
    try { manifest=JSON.parse(readFileSync(file,'utf8')) } catch { continue }
    if (manifest?.name!==pkg) continue
    const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.[name]
    if (typeof bin!=='string' || !bin) continue
    const script = resolve(root,bin)
    if (inside(root,script) && existsSync(script)) return [process.execPath,script]
  }
  return []
}
