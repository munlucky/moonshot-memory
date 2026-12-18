const suffixes = [
  '하였습니다','했습니다','합니다','하였다','했었다','했다','한다','하는','하고','하면','해야','해서','하여','하지',
  '되었다','됐다','된다','되는','되어','되면',
  '에서는','에게서','으로는','으로','에서','에게','까지','부터','처럼','보다','라고','이라고',
  '을','를','이','가','은','는','에','로','와','과','의','도','만','다'
]
const hangul = /^[가-힣]+$/

export function koreanStem(word:string) {
  if (!hangul.test(word)) return undefined
  for (const s of suffixes) {
    if (word.endsWith(s) && word.length - s.length >= 2) return word.slice(0, -s.length)
  }
  return undefined
}

export function expandTerms(words:string[]) {
  const out:string[] = []
  for (const w of words) {
    out.push(w)
    const stem = koreanStem(w)
    if (stem && !out.includes(stem)) out.push(stem)
  }
  return out
}

// Keep the exact title separate from the prefix phrases, as in retrieval/query.ts.
export function expansion(query:string) {
  const title = query.normalize()
  const words = title.split(/\s+/).filter(Boolean)
  const expanded = expandTerms(words)
  if (expanded.length === words.length) return
  return { title, terms: expanded.map(word => '"' + word.replaceAll('"', '""') + '"*') }
}

export function supplement(lexical:string[], expanded:string[], limit=5) {
  const original = lexical.slice(0, limit)
  const order = [...lexical.slice(0, 3), ...expanded.slice(0, 3), ...lexical.slice(3)]
  return { original, supplemented: [...new Set(order)].slice(0, limit) }
}
