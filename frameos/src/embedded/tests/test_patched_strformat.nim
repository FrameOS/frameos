## The embedded build's std/strformat (patched/strformat.nim, wired here by
## the .nims beside this file) writes what the stock one writes: a string with
## no format of its own as it is, everything else through the stock lines.
## Every expected text below is what Nim 2.2's own module gives (the file
## passes without the .nims too).

import std/[strformat, unittest]

when not declared(fosStrformatPatched):
  {.error: "test_patched_strformat.nims did not patch std/strformat".}

suite "patched std/strformat":
  let name = "frame"
  let empty = ""
  let wide = "Ünïcödé ✓"
  let noUtf8 = "\xff\xfe\xc3"

  test "a string with no format is the string":
    check &"{name}" == "frame"
    check &"a {name} b {empty}c" == "a frame b c"
    check &"{wide}|{noUtf8}|{empty}" == wide & "|" & noUtf8 & "|"
    check fmt"{name=}, {empty=}" == "name=frame, empty="
    check &"{name & wide}" == "frame" & wide
    var twice = name
    check &"{twice}{twice}" == "frameframe"
    # (The value is read, not kept: what is written does not follow it.)
    let written = &"<{twice}>"
    twice.add "!"
    check written == "<frame>"

  test "a string with a format of its own":
    check &"{name:>8}|" == "   frame|"
    check &"{name:<8}|" == "frame   |"
    check &"{name:^9}|" == "  frame  |"
    check &"{name:*^9}|" == "**frame**|"
    check &"{name:.3}|" == "fra|"
    check &"{name:2}|" == "frame|"
    check &"{wide:>12}|" == "   Ünïcödé ✓|"
    check &"{wide:.4}|" == "Ünïc|"
    check &"{noUtf8:>5}|" == "  \xff\xfe\xc3|"
    check &"{empty:>3}|" == "   |"
    check &"{name:s}" == "frame"

  test "what is no string":
    let n = 42
    let f = 3.14159
    check &"{n}" == "42"
    check &"{n:05}" == "00042"
    check &"{n:x}" == "2a"
    check &"{-n:>6}|" == "   -42|"
    check &"{f:.2f}" == "3.14"
    check &"{3.5}" == "3.5"
    check &"{true} {'c'} {cstring(\"z\")}" == "true c z"
    check &"{@[1, 2]}" == "@[1, 2]"
    check &"{(1, \"a\")}" == "(1, \"a\")"
    check &"render #{n} ({name}, fmt={n}): render {n div 2} ms" == "render #42 (frame, fmt=42): render 21 ms"
