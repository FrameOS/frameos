// How a line of Markdown is set on the page. The file stays plain text: this
// only says which lines are headings (set larger and bold), quotes (italic),
// list items and rules (their marks quieter), and which words are emphasized.

export type Kind = 'p' | 'h1' | 'h2' | 'h3' | 'quote' | 'item' | 'rule'

// A run of a line: its text and how it is drawn. 'p' plain, 'm' a mark
// (#, >, -, **, _, `) drawn quieter, 'b' bold, 'i' italic, 'c' code.
export type Run = { t: string; k: 'p' | 'm' | 'b' | 'i' | 'c' }

const isDigit = (c: number) => c >= 48 && c <= 57
const isWordChar = (ch: string) => /[0-9A-Za-zÀ-￿]/.test(ch)

// The line's kind, and how many characters at its start are its mark ("## "
// is 3). A line that is only a rule's marks is a rule.
export function kindOf(line: string): { kind: Kind; mark: number } {
  const first = line.charCodeAt(0)
  if (first === 35 /* # */) {
    let n = 1
    while (n < line.length && line.charCodeAt(n) === 35) n++
    if (n <= 6 && (n === line.length || line[n] === ' ')) {
      const mark = n < line.length ? n + 1 : n
      return { kind: n === 1 ? 'h1' : n === 2 ? 'h2' : 'h3', mark }
    }
  }
  if (first === 62 /* > */) return { kind: 'quote', mark: line[1] === ' ' ? 2 : 1 }
  if ((first === 45 || first === 42 || first === 95) && /^([-*_])( ?\1){2,}\s*$/.test(line)) return { kind: 'rule', mark: line.length }
  if ((first === 45 || first === 42 || first === 43) && line[1] === ' ') return { kind: 'item', mark: 2 }
  if (isDigit(first)) {
    let n = 1
    while (n < line.length && isDigit(line.charCodeAt(n))) n++
    if (n <= 3 && (line[n] === '.' || line[n] === ')') && line[n + 1] === ' ') return { kind: 'item', mark: n + 2 }
  }
  return { kind: 'p', mark: 0 }
}

// The line as runs: its mark, then the text with **bold**, *italic* /
// _italic_ and `code` read off it, their marks kept as text (the file is what
// is drawn, character for character). Nothing nests: what is inside a pair is
// one style.
export function runsOf(line: string, markdown: boolean): Run[] {
  if (!markdown || !line) return line ? [{ t: line, k: 'p' }] : []
  const { kind, mark } = kindOf(line)
  const runs: Run[] = []
  if (mark) runs.push({ t: line.slice(0, mark), k: 'm' })
  if (kind === 'rule') return runs
  const text = line.slice(mark)
  let plain = 0
  let i = 0
  const flush = (to: number) => {
    if (to > plain) runs.push({ t: text.slice(plain, to), k: 'p' })
  }
  while (i < text.length) {
    const c = text[i]
    if (c === '*' || c === '_' || c === '`') {
      const pair = c !== '`' && text[i + 1] === c ? c + c : c
      const open = i + pair.length
      const before = i > 0 ? text[i - 1] : ' '
      // An opening mark is followed by a letter, never a space; an underscore
      // inside a word (snake_case) is no mark.
      if (open < text.length && text[open] !== ' ' && text[open] !== c && !(c === '_' && isWordChar(before))) {
        let close = text.indexOf(pair, open + 1)
        // A single * is not the first half of a closing **.
        while (close > 0 && pair.length === 1 && c !== '`' && text[close + 1] === c) close = text.indexOf(pair, close + 2)
        const after = close >= 0 ? text[close + pair.length] || ' ' : ' '
        if (close > open && text[close - 1] !== ' ' && !(c === '_' && isWordChar(after))) {
          flush(i)
          runs.push({ t: pair, k: 'm' })
          runs.push({ t: text.slice(open, close), k: c === '`' ? 'c' : pair.length === 2 ? 'b' : 'i' })
          runs.push({ t: pair, k: 'm' })
          i = close + pair.length
          plain = i
          continue
        }
      }
    }
    i++
  }
  flush(text.length)
  return runs
}

// Words in a line: runs of what is not white space with a letter or a digit
// in them, so a heading's # or a list's - is no word.
export function wordsIn(line: string): number {
  let n = 0
  let inWord = false
  let counted = false
  for (let i = 0; i < line.length; i++) {
    const c = line.charCodeAt(i)
    if (c === 32 || c === 9) {
      inWord = false
      continue
    }
    if (!inWord) {
      inWord = true
      counted = false
    }
    if (!counted && ((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c >= 0xc0)) {
      n++
      counted = true
    }
  }
  return n
}
