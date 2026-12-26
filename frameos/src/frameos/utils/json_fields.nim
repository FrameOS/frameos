## A JSON object read and written a field at a time, each field one call.
##
## Written out where it is used, `node{"key"}.getStr()` is two calls with
## their error checks and a node of its own, which the proc then lets go at
## every one of its exits, and `%*{"a": x, "b": y}` is a `%`, a check and a
## temporary a field, put in an array that a last `%` walks. On an ESP32 that
## is 60 to 80 bytes of flash a field read and about 55 a field written,
## against 20 for a call (docs/esp32-image-size.md, "app_runtime, written
## shorter"). What a reader gives and what a writer makes are std/json's own.

import std/[json, macros]

proc strAt*(node: JsonNode, key: string, default = ""): string {.noinline.} =
  ## `node{key}.getStr(default)`.
  node{key}.getStr(default)

proc intAt*(node: JsonNode, key: string, default = 0): int {.noinline.} =
  ## `node{key}.getInt(default)`.
  node{key}.getInt(default)

proc flagAt*(node: JsonNode, key: string): bool {.noinline.} =
  ## `node{key}.getBool()`.
  node{key}.getBool(false)

proc numAt*(node: JsonNode, key: string, default = 0.0): float {.noinline.} =
  ## `node{key}.getFloat(default)`.
  node{key}.getFloat(default)

proc put*(node: JsonNode, key: string, value: JsonNode) {.noinline.} =
  ## `node[key] = value`.
  node[key] = value

proc put*(node: JsonNode, key: string, value: string) {.noinline.} =
  ## `node[key] = %value`, and so the three below.
  node[key] = %value

proc put*(node: JsonNode, key: string, value: int) {.noinline.} =
  node[key] = %value

proc put*(node: JsonNode, key: string, value: bool) {.noinline.} =
  node[key] = %value

proc put*(node: JsonNode, key: string, value: float) {.noinline.} =
  node[key] = %value

macro objectOf*(pairs: untyped): JsonNode =
  ## `%*{"a": x, "b": y}`, its fields put one at a time in the order written:
  ## `objectOf({"a": x, "b": y})`. A value is a string, a whole number, a bool,
  ## a float or a node; an object or a list written out inside is `%*`'s.
  pairs.expectKind nnkTableConstr
  let node = genSym(nskLet, "node")
  result = newStmtList(newLetStmt(node, newCall(bindSym"newJObject")))
  for pair in pairs:
    pair.expectKind nnkExprColonExpr
    let value =
      case pair[1].kind
      of nnkTableConstr: newCall(bindSym"objectOf", pair[1])
      of nnkBracket, nnkCurly, nnkNilLit: newCall(bindSym"%*", pair[1])
      else: pair[1]
    result.add newCall(bindSym"put", node, pair[0], value)
  result.add node
