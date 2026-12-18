import { limits } from './rank.mjs'

const ignored = new Set(('a an the or and of on for in to i it is was what who when do how does ' +
  'you would did that by which my as me if were have had can with am are at there').split(' '))

export function refine(query) {
  const words = query.normalize().toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
  const kept = [...new Set(words.filter(word => word.length > 1 && !ignored.has(word)))]
  const title = [...kept.join(' ')].slice(0, limits.queryCharacters).join('')
  if (!title || title === query) return undefined
  // Only letters and numbers remain inside each quoted prefix.
  return { title, terms: title.split(' ').filter(Boolean).map(word => '"' + word + '"*') }
}

export function shortlist(documents, lexical, refined = lexical) {
  const byId = new Map(documents.map(doc => [doc.id, doc]))
  const first = ids => ids.slice(0, limits.fusionDepth)
  const ids = new Set([...first(lexical), ...first(refined)])
  return [...ids].map(id => byId.get(id))
}
