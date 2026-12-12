import { get } from './app'

// The expected trees and errors are what the built-in Nim app (std/xmlparser)
// gave for the same XML; 60,000 fuzzed documents were compared when it was
// retired.
const xml = (text: string) => get(makeApp({ config: { xml: text } }))
const element = (name: string, attributes = {}, children: unknown[] = []) => ({
  type: 'element',
  name,
  attributes,
  children,
})
const text = (value: string) => ({ type: 'text', text: value })

describe('xmlToJson', () => {
  it('turns elements, attributes and text into a tree', () => {
    expect(xml("<root id='1'><child>Hello</child></root>")).toEqual({
      type: 'document',
      root: element('root', { id: '1' }, [element('child', {}, [text('Hello')])]),
    })
  })

  it('reads an xkcd image fragment', () => {
    const doc = xml('<img src="https://imgs.xkcd.com/comics/plate_flip.png" title="It\'s great" alt="It\'s great" />')
    expect(doc.root).toEqual(
      element('img', { src: 'https://imgs.xkcd.com/comics/plate_flip.png', title: "It's great", alt: "It's great" })
    )
  })

  it('skips the declaration, a doctype and comments before the root', () => {
    expect(xml("<?xml version='1.0'?><!DOCTYPE a><!-- c --><a>1</a>").root).toEqual(element('a', {}, [text('1')]))
  })

  it('leaves out white space alone and cuts text where an entity or a run of white space starts', () => {
    expect(xml('<a>\n  <b> \n </b>\n  a &amp; b</a>').root.children).toEqual([
      element('b'),
      text('a '),
      text('&'),
      text('b'),
    ])
  })

  it('knows the five entities and character references, and keeps the name of any other', () => {
    expect(xml('<a>&lt;&gt;&quot;&apos;&#65;&#x42;&nbsp;</a>').root.children).toEqual([
      text('<'),
      text('>'),
      text('"'),
      text("'"),
      text('A'),
      text('B'),
      { type: 'entity', text: 'nbsp' },
    ])
  })

  it('keeps CDATA and comments inside the root', () => {
    expect(xml('<a><![CDATA[x < y]]><!-- note --></a>').root.children).toEqual([
      { type: 'cdata', text: 'x < y' },
      { type: 'comment', text: ' note ' },
    ])
  })

  it('folds white space in an attribute value and reads its entities', () => {
    expect(xml('<a x="a\r\n  b\tc &amp; d"/>').root.attributes).toEqual({ x: 'a b c & d' })
  })

  it('fails on XML that is not well formed, saying where', () => {
    expect(() => xml('<root>')).toThrow('Failed to parse XML: line 1, column 6: </root> expected')
    expect(() => xml('<a>\n<b></a>')).toThrow('Failed to parse XML: line 2, column 7: </b> expected')
    expect(() => xml('<a x=1/>')).toThrow(`Failed to parse XML: line 1, column 7: '"' or "'" expected`)
    expect(() => xml('<a>& b</a>')).toThrow("Failed to parse XML: line 1, column 4: ';' expected")
    expect(() => xml('text')).toThrow('Failed to parse XML: line 1, column 4: <some_tag> expected')
  })
})
