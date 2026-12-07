// XML as a JSON tree, read the way Nim's std/xmlparser read it for the
// built-in app this replaces (docs/retired-apps.md), so a scene that walked
// its output walks this the same:
//   {type: "document", root}
//   an element {type: "element", name, attributes, children}
//   {type: "text", text}: white space alone is left out, and text is cut
//     where an entity is and where a run of white space starts it
//     (`a &amp; b` is "a ", "&" and "b")
//   {type: "cdata" | "comment" | "entity", text}: an entity it does not
//     know (`&nbsp;`) keeps its name
// The first element is the document; what follows it is not read. A
// document that is not well formed fails the node.

type Token = { kind: string; text: string; value: string }

const nameStart = (c: string) => /[A-Za-z_:]/.test(c) || c >= '\x80'
const nameChar = (c: string) => /[A-Za-z0-9._:-]/.test(c) || c >= '\x80'
const blank = (c: string) => c == ' ' || c == '\t' || c == '\n'

function tokenizer(xml: string) {
  // A CR ends a line as an LF does, and a NUL ends the document.
  const s = xml.replace(/\r\n?/g, '\n').split('\0')[0]
  let pos = 0
  let state = 'start'
  // The last error, as the parser kept it: a later one replaces it, and a
  // missing ';' after an entity is noted without failing anything.
  let err = ''
  let saved = ''
  let savedEmpty = false
  const tok: Token = { kind: '', text: '', value: '' }
  const at = (i: number) => (i < s.length ? s[i] : '\0')
  const fail = (why: string) => {
    err = why
    state = 'error'
  }
  const whitespace = (keep: boolean) => {
    let out = ''
    while (blank(at(pos))) {
      if (keep) out += s[pos]
      pos++
    }
    return out
  }
  const name = () => {
    let out = ''
    if (!nameStart(at(pos))) {
      fail('name expected')
      return out
    }
    while (nameChar(at(pos))) out += s[pos++]
    return out
  }
  // `&…;` at pos: what it stands for, added to the text being read.
  const entity = () => {
    pos++
    tok.kind = 'text'
    let out = ''
    const known: Record<string, string> = { 'lt;': '<', 'gt;': '>', 'amp;': '&', 'apos;': "'", 'quot;': '"' }
    const word = Object.keys(known).find((k) => s.startsWith(k, pos))
    if (at(pos) == '#') {
      let r = 0
      pos++
      if (at(pos) == 'x') {
        pos++
        while (/[0-9a-fA-F]/.test(at(pos))) r = r * 16 + parseInt(s[pos++], 16)
      } else while (/[0-9]/.test(at(pos))) r = r * 10 + +s[pos++]
      out = r <= 0x10ffff ? String.fromCodePoint(r) : '�'
    } else if (word) {
      out = known[word]
      pos += word.length - 1
    } else {
      const n = name()
      if (err != 'name expected' && at(pos) == ';') tok.kind = 'entity'
      else out = '&'
      out += n
    }
    if (at(pos) == ';') pos++
    else err = "';' expected"
    return out
  }
  // Up to `end`, which is consumed; the text before it.
  const until = (end: string, why: string) => {
    const i = s.indexOf(end, pos)
    if (i < 0) {
      const text = s.slice(pos)
      pos = s.length
      fail(why)
      return text
    }
    const text = s.slice(pos, i)
    pos = i + end.length
    return text
  }
  const raw = () => {
    tok.text = ''
    const c = at(pos)
    if (c == '<') {
      const n = at(pos + 1)
      if (n == '/') {
        pos += 2
        tok.text = name()
        whitespace(false)
        if (at(pos) == '>') pos++
        else fail("'>' expected")
        tok.kind = 'end'
      } else if (n == '!' && s.startsWith('<![CDATA[', pos)) {
        pos += 9
        tok.text = until(']]>', "']]>' expected")
        tok.kind = 'cdata'
      } else if (n == '!' && s.startsWith('<!--', pos)) {
        pos += 4
        tok.text = until('-->', "'-->' expected")
        tok.kind = 'comment'
      } else if (n == '!') {
        // <!DOCTYPE …>, with the < and > inside it counted.
        pos += 2
        let open = 0
        for (;;) {
          const d = at(pos)
          if (d == '\0') {
            fail("'>' expected")
            break
          }
          pos++
          if (d == '<') open++
          else if (d == '>' && open-- <= 0) break
        }
        tok.kind = 'special'
      } else if (n == '?') {
        pos += 2
        tok.text = name()
        until('?>', "'?>' expected")
        tok.kind = 'pi'
      } else {
        pos++
        tok.text = name()
        if (!tok.text) {
          tok.kind = 'text'
          tok.text = '<'
          return
        }
        whitespace(false)
        if (nameStart(at(pos))) {
          tok.kind = 'open'
          state = 'attr'
          saved = tok.text
          savedEmpty = false
        } else {
          tok.kind = 'start'
          const slash = at(pos) == '/'
          if (slash) pos++
          if (slash && at(pos) == '>') {
            pos++
            state = 'empty'
            saved = ''
            savedEmpty = true
          } else if (at(pos) == '>') pos++
          else fail("'>' expected")
        }
      }
    } else if (blank(c)) {
      tok.text = whitespace(true)
      tok.kind = 'space'
    } else if (c == '\0') tok.kind = 'eof'
    else if (c == '&') tok.text = entity()
    else {
      const i = s.slice(pos).search(/[<&]/)
      const end = i < 0 ? s.length : pos + i
      tok.text = s.slice(pos, end)
      pos = end
      tok.kind = 'text'
    }
  }
  // The next token; white space is one only after text, a comment or an
  // entity.
  const token = () => {
    for (;;) {
      const last = tok.kind
      raw()
      if (tok.kind != 'space' || last == 'text' || last == 'comment' || last == 'entity') break
    }
  }
  // An attribute at pos: its name in text, its value in value.
  const attribute = () => {
    tok.kind = 'attribute'
    tok.value = ''
    tok.text = name()
    if (!tok.text) return fail("'>' expected")
    whitespace(false)
    if (at(pos) != '=') return fail("'=' expected")
    pos++
    whitespace(false)
    const quote = at(pos)
    if (quote == '"' || quote == "'") {
      let space = false
      pos++
      for (;;) {
        const c = at(pos)
        if (c == '\0') {
          fail(`'"' or "'" expected`)
          break
        } else if (c == '&') {
          if (space) tok.value += ' '
          space = false
          tok.value += entity()
          tok.kind = 'attribute'
        } else if (blank(c)) {
          space = true
          pos++
        } else if (c == '/') {
          tok.value += '/'
          pos++
        } else if (c == quote) {
          pos++
          break
        } else {
          if (space) tok.value += ' '
          space = false
          tok.value += c
          pos++
        }
      }
    } else {
      fail(`'"' or "'" expected`)
      while (at(pos) != '>' && at(pos) > ' ') tok.value += s[pos++]
    }
    whitespace(false)
  }
  return {
    tok,
    failed: () => err,
    // Where the parser is, for an error: its line and column.
    where: () => `line ${s.slice(0, pos).split('\n').length}, column ${pos - s.lastIndexOf('\n', pos - 1) - 1}: `,
    next() {
      if (state == 'error') {
        tok.kind = 'error'
        state = 'normal'
        return
      }
      if (state == 'attr') {
        if (at(pos) == '>') {
          tok.kind = 'close'
          pos++
          state = 'normal'
        } else if (at(pos) == '/') {
          pos++
          if (at(pos) == '>') {
            tok.kind = 'close'
            pos++
            state = 'empty'
          } else fail("'>' expected")
        } else attribute()
        return
      }
      if (state == 'empty') {
        state = 'normal'
        tok.kind = 'end'
        if (!savedEmpty) tok.text = saved
        return
      }
      const first = state == 'start'
      state = 'normal'
      token()
      // The <?xml …?> declaration is read past, even when it failed.
      if (first && tok.kind == 'pi' && tok.text == 'xml') token()
    },
  }
}

type Json = Record<string, unknown> | null

function parse(xml: string): Json {
  const t = tokenizer(xml)
  const { tok } = t
  const errors: string[] = []
  const error = (why: string) => errors.push(t.where() + why)
  const node = (): Json => {
    const kind = tok.kind
    if (kind == 'comment' || kind == 'cdata' || kind == 'entity') {
      const text = tok.text
      t.next()
      return { type: kind, text }
    }
    if (kind == 'text' || kind == 'space') {
      const text = tok.text
      t.next()
      return text.replace(/^[ \t\v\r\n\f]+|[ \t\v\r\n\f]+$/g, '') ? { type: 'text', text } : null
    }
    if (kind == 'start' || kind == 'open') {
      const element = { type: 'element', name: tok.text, attributes: {} as Record<string, string>, children: [] as Json[] }
      t.next()
      if (kind == 'open') {
        for (;;) {
          if (tok.kind == 'attribute') {
            element.attributes[tok.text] = tok.value
            t.next()
            continue
          }
          if (tok.kind == 'error') error(t.failed())
          else if (tok.kind != 'close') error("'>' expected")
          t.next()
          break
        }
      }
      for (;;) {
        if (tok.kind == 'end') {
          if (tok.text == element.name) t.next()
          else error(`</${element.name}> expected`)
          break
        }
        if (tok.kind == 'eof') {
          error(`</${element.name}> expected`)
          break
        }
        const child = node()
        if (child) element.children.push(child)
      }
      return element
    }
    if (kind == 'end') error('unexpected ending tag: ' + tok.text)
    else {
      if (kind == 'error') error(t.failed())
      else if (kind == 'attribute' || kind == 'close') error('<some_tag> expected')
      if (kind != 'eof') t.next()
    }
    return null
  }
  let root: Json = null
  for (;;) {
    t.next()
    if (tok.kind == 'start' || tok.kind == 'open') {
      root = node()
      break
    }
    if (tok.kind == 'error') error(t.failed())
    else if (!['comment', 'space', 'special', 'pi'].includes(tok.kind)) {
      error('<some_tag> expected')
      break
    }
  }
  if (errors.length) throw new Error('Failed to parse XML: ' + errors[0])
  return root && { type: 'document', root }
}

export function get(app) {
  return parse(String(app.config.xml ?? ''))
}
