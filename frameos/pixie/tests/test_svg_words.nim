import pixie, pixie/fileformats/svg, strutils

# The words an SVG's attributes are written in: each one the reader knows,
# what it does with one it does not, and the transforms, by where a square
# lands. The reader finds a keyword in a list of words (wordIndex), so a
# word that is another's beginning or end must not be taken for it.

proc refusal(markup: string): string =
  ## What reading and drawing `markup` is refused with, "" when it is not.
  try:
    discard newImage(parseSvg(markup))
  except PixieError as e:
    result = e.msg

proc square(attributes: string): string =
  "<svg viewBox=\"0 0 8 8\"><rect width=\"2\" height=\"2\" " & attributes & "/></svg>"

proc inked(markup: string): string =
  ## The pixels a document paints, as rows of '#' and '.'.
  let image = newImage(parseSvg(markup))
  for y in 0 ..< image.height:
    for x in 0 ..< image.width:
      result.add (if image[x, y].a > 127: '#' else: '.')
    result.add '\n'

proc at(x, y: int, w = 2, h = 2): string =
  ## A w by h block of ink at x, y of an 8 by 8 picture.
  for row in 0 ..< 8:
    for column in 0 ..< 8:
      result.add (if column >= x and column < x + w and row >= y and row < y + h: '#' else: '.')
    result.add '\n'

block:
  echo "Testing the keywords of stroke-linecap and stroke-linejoin"
  for cap in ["butt", "round", "square", "inherit"]:
    doAssert refusal(square("stroke=\"black\" stroke-linecap=\"" & cap & "\"")) == "", cap
  for join in ["miter", "round", "bevel", "inherit"]:
    doAssert refusal(square("stroke=\"black\" stroke-linejoin=\"" & join & "\"")) == "", join
  # A word of the other list, a part of a word, two words, a word with
  # space before it, another case: none is a cap or a join.
  for word in ["miter", "bevel", "but", "butts", "roun", "squared", "round square", " round", "Round",
      "inherit butt", "t"]:
    doAssert refusal(square("stroke-linecap=\"" & word & "\"")) == "Invalid stroke-linecap value " & word, word
  for word in ["butt", "square", "mite", "miters", "bevel round", " bevel", "BEVEL", "r"]:
    doAssert refusal(square("stroke-linejoin=\"" & word & "\"")) == "Invalid stroke-linejoin value " & word, word
  # The space after a value is not the value's (the markup's reader drops it).
  doAssert refusal(square("stroke=\"black\" stroke-linecap=\"round \" stroke-linejoin=\"bevel \"")) == ""

block:
  echo "Testing transforms by where a square lands"
  doAssert inked(square("")) == at(0, 0)
  doAssert inked(square("transform=\"translate(3)\"")) == at(3, 0)
  doAssert inked(square("transform=\"translate(3 4)\"")) == at(3, 4)
  doAssert inked(square("transform=\"translate(3,4)\"")) == at(3, 4)
  doAssert inked(square("transform=\"  translate( 3 , 4 )  \"")) == at(3, 4)
  doAssert inked(square("transform=\"scale(2)\"")) == at(0, 0, 4, 4)
  doAssert inked(square("transform=\"scale(2 3)\"")) == at(0, 0, 4, 6)
  doAssert inked(square("transform=\"matrix(1 0 0 1 5 6)\"")) == at(5, 6)
  doAssert inked(square("transform=\"matrix(2,0,0,1,2,3)\"")) == at(2, 3, 4, 2)
  # A quarter turn about a point, and about the origin after a move.
  doAssert inked(square("transform=\"rotate(90 4 4)\"")) == at(6, 0)
  doAssert inked(square("transform=\"translate(8 0) rotate(90)\"")) == at(6, 0)
  # One after another, the first applied last.
  doAssert inked(square("transform=\"translate(2 2) scale(2)\"")) == at(2, 2, 4, 4)
  doAssert inked(square("transform=\"scale(2) translate(2 2)\"")) == at(4, 4, 4, 4)
  for bad in ["skewX(3)", "matrix(1 0 0 1 5)", "matrix(1 0 0 1 5 6 7)", "translat(3)", "translates(3)", "rotate",
      "scale 2", "Scale(2)", "(3)", "matrix translate(3)"]:
    doAssert refusal(square("transform=\"" & bad & "\"")) == "Unsupported SVG transform: " & bad, bad

block:
  echo "Testing the shapes and what is no shape"
  const box = "<svg viewBox=\"0 0 8 8\">"
  doAssert inked(box & "<rect x=\"1\" y=\"2\" width=\"3\" height=\"4\"/></svg>") == at(1, 2, 3, 4)
  doAssert inked(box & "<polygon points=\"1,2 4,2 4,6 1,6\"/></svg>") == at(1, 2, 3, 4)
  doAssert inked(box & "<polygon points=\"1 2 4 2 4 6 1 6\"/></svg>") == at(1, 2, 3, 4)
  doAssert inked(box & "<path d=\"M1 2H4V6H1Z\"/></svg>") == at(1, 2, 3, 4)
  doAssert inked(box & "<line x1=\"0\" y1=\"3\" x2=\"8\" y2=\"3\" stroke=\"black\" stroke-width=\"2\"/></svg>") ==
    at(0, 2, 8, 2)
  doAssert inked(box & "<polyline points=\"0,3 8,3\" stroke=\"black\" stroke-width=\"2\" fill=\"none\"/></svg>") ==
    at(0, 2, 8, 2)
  # Nothing to draw is nothing drawn, not an error: a box of no size, what
  # only describes, what is not shown.
  for nothing in ["<rect width=\"0\" height=\"4\"/>", "<rect width=\"4\" height=\"0\"/>", "<title>t</title>",
      "<desc>d</desc>", "<defs><rect width=\"8\" height=\"8\"/></defs>",
      "<g display=\"none\"><rect width=\"8\" height=\"8\"/></g>"]:
    doAssert inked(box & nothing & "</svg>") == at(0, 0, 0, 0), nothing
  # A circle and an ellipse cover their middle and not the corners of their box.
  for round in ["<circle cx=\"4\" cy=\"4\" r=\"4\"/>", "<ellipse cx=\"4\" cy=\"4\" rx=\"4\" ry=\"3\"/>"]:
    let ink = inked(box & round & "</svg>").splitLines()
    doAssert ink[4][4] == '#' and ink[0][0] == '.' and ink[7][7] == '.', round
  for tag in ["rects", "Rect", "circl", "svgs", "use", "textPath", "pathh", "lin"]:
    doAssert refusal(box & "<" & tag & "/></svg>") == "Unsupported SVG tag: " & tag, tag

block:
  echo "Testing an <image> and its picture"
  # A picture is the caller's to decode and hand over; without one the
  # element is nothing the reader can draw.
  const markup = "<svg viewBox=\"0 0 8 8\"><image x=\"1\" y=\"2\" width=\"3\" height=\"4\" preserveAspectRatio=\"none\"/>" &
    "<image width=\"0\" height=\"4\"/></svg>"
  doAssert refusal(markup) == "Unsupported SVG tag: image"
  let
    root = parseSvgNodes(markup)
    picture = newImage(2, 2)
  picture.fill(rgbx(255, 0, 0, 255))
  for child in root.children:
    child.image = picture
  let image = newImage(parseSvg(root))
  var ink = ""
  for y in 0 ..< 8:
    for x in 0 ..< 8:
      ink.add (if image[x, y] == rgbx(255, 0, 0, 255): '#' else: '.')
    ink.add '\n'
  # The first in its box, the second, a box of no width, nowhere.
  doAssert ink == at(1, 2, 3, 4)

echo "All SVG word tests passed."
