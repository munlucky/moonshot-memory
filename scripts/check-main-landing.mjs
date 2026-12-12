import { execFileSync } from 'node:child_process'

function git(...args) {
  return execFileSync('git',args,{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim()
}

function commit(value) {
  return git('rev-parse','--verify','--end-of-options',value+'^{commit}')
}

try {
  const args=process.argv.slice(2)
  if ((args.length!==2 && args.length!==4) || (args.length===4 && args[2]!=='--snapshot'))
    throw new Error('Usage: node scripts/check-main-landing.mjs <base> <candidate> [--snapshot <verified-commit>]')
  const base=commit(args[0])
  const candidate=commit(args[1])
  const parents=git('show','-s','--format=%P',candidate)
  if(parents!==base) throw new Error('Expected one non-merge commit directly above the exact main base; squash first.')
  if(args.length===4){
    const tree=sha=>git('rev-parse','--verify',sha+'^{tree}')
    if(tree(candidate)!==tree(commit(args[3]))) throw new Error('Candidate differs from the verified tree; verify it again.')
  }
  console.log('Landing check passed: '+base.slice(0,7)+' -> '+candidate.slice(0,7))
} catch(error) {
  console.error(error instanceof Error ? error.message : 'Landing check failed.')
  process.exitCode=1
}
