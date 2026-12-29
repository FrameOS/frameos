#!/usr/bin/env python3
"""Drop the error checks Nim writes after calls that cannot raise.

Under `--exceptions:goto` (and without `--panics:on`, which the firmware keeps
off so that a Defect fails a node, not the frame) Nim follows every call to a
proc that is not a magic, not importc and not known never to raise with

    if (NIM_UNLIKELY(*nimErr_)) goto LA1_;

The compiler marks a proc "never raises" only in a few cases: a hook it lifted
whose body calls nothing that may raise. A type that contains itself is not one
(JsonNode's destroy calls JsonNode's destroy, which is not finished when the
question is asked), and neither is any proc of ours, however small. So the
image held a check after 2,606 calls of JsonNode's destroy, 404 of pixie's
Image's, 32 of NodeId's `==`, about 7,900 in all (2026-11-24,
docs/esp32-image-size.md).

This pass asks the question again over the whole program, on the C Nim wrote:
a function is *clean* when nothing it can reach sets the error flag. The flag
is set by `raiseExceptionAux` alone (every `raise`, every failed index,
overflow, range or field check goes there), so a function is dirty when

  - it calls a dirty function,
  - it calls a function the nimcache does not define, other than the C
    library's memory, string and math functions (QuickJS, ESP-IDF and our own
    C can call back into Nim), or
  - it makes an indirect call (a closure, a proc variable, a proc field such
    as a stream's `readDataImpl`, a destructor through a type's RTTI; a field
    call is indirect whatever its name, so a field called `log` is never
    taken for the C library's), or
  - its body differs from another definition of the same name.

and everything else is clean. Four functions of system's ORC are clean though
their bodies name `raiseOverflow`, on a branch that cannot be taken: the ref
count is lowered by 16 only when it is 16 or more (`nimDecRefIsLast`,
`nimDecRefIsLastDyn`), `unregisterCycle` is only called for a cell with a
root index (so the index and the root count are at least 1), and
`nimRawDispose` aligns an 8-byte header to a type's alignment.

So is making an object and taking a reference to one:

  - The allocator (src/embedded/patched_malloc.nim) never raises. What it
    calls is C of the firmware that calls nothing of Nim's
    (frameos_nim_glue.c: the PSRAM-first malloc, the emergency reserve, and
    `fos_nim_fatal_oom`, which jumps out of the render or returns), and
    where memory is gone for good it ends in `raiseOutOfMem`, which does not
    come back: its last statement is `exit`, and this pass stops the build
    when it is not. A function that never returns leaves no flag for its
    caller's check to find.
  - `nimIncRef` and `nimIncRefCyclic` add 16 to a ref count, with Nim's
    overflow check: a count that overflows 31 bits is 2^27 references to one
    object, 512 MB of pointers on a board with 32 MB of memory at most.
  - `nimNewObj` and `nimNewObjUninit` add the 8-byte header to a size and
    check the sum and the alignment for overflow and range. Every call of
    them in the generated C passes `sizeof(T)` and `NIM_ALIGNOF(T)` of a
    type, constants when compiling; this pass stops the build on a call that
    passes anything else. (The seq and string makers are not in this list:
    their sizes are a caller's numbers, and a `newSeq` of 2^30 elements does
    raise.)

Three more promises, each with what holds it:

  - Joining strings adds the lengths of strings that are in memory, so a sum
    is far from 2^31. `rawNewString` and `prepareAdd` are clean only at a
    call whose size is such a sum (`a.len + b.len + 3`, as the compiler
    writes for `&` and `add`); with a caller's number (`newStringOfCap(n)`,
    `setLen`) they can raise and the check stays.
  - A destructor called through a type's RTTI (`nimDestroyAndDispose`) is one
    of those in the type tables of this same C. When every one of them is
    clean, so is the call.
  - Letting go of a ref that may be in a cycle lowers a count that is 16 or
    more, and may run the cycle collector: the destructors and traces of the
    type tables, and sums over the objects in memory. Clean on the same
    condition. When a type's destructor may raise, the pass says which and
    both promises are off for that build.

Four procs of the library, called everywhere, whose checks cannot fail:

  - `hash(string)`: murmur over a whole string, every index below its length.
    (The overload for a part of one takes a caller's numbers and may raise.)
  - `addInt` of std/private/digitsutils, which `$` of a number is: at most 20
    digits, written into a buffer of 24 and added to a string in memory.
  - `getMonoTime`: the seconds since the boot times 10^9 pass 2^63 in 292
    years.
  - `newJObject`: a table made for two entries, a constant.

What the flag can be at each place is worked out over the function's own
control flow (`Flow`): its blocks, loops, switches and gotos are read, and
every statement is given what the flag may be there: clear, or perhaps set.
A function starts with it clear, a call that is not clean may set it (Nim
writes no check after an importc or a compiler proc), a check passed leaves
it clear, `*nimErr_ = NIM_FALSE` clears it, a label takes what every goto to
it brings. A check goes where the flag can only be clear. A function the
reader cannot follow is left as Nim wrote it.

The other way round, a check where the flag can only be set is its jump: after
a call of a function that always raises (found from the C, `always_raising`:
`failedAssertAt`, pixie's `failPixie`), and on the paths that come from one.

Nim runs a `finally`, and the destructors at the end of a scope are one, as

    oldNimErrFin1_ = *nimErr_; *nimErr_ = NIM_FALSE;
    ...
    *nimErr_ = oldNimErrFin1_;

The three go where they do nothing: where the flag is clear before and after,
and where nothing in between looks at the flag or sets it (only clean calls
that themselves read no flag, and no jump out).

So no check that could ever be taken goes, and nothing a Defect does changes:
every bounds, overflow and range check still runs and still raises. The check
after an importc call (QuickJS, which calls back into Nim) stays, so a flag a
Defect left set on its way out through C is seen where it was. (Only inside a
function entered with such a flag, which runs on to its first live check.)

Usage: drop_nim_dead_checks.py <nimcache dir>   (build_nim.sh runs it)
"""

from __future__ import annotations

import re
import sys
from collections import Counter, defaultdict
from pathlib import Path

DEF_MACRO = re.compile(
    r"^(?:static |extern |N_LIB_PRIVATE |N_LIB_EXPORT )*"
    r"(?:N_INLINE|N_NIMCALL|N_CDECL|N_NOINLINE|N_NOCONV|N_CLOSURE|N_SAFECALL|N_STDCALL|N_FASTCALL|N_SYSCALL)"
    r"\((?:.*?), ([A-Za-z_]\w*)\)\((?:.*)\) \{$"
)
# A definition Nim writes without its macros (a proc with `codegenDecl`).
DEF_PLAIN = re.compile(
    r"^(?!typedef|struct|union|if|for|while|switch|else|do)"
    r"(?:[A-Za-z_][\w\s\*\(\)]*?[\s\*])([A-Za-z_]\w*)\(([^;{}()]*)\) \{$"
)
# What such a definition may start with: an attribute and its arguments, the
# strings of `optimize("O2", ...)` among them ({.hotLoop.}: a proc so marked
# was no definition to this pass until 2026-12-26, so the packers, dithers
# and color fits kept every check, and so did their callers after calling
# them).
ATTRIBUTE = re.compile(r'__attribute__\(\((?:[^()"]|"[^"]*"|\((?:[^()"]|"[^"]*")*\))*\)\)\s*')
CALL = re.compile(r"\b([A-Za-z_]\w*)\s*\(")
STRING = re.compile(r'"(?:[^"\\]|\\.)*"')
INDIRECT = re.compile(r"ClP_0|destructor|traceImpl|(?:->|\.)\s*[A-Za-z_]\w*\s*\(|\(\s*\*\s*[\w\.\[\]>-]+\s*\)\s*\(|\(\s*\(\s*tyProc_\w+\s*\)")

# Not calls: keywords and Nim's macros. (Never a prefix a proc can have: until
# 2026-12-29 every name that starts with `ty` was taken for one of Nim's types,
# so a call of `typeset` or `typedJson` was none, and the checks after their
# callers went though both can raise. No type stands before a `(`.)
MACRO = re.compile(r"(?:NIM|N)_[A-Z][A-Z0-9_]*$")
NOT_CALLS = {
    "if", "while", "for", "switch", "return", "sizeof", "case", "defined", "offsetof",
    "__attribute__", "always_inline", "IL64",
}
# C functions that cannot run Nim code.
CLEAN_EXTERN = {
    "memcpy", "memset", "memmove", "memcmp", "memchr", "strlen", "strcmp", "strncmp",
    "free", "malloc", "calloc", "realloc", "nimErrorFlag",
    # The allocator's C (frameos_nim_glue.c; the docstring).
    "fos_nim_heap_malloc", "fos_nim_heap_calloc", "fos_nim_heap_realloc",
    "fos_nim_release_emergency_reserve", "fos_nim_fatal_oom",
    "esp_log_timestamp",  # the render deadline's clock (run_budget.nim)
    "nimAddInt", "nimSubInt", "nimMulInt", "nimAddInt64", "nimSubInt64", "nimMulInt64",
    "nimModInt", "nimModInt64", "nimDivInt", "nimDivInt64",
    "__builtin_expect", "__builtin_unreachable",
    "__builtin_sadd_overflow", "__builtin_ssub_overflow", "__builtin_smul_overflow",
    "__builtin_saddl_overflow", "__builtin_ssubl_overflow", "__builtin_smull_overflow",
    "__builtin_saddll_overflow", "__builtin_ssubll_overflow", "__builtin_smulll_overflow",
    "roundf", "round", "ceilf", "ceil", "floorf", "floor", "truncf", "trunc", "fabsf", "fabs",
    "sqrtf", "sqrt", "fmodf", "fmod", "powf", "pow", "expf", "exp", "logf", "log",
    "sinf", "sin", "cosf", "cos", "tanf", "tan", "asinf", "acosf", "atanf", "atan2f", "atan2",
    "hypotf", "lroundf", "llroundf", "isnan", "isinf", "signbit",
    # The C library's files, clocks and locks, and C of ours that calls nothing.
    "fopen", "fclose", "fread", "fwrite", "fflush", "fseek", "ftell", "fseeko", "ftello",
    "ferror", "feof", "clearerr", "fgets", "fputs", "fputc", "fgetc", "ungetc", "setvbuf",
    "S_ISDIR", "S_ISREG", "S_ISLNK", "stat", "lstat", "fstat", "access", "unlink", "remove", "rename", "mkdir", "rmdir",
    "opendir", "readdir", "closedir", "strerror", "getenv", "clock_gettime",
    "pthread_mutex_lock", "pthread_mutex_unlock", "exit",
    "fos_psram_largest_free_block", "fos_psram_free_bytes", "fos_netguard_url_origin",
    "esp_rom_crc32_le",
    # Numbers and text: fos_strtod.c, fos_printf.c and QuickJS's dtoa.c.
    "strtod", "snprintf", "js_dtoa", "js_atod",
    # QuickJS: inlines and macros of quickjs.h that only build or read a
    # value, and three getters of a field.
    "JS_MKVAL", "JS_MKPTR", "JS_VALUE_GET_TAG", "JS_VALUE_GET_NORM_TAG", "JS_VALUE_GET_INT",
    "JS_VALUE_GET_BOOL", "JS_VALUE_GET_FLOAT64", "JS_VALUE_GET_PTR", "JS_NewBool", "JS_NewInt32",
    "JS_NewInt64", "JS_NewUint32", "JS_NewFloat64", "__JS_NewFloat64", "JS_NewCatchOffset",
    "JS_IsNumber", "JS_IsBool", "JS_IsNull", "JS_IsUndefined", "JS_IsException",
    "JS_IsUninitialized", "JS_IsString", "JS_IsSymbol", "JS_IsObject", "JS_DupValue",
    "JS_DupValueRT", "JS_GetContextOpaque", "JS_GetRuntimeOpaque", "JS_GetRuntime",
}
# Clean, though they name a raise: see the docstring.
CLEAN_OVERRIDE = (
    "nimDecRefIsLast", "nimDecRefIsLastDyn", "unregisterCycle", "nimRawDispose",
    "nimIncRef", "nimIncRefCyclic", "nimNewObj", "nimNewObjUninit", "raiseOutOfMem",
    "appendString", "appendChar", "nimAddCharV1", "nimAsgnStrV2", "cstrToNimstr",
    "nimPrepareStrMutationImpl",
)
# Clean where the size, the last argument, is a sum of strings' lengths.
SIZED_BY_STRINGS = ("rawNewString", "prepareAdd")
LENGTH = re.compile(r"^\(*(?:\d+|\(\(NI\)\s*\d+\)|[^+]*[.>]len)\)*$")
# Clean while every destructor and trace in the type tables is.
BY_TYPE_TABLES = (
    "nimDecRefIsLastCyclicDyn", "nimDecRefIsLastCyclicStatic", "rememberCycle",
    "nimTraceRef", "nimTraceRefDyn",
)
DESTROYS_BY_TYPE = "nimDestroyAndDispose"
# Clean, by module and, where there are overloads that are not, by argument
# (the docstring).
CLEAN_DEFINITIONS = [re.compile(pattern) for pattern in (
    r"\bhash__pureZhashes_u\d+\)\(NimStringV2 \w+\) \{$",
    r"\baddInt__stdZprivateZdigitsutils_u\d+\)\(",
    r"\bgetMonoTime__stdZmonotimes_u\d+\)\(void\) \{$",
    r"\bnewJObject__patchedZjson_u\d+\)\(void\) \{$",
)]
TABLE_ENTRY = re.compile(r"\b(?:destructor|traceImpl) = \(void\*\)\s*(\w+)")
# Clean only while every call passes a type's size (the docstring).
SIZED_BY_TYPE = ("nimNewObj", "nimNewObjUninit")
NEVER_RETURNS = "raiseOutOfMem"


def definition(line: str) -> str | None:
    m = DEF_MACRO.match(line)
    if m:
        return m.group(1)
    m = DEF_PLAIN.match(ATTRIBUTE.sub("", line) if "__attribute__" in line else line)
    return m.group(1) if m else None


def sized_by_strings(text: str, at: int) -> bool:
    """Whether the call whose `(` is at `at` ends in a sum of strings' lengths."""
    depth, start = 0, at + 1
    for i in range(at, len(text)):
        c = text[i]
        depth += (c in "([{") - (c in ")]}")
        if c == "," and depth == 1:
            start = i + 1
        elif depth == 0:
            return all(LENGTH.match(term.strip()) for term in text[start:i].split(" + "))
    return False


def calls_in(line: str) -> list[str]:
    text = STRING.sub('""', line)
    return [
        m.group(1) for m in CALL.finditer(text)
        if m.group(1) not in NOT_CALLS and not MACRO.match(m.group(1))
        and not (m.group(1) in SIZED_BY_STRINGS and sized_by_strings(text, m.end() - 1))
    ]


def is_one_of(name: str, procs: tuple[str, ...]) -> bool:
    return any(name == o or name.startswith(o + "__") for o in procs)


def overridden(name: str) -> bool:
    return is_one_of(name, CLEAN_OVERRIDE)


def functions(sources: dict[Path, list[str]]):
    """Each definition: (file, name, first body line index, end line index)."""
    for path, lines in sources.items():
        i = 0
        while i < len(lines):
            name = definition(lines[i])
            if name:
                depth, j = 0, i
                while j < len(lines):
                    text = STRING.sub('""', lines[j])
                    depth += text.count("{") - text.count("}")
                    if depth <= 0 and j > i:
                        break
                    j += 1
                yield path, name, i + 1, j
                i = j
            i += 1


def clean_functions(sources: dict[Path, list[str]]) -> set[str]:
    return clean_and_raising(sources)[0]


def clean_and_raising(sources: dict[Path, list[str]]) -> tuple[set[str], list[str]]:
    """The clean functions, and the types' destructors and traces that are not."""
    tables = {
        name for lines in sources.values() for line in lines for name in TABLE_ENTRY.findall(line)
    } - {"NIM_NIL"}
    # As if every one were clean: those that are not then are so by themselves,
    # and when there is none the promise holds for all of them.
    clean = reach_no_raise(sources, True)
    raising = sorted(tables - clean)
    return (reach_no_raise(sources, False) if raising else clean), raising


def reach_no_raise(sources: dict[Path, list[str]], types_clean: bool) -> set[str]:
    promised = CLEAN_OVERRIDE + (BY_TYPE_TABLES if types_clean else ()) + tuple(
        name for path, name, start, _ in functions(sources)
        if any(pattern.search(sources[path][start - 1]) for pattern in CLEAN_DEFINITIONS))
    bodies: dict[str, list[str]] = {}
    shapes: dict[str, list[str]] = {}
    dirty: set[str] = set()
    for path, name, start, end in functions(sources):
        body = sources[path][start:end]
        # Copies of an inline proc differ only in their temporaries' names.
        shape = [re.sub(r"TM__\w+?_\d+", "TM", line) for line in body]
        if name not in bodies:
            bodies[name], shapes[name] = body, shape
        elif shapes[name] != shape:
            dirty.add(name)
    callees: dict[str, set[str]] = {}
    for name, body in bodies.items():
        if is_one_of(name, promised):
            callees[name] = set()
            dirty.discard(name)
            continue
        found: set[str] = set()
        by_type = types_clean and is_one_of(name, (DESTROYS_BY_TYPE,))
        for line in body:
            text = STRING.sub('""', line)
            if by_type and ".destructor" in text:
                continue
            if INDIRECT.search(text) or re.search(r"nimInErrorMode__\w*\s*(\+=|=[^=])", text):
                dirty.add(name)
            found.update(calls_in(line))
        callees[name] = found
        if any(c not in bodies and c not in CLEAN_EXTERN for c in found):
            dirty.add(name)
    callers: dict[str, set[str]] = defaultdict(set)
    for name, found in callees.items():
        for c in found:
            callers[c].add(name)
    work = list(dirty)
    while work:
        for caller in callers.get(work.pop(), ()):
            if caller not in dirty and not is_one_of(caller, promised):
                dirty.add(caller)
                work.append(caller)
    return set(bodies) - dirty


def assumptions_broken(sources: dict[Path, list[str]]) -> list[str]:
    """What the overrides of the allocation path rely on and the C does not show."""
    broken = []
    sized = re.compile(r"\b(%s)\(\s*(?!sizeof\()" % "|".join(SIZED_BY_TYPE))
    for path, lines in sources.items():
        for number, line in enumerate(lines, 1):
            # (Nim's definition and prototypes write the name as `, nimNewObj)(`.)
            if sized.search(STRING.sub('""', line)):
                broken.append(f"{path.name}:{number}: a nimNewObj whose size is not a type's: {line.strip()[:120]}")
    for path, name, start, end in functions(sources):
        if name == NEVER_RETURNS or name.startswith(NEVER_RETURNS + "__"):
            body = [line.strip() for line in sources[path][start:end] if line.strip() not in ("", "}")]
            if not body or not re.match(r"^exit\(.*\);$", body[-1]):
                broken.append(f"{path.name}: {name} does not end in exit()")
    return broken


TOKEN = re.compile(r'"(?:[^"\\\n]|\\.)*"|\'(?:[^\'\\\n]|\\.)*\'|//[^\n]*|/\*.*?\*/|[A-Za-z_]\w*|\s+|.', re.S)
ERROR = re.compile(r"\(\s*NIM_UNLIKELY\(\*nimErr_\)\s*\)$")
CLEARED = "*nimErr_ = NIM_FALSE;"
SAVED = re.compile(r"(oldNimErrFin\w+) = \*nimErr_;$")
RESTORED = re.compile(r"\*nimErr_ = (oldNimErrFin\w+);$")
FLAG_FOUND = re.compile(r"(?:NIM_BOOL\s*\* ?nimErr_|nimErr_ = nimErrorFlag\(\));$")
UNREACHED, CLEAR, SET, MAYBE_SET = -1, 0, 1, 2
RAISED = re.compile(r"\s*nimInErrorMode__\w+ (?:\+= \(\(NI\)1\)|= \(\(NU32\)1\));$")


def either(a: int, b: int) -> int:
    """The flag where two paths meet."""
    return max(a, b) if a == b or min(a, b) == UNREACHED else MAYBE_SET


class Unreadable(Exception):
    pass


class Statement:
    """`kind`, where it stands in the text, its condition's place, its parts."""

    def __init__(self, kind, start, end, condition=None, parts=(), label=""):
        self.kind, self.start, self.end = kind, start, end
        self.condition, self.parts, self.label = condition, list(parts), label

    def walk(self):
        yield self
        for part in self.parts:
            yield from part.walk()


class Reader:
    """The body of a function of Nim's C as statements."""

    def __init__(self, text: str):
        self.tokens = [
            (m.group(), m.start(), m.end()) for m in TOKEN.finditer(text)
            if not m.group().isspace() and not m.group().startswith(("//", "/*"))
        ]
        self.at = 0

    def word(self, ahead: int = 0) -> str:
        at = self.at + ahead
        return self.tokens[at][0] if at < len(self.tokens) else ""

    def end(self) -> int:
        return self.tokens[self.at - 1][2]

    def expect(self, word: str) -> None:
        if self.word() != word:
            raise Unreadable(f"{self.word()!r} where {word!r} should be")
        self.at += 1

    def in_parentheses(self) -> tuple[int, int]:
        start, depth = self.tokens[self.at][1] if self.word() else 0, 0
        if self.word() != "(":
            raise Unreadable("no (")
        while self.at < len(self.tokens):
            depth += (self.word() == "(") - (self.word() == ")")
            self.at += 1
            if depth == 0:
                return start, self.end()
        raise Unreadable("( never closed")

    def statements(self, until: str) -> list[Statement]:
        found = []
        while self.word() != until:
            if self.word() in ("", "}"):
                raise Unreadable("unbalanced {}")
            found.append(self.statement())
        return found

    def statement(self) -> Statement:
        word = self.word()
        if not word:
            raise Unreadable("a statement is missing")
        start = self.tokens[self.at][1]
        if word == "{":
            self.at += 1
            parts = self.statements("}")
            self.at += 1
            return Statement("block", start, self.end(), parts=parts)
        if word in ("if", "while", "for", "switch"):
            self.at += 1
            condition = self.in_parentheses()
            parts = [self.statement()]
            if word == "if" and self.word() == "else":
                self.at += 1
                parts.append(self.statement())
            return Statement(word, start, self.end(), condition, parts)
        if word == "do":
            self.at += 1
            parts = [self.statement()]
            self.expect("while")
            condition = self.in_parentheses()
            self.expect(";")
            return Statement("do", start, self.end(), condition, parts)
        if word in ("case", "default"):
            while self.word() != ":":
                if self.word() in ("", "{", "}", ";"):
                    raise Unreadable("a case without :")
                self.at += 1
            self.at += 1
            return Statement("case", start, self.end())
        if re.match(r"[A-Za-z_]\w*$", word) and self.word(1) == ":":
            self.at += 2
            return Statement("label", start, self.end(), label=word)
        if word == "goto":
            label = self.word(1)
            self.at += 2
            self.expect(";")
            return Statement("goto", start, self.end(), label=label)
        if word in ("break", "continue"):
            self.at += 1
            self.expect(";")
            return Statement(word, start, self.end())
        if word in ("#", "else"):
            raise Unreadable(f"a statement that starts with {word}")
        depth = 0
        while self.at < len(self.tokens):
            token = self.word()
            depth += (token in ("(", "[", "{")) - (token in (")", "]", "}"))
            if depth < 0:
                break
            self.at += 1
            if token == ";" and depth == 0:
                return Statement("return" if word == "return" else "plain", start, self.end())
        raise Unreadable("a statement without its end")


class Flow:
    """What the error flag may be at each statement that looks at it."""

    def __init__(self, text: str, fine, raises=frozenset()):
        self.text, self.fine, self.raises = text, fine, raises
        self.body = Statement("block", 0, len(text), parts=Reader(text).statements(""))
        self.labels: dict[str, int] = {}
        self.saved: dict[str, int] = {}
        self.flag: dict[int, int] = {}
        self.breaks: list[int] = []
        self.loops: list[str] = []
        self.switches: list[int] = []
        self.changed = True
        while self.changed:
            self.changed = False
            self.end = self.run(self.body, CLEAR)

    def always_raises(self) -> bool:
        """Every way out leaves the flag set."""
        return either(self.end, self.saved.get("return", UNREACHED)) == SET

    def source(self, s: Statement) -> str:
        return self.text[s.start:s.end]

    def condition(self, s: Statement) -> str:
        return self.text[s.condition[0]:s.condition[1]]

    def is_check(self, s: Statement) -> bool:
        return s.kind == "if" and bool(ERROR.match(self.condition(s)))

    def join(self, known: dict, key, flag: int) -> None:
        before = known.get(key, UNREACHED)
        if either(before, flag) != before:
            known[key] = either(before, flag)
            self.changed = True

    def after(self, text: str, flag: int) -> int:
        if flag == UNREACHED or self.fine(text):
            return flag
        # (A call behind a && or a ? may not be made.)
        certain = not any(c in STRING.sub("", text) for c in ("&&", "||", "?"))
        return SET if certain and any(c in self.raises for c in calls_in(text)) else MAYBE_SET

    def run(self, s: Statement, flag: int) -> int:
        """The flag after `s` when it is `flag` before."""
        if s.kind == "block":
            for part in s.parts:
                flag = self.run(part, flag)
            return flag
        if s.kind == "label":
            return either(flag, self.labels.get(s.label, UNREACHED))
        if s.kind == "goto":
            self.join(self.labels, s.label, flag)
            return UNREACHED
        if s.kind == "break":
            self.breaks[-1] = either(self.breaks[-1], flag)
            return UNREACHED
        if s.kind == "continue":
            self.join(self.labels, self.loops[-1], flag)
            return UNREACHED
        if s.kind == "case":
            return either(flag, self.switches[-1])
        if s.kind == "if":
            if self.is_check(s):
                self.join(self.flag, s.start, flag)
                taken = SET if flag >= SET else UNREACHED
                passed = CLEAR if flag in (CLEAR, MAYBE_SET) else UNREACHED
            else:
                taken = passed = self.after(self.condition(s), flag)
            taken = self.run(s.parts[0], taken)
            return either(taken, self.run(s.parts[1], passed) if len(s.parts) > 1 else passed)
        if s.kind in ("while", "for", "do"):
            head = f"loop at {s.start}"
            flag = self.after(self.condition(s), either(flag, self.labels.get(head, UNREACHED)))
            self.breaks.append(UNREACHED)
            self.loops.append(head)
            around = self.after(self.condition(s), self.run(s.parts[0], flag))
            self.loops.pop()
            self.join(self.labels, head, around)
            return either(either(flag, around), self.breaks.pop())
        if s.kind == "switch":
            flag = self.after(self.condition(s), flag)
            self.switches.append(flag)
            self.breaks.append(UNREACHED)
            end = self.run(s.parts[0], UNREACHED)
            self.switches.pop()
            return either(either(flag, end), self.breaks.pop())
        text = self.source(s)
        if s.kind == "return":
            self.join(self.saved, "return", self.after(text, flag))
            return UNREACHED
        if RAISED.match(text):
            return flag if flag == UNREACHED else SET
        if "nimErr_" in text or "oldNimErrFin" in text:
            saved, restored = SAVED.match(text), RESTORED.match(text)
            if text == CLEARED or saved or restored:
                self.join(self.flag, s.start, flag)
                if flag == UNREACHED:
                    return flag
                if saved:
                    self.join(self.saved, saved.group(1), flag)
                    return flag
                return self.saved.get(restored.group(1), MAYBE_SET) if restored else CLEAR
            if not FLAG_FOUND.match(text) and not re.match(r"NIM_BOOL oldNimErrFin\w+;$", text):
                return flag if flag == UNREACHED else MAYBE_SET
        return self.after(text, flag)


class Dead:
    """What of one function's text does nothing: `cuts`, by where each starts."""

    def __init__(self, flow: Flow):
        self.flow = flow
        self.cuts: dict[int, int] = {}
        self.checks: list[Statement] = []
        everything = list(flow.body.walk())
        self.gotos: dict[str, list[int]] = defaultdict(list)
        for s in everything:
            if s.kind == "goto":
                self.gotos[s.label].append(s.start)
        # The innermost first: a check inside one that goes, goes with it.
        for s in reversed(everything):
            if flow.is_check(s) and len(s.parts) == 1 and flow.flag.get(s.start) == CLEAR and self.own_labels(s):
                self.cut(s)
                self.checks.append(s)
        self.jumps = [
            s for s in everything
            if flow.is_check(s) and len(s.parts) == 1 and flow.flag.get(s.start) == SET and not self.is_cut(s.start)
        ]
        for s in self.jumps:
            self.cuts[s.start] = s.parts[0].start

    def cut(self, s: Statement) -> None:
        self.cuts[s.start] = s.end

    def is_cut(self, at: int) -> bool:
        return any(start <= at < end for start, end in self.cuts.items())

    def own_labels(self, *statements: Statement) -> bool:
        """No jump from outside `statements` to a label inside."""
        first, last = statements[0].start, statements[-1].end
        return all(
            first <= at < last or self.is_cut(at)
            for s in statements for part in s.walk() if part.kind == "label"
            for at in self.gotos[part.label]
        )

    def finallys(self):
        """Each save, clear and restore with the statements between, innermost first."""
        flow = self.flow
        for block in reversed([s for s in flow.body.walk() if s.kind == "block"]):
            texts = [flow.source(s) if s.kind == "plain" else "" for s in block.parts]
            for i, text in enumerate(texts[:-1]):
                saved = SAVED.match(text)
                if saved and texts[i + 1] == CLEARED:
                    restore = f"*nimErr_ = {saved.group(1)};"
                    if restore in texts[i + 2:]:
                        j = texts.index(restore, i + 2)
                        yield block.parts[i], block.parts[i + 1], block.parts[j], block.parts[i + 2:j]

    def drop_finallys(self, silent) -> int:
        """`silent(text)`: whether what it calls neither sets the flag nor reads it."""
        count = 0
        for save, clear, restore, between in self.finallys():
            if save.start in self.cuts:
                continue
            nothing_pending = self.flow.flag.get(save.start) == CLEAR == self.flow.flag.get(restore.start)
            if nothing_pending or (
                    all(self.ignores_flag(s, silent, 0) for s in between)
                    and (not between or self.own_labels(*between))
                    and self.stays_inside(between)):
                for s in (save, clear, restore):
                    self.cut(s)
                count += 1
        return count

    def ignores_flag(self, s: Statement, silent, loops: int) -> bool:
        if s.start in self.cuts:
            return True
        if s.kind == "return" or (s.kind in ("break", "continue") and not loops):
            return False
        if s.condition and ("nimErr_" in self.flow.condition(s) or not silent(self.flow.condition(s))):
            return False
        if s.kind == "plain" and ("nimErr_" in self.flow.source(s) or not silent(self.flow.source(s))):
            return False
        # (A `continue` in a switch would leave it: a switch counts for no loop.)
        inside = loops + (s.kind in ("while", "for", "do"))
        if s.kind == "switch":
            return all(self.ignores_flag(p, silent, loops) or p.kind == "break"
                       for part in s.parts for p in (part.parts if part.kind == "block" else [part]))
        return all(self.ignores_flag(part, silent, inside) for part in s.parts)

    def stays_inside(self, between: list[Statement]) -> bool:
        labels = {part.label for s in between for part in s.walk() if part.kind == "label"}
        return all(
            part.label in labels or self.is_cut(part.start)
            for s in between for part in s.walk() if part.kind == "goto"
        )

    def reads_flag(self) -> bool:
        flow = self.flow
        return any(
            "nimErr_" in text and not FLAG_FOUND.match(text) and not self.is_cut(s.start)
            for s in flow.body.walk()
            for text in ([flow.condition(s)] if s.condition else [flow.source(s)] if s.kind in ("plain", "return") else [])
        )

    def text(self) -> str:
        """The function's text without the cuts, whole lines gone where a cut was all of one."""
        text, out, at = self.flow.text, [], 0
        for start, end in sorted(self.cuts.items()):
            if start < at:
                continue
            line = text.rfind("\n", 0, start) + 1
            after = text.find("\n", end)
            after = len(text) if after < 0 else after
            if line >= at and not text[line:start].strip() and not text[end:after].strip() and after < len(text):
                out.append(text[at:line])
                at = after + 1
            else:
                out += [text[at:start], ";"]
                at = end
        return "".join(out) + text[at:]


def always_raising(sources: dict[Path, list[str]], clean: set[str]) -> set[str]:
    """The functions no way out of which leaves the flag clear: a raise and what
    ends in one (`failedAssertAt`, pixie's `failPixie`), found from the one
    statement that sets the flag outwards."""
    bodies: dict[str, str] = {}
    callers: dict[str, set[str]] = defaultdict(set)
    work = []
    for path, name, start, end in functions(sources):
        if name in bodies or name in clean:
            continue
        lines = sources[path][start:end]
        bodies[name] = "\n".join(lines)
        for line in lines:
            for c in calls_in(line):
                callers[c].add(name)
        if any(RAISED.match(line) for line in lines):
            work.append(name)

    def fine(text: str) -> bool:
        return not INDIRECT.search(STRING.sub('""', text)) and all(
            c in clean or c in CLEAN_EXTERN for c in calls_in(text))

    found: set[str] = set()
    while work:
        name = work.pop()
        if name in found:
            continue
        try:
            certain = Flow(bodies[name], fine, found).always_raises()
        except Unreadable:
            continue
        if certain:
            found.add(name)
            work += callers.get(name, ())
    return found


def called_before(text: str, at: int) -> str:
    """The call a check stood after, for the report."""
    names = calls_in(text[:at].rstrip().rsplit("\n", 1)[-1])
    return names[0] if names else "(a join)"


def drop(nimcache: Path, report: list[str] | None = None) -> Counter:
    """Rewrite the files in place. Returns the checks dropped, by callee."""
    files = sorted(nimcache.glob("*.c"))
    sources = {path: path.read_text(errors="surrogateescape").split("\n") for path in files}
    broken = assumptions_broken(sources)
    if broken:
        raise SystemExit("drop_nim_dead_checks: " + "\n  ".join(broken[:8]))
    clean, raising = clean_and_raising(sources)
    raises = always_raising(sources, clean)
    known: dict[str, bool] = {}

    def fine(text: str) -> bool:
        if text not in known:
            known[text] = not INDIRECT.search(STRING.sub('""', text)) and all(
                c in clean or c in CLEAN_EXTERN for c in calls_in(text))
        return known[text]

    found: list[tuple[Path, int, int, Dead]] = []
    dropped: Counter = Counter()
    unread = 0
    reads: set[str] = set()  # clean, but looks at the flag still
    calls: dict[str, set[str]] = defaultdict(set)
    for path, name, start, end in functions(sources):
        text = "\n".join(sources[path][start:end])
        if name in clean:
            calls[name].update(calls_in(text))
        if "nimErr_" not in text:
            continue
        try:
            dead = Dead(Flow(text, fine, raises))
        except Unreadable:
            unread += 1
            reads.add(name)
            continue
        for check in dead.checks:
            dropped[called_before(text, check.start)] += 1
        found.append((path, start, end, dead))
        dropped["(a jump)"] += len(dead.jumps)
        finallys = dead.drop_finallys(lambda _: False)
        dropped["(a finally)"] += finallys
        if name in clean and dead.reads_flag():
            reads.add(name)
    callers: dict[str, set[str]] = defaultdict(set)
    for name, called in calls.items():
        for c in called:
            callers[c].add(name)
    work = list(reads)
    while work:
        for caller in callers.get(work.pop(), ()):
            if caller not in reads:
                reads.add(caller)
                work.append(caller)

    def silent(text: str) -> bool:
        return fine(text) and not any(c in reads for c in calls_in(text))

    for path, start, end, dead in reversed(found):
        dropped["(a finally)"] += dead.drop_finallys(silent)
        if dead.cuts:
            sources[path][start:end] = dead.text().split("\n")
    for path in {path for path, _, _, dead in found if dead.cuts}:
        path.write_text("\n".join(sources[path]), errors="surrogateescape")
    if report is not None:
        if raising:
            report.append(f"{len(raising)} types' destructors may raise, so destroying by type "
                          f"and the cycle collector may: {', '.join(raising[:4])}")
        if unread:
            report.append(f"{unread} functions could not be followed and are as Nim wrote them")
    return +dropped


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print(__doc__.strip().splitlines()[-1], file=sys.stderr)
        return 2
    report: list[str] = []
    dropped = drop(Path(argv[1]), report)
    finallys, jumps = dropped.pop("(a finally)", 0), dropped.pop("(a jump)", 0)
    print(f"drop_nim_dead_checks: {sum(dropped.values())} error checks after {len(dropped)} procs "
          f"that cannot raise, {jumps} after what always does (a jump now), "
          f"and what {finallys} finallys did with the flag")
    for line in report:
        print(f"drop_nim_dead_checks: {line}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
