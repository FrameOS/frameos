import algorithm, os, pixie/common, pixie/fileformats/svg, random, strutils

# parseSvgNodes reads markup itself, without std/xmlparser: it must read
# exactly the nodes std/xmlparser reads (parseSvgXml, toSvgNode) and fail
# where std fails, with std's first error and the same line and column. In a
# document without `<text>` it keeps no text (nothing reads it), so there the
# elements are compared; in one with text, every node.

proc dump(node: SvgNode, text: bool): string =
  ## A tree as text: its elements, their attributes sorted (std's table holds
  ## them in hash order, and an element reads them by name), and its text
  ## when `text`.
  if node.tag.len == 0 or node.tag == "&":
    if text:
      result = "[" & node.tag & ":" & node.text.escape & "]"
    return
  result = "<" & node.tag
  for (key, value) in node.attrs.sorted():
    result.add " " & key & "=" & value.escape
  result.add ">"
  for child in node.children:
    result.add child.dump(text)
  result.add "</" & node.tag & ">"

proc read(data: string, std: bool): string =
  let text = "<text" in data or "<tspan" in data
  try:
    if std:
      result = parseSvgXml(data).toSvgNode().dump(text)
    else:
      result = parseSvgNodes(data).dump(text)
  except PixieError as e:
    result = "error: " & e.msg
    if std:
      # "unknown_xml_doc(1, 6) Error: </svg> expected"
      let open = e.msg.rfind("unknown_xml_doc(") + 15
      let comma = e.msg.find(", ", open)
      let close = e.msg.find(") Error: ", comma)
      if open >= 15 and comma > open and close > comma:
        result = "error: Invalid SVG at line " & e.msg[open + 1 ..< comma] &
          ", column " & e.msg[comma + 2 ..< close] & ": " & e.msg[close + 9 .. ^1]

var checked = 0
proc check(data: string) =
  inc checked
  let mine = read(data, false)
  let theirs = read(data, true)
  doAssert mine == theirs, "differs: " & data.escape & "\n  mine " & mine & "\n  std  " & theirs

var corpus = 0
for dir in ["tests/fileformats/svg", "tests/fonts"]:
  for path in walkFiles(dir / "*.svg"):
    inc corpus
    check(readFile(path))
doAssert corpus > 0

const svgOpen = """<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10">"""

for data in [
  # What an app writes.
  svgOpen & """<rect x="0" y="0" width="10" height="10" fill="#090b14"/><g transform="translate(1.50 2.25) scale(0.5)" opacity="0.32"><path d="M0 0L5 5Z"/></g></svg>""",
  """<?xml version="1.0"?>""" & "\n" & svgOpen & "\n  <g>\n    <rect width='3' height=\"4\" />\n  </g>\n</svg>\n",
  # Attribute values: runs of whitespace are one space, a trailing run goes,
  # a leading one stays one space; entities in them.
  svgOpen & "<path d=\"M0 0\n  L5\t5   Z  \"/><path d=\"  M1 1\"/><path d=\" M2 2 \"/></svg>",
  svgOpen & "<g id=\"a &amp; b\r\n &lt;&#x41;&#66;&quot;&apos; &nbsp; &x\"/></svg>",
  svgOpen & "<!-- a -- b --> \n <g><title>Logo  x </title><!--c--><rect/></g></svg>",
  "<!-- before -->\n" & svgOpen & "<g/></svg>",
  """<svg xmlns:xlink="x"><use xlink:href='#a"b' a.b-c="1"/></svg>""",
  svgOpen & """<rect x="1" x="2"/></svg>""",
  "<svg><g ></g><g/><g\n/></svg>",
  svgOpen & "</svg><junk",
  # Text: its white space, entities, CDATA and line ends.
  svgOpen & "<text><tspan>a</tspan> &amp; &nbsp;b</text></svg>",
  svgOpen & "<text x=\"1\">\r\n  one\r  two\n<![CDATA[ <three> ]]>&mdash;&#8212;</text></svg>",
  "<!DOCTYPE svg [<!ENTITY a 'b'>]>" & svgOpen & "<text>&a;</text></svg>",
  # What std refuses, and where.
  svgOpen & "<rect x=1/></svg>",
  svgOpen & "<rect x/></svg>",
  svgOpen & "<g></h></svg>",
  svgOpen & "<g>",
  "text" & svgOpen & "</svg>",
  svgOpen & "<rect x=\"1\"",
  svgOpen & "< g/></svg>",
  svgOpen & "\n<g>\r\n<text>& b</text></g></svg>",
  "<?xml version=\"1.0\"",
  svgOpen & "<g/ ></svg>",
  svgOpen & "<![CDATA[x",
  svgOpen & "a\0b</svg>",
  "",
]:
  check(data)

# Markup made of the pieces above in random order: every way the two could
# part.
const pieces = [
  "<svg>", "</svg>", "<g>", "</g>", "<text>", "</text>", "<tspan>", "</tspan>",
  "<rect x='1' y=\"2\"/>", "<path d=\"M0 0\n L1 1\"/>", "<g id=\"a&amp;b\">",
  "<", ">", "/", "=", "'", "\"", " ", "\n", "\r", "\t", "&", ";", "amp", "lt",
  "#", "x", "4", "a", "b", "!", "?", "--", "<!--", "-->", "<![CDATA[", "]]>",
  "<?xml", "?>", "<!DOCTYPE", "&nbsp;", "&#10;", "é", "\0",
]
var rng = initRand(1)
for i in 0 ..< 30_000:
  var data = if rng.rand(1.0) < 0.6: "<svg>" else: ""
  for j in 0 ..< rng.rand(1 .. 30):
    data.add pieces[rng.rand(pieces.high)]
  if data.startsWith("<svg>") and rng.rand(1.0) < 0.7:
    data.add "</svg>"
  check(data)

echo "test_svg_xml: ", checked, " documents (", corpus, " corpus files) read as std reads them"
