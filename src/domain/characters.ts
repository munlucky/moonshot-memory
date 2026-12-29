// Only a pair of surrogates makes the length differ, and most text has none. One native search finds that out.
const HIGH = /[\ud800-\udbff]/

// The number of Unicode characters. A surrogate without its partner counts as one.
export function characters(text:string) {
  let n = text.length, i = text.search(HIGH)
  if (i<0) return n
  for (const last = n-1; i<last; i++) {
    if ((text.charCodeAt(i)&0xfc00)===0xd800 && (text.charCodeAt(i+1)&0xfc00)===0xdc00) { n--; i++ }
  }
  return n
}
