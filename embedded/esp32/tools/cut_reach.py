#!/usr/bin/env python3
r"""What a cut of a firmware's call graph would save.

Nodes: the linker map's input sections in flash (.text / .literal / .rodata /
.flash.*), with their sizes. Edges: each object's relocations (readelf -rW),
section to section; a global symbol is resolved to its section through the
map's symbol lines. Roots: every section of an object outside the --nim-dir
(the C shell, ESP-IDF, the libraries) plus --root regexes. A cut removes every
edge into a section whose name matches a --cut regex. Prints the bytes
reachable without the cut and not with it, by object, and its total.

usage: cut_reach.py --build BUILD --cut REGEX [--cut ...] [--top N]

A cut that leaves N bytes unreachable says what deleting the code behind it
would save, before anyone deletes it (docs/esp32-image-size.md, "Tools for
the next pass", has what it measured). Run it on a finished build directory, e.g.

  cut_reach.py --build build --cut '^\.(text|literal)\.compileScene__'

Sections a C function's address reaches through a table count as reached:
it is an upper bound on what stays, so the saving is a lower bound.
"""
import argparse, collections, os, re, subprocess, sys

FLASH = lambda a: 0x3c000000 <= a < 0x3e000000 or 0x42000000 <= a < 0x44000000

def parse_map(path):
    sections = {}   # (obj, name) -> size
    symbols = {}    # symbol -> (obj, name)
    pending = None
    current = None
    sec_re = re.compile(r'^ (\.[^\s]+)(?:\s+0x([0-9a-f]+)\s+0x([0-9a-f]+)\s+(.+))?$')
    cont_re = re.compile(r'^\s+0x([0-9a-f]+)\s+0x([0-9a-f]+)\s+(.+)$')
    sym_re = re.compile(r'^\s+0x([0-9a-f]+)\s+([A-Za-z_$.][\w$.]*)\s*$')
    in_discard = False
    with open(path, errors='replace') as f:
        for line in f:
            if line.startswith('Discarded input sections'): in_discard = True; continue
            if line.startswith('Memory Configuration') or line.startswith('Linker script and memory map'):
                in_discard = False; continue
            if in_discard: continue
            m = sec_re.match(line)
            if m:
                name = m.group(1)
                if m.group(2):
                    addr, size, obj = int(m.group(2), 16), int(m.group(3), 16), m.group(4).strip()
                    current = None
                    if FLASH(addr) and size:
                        current = (os.path.basename(obj.split('(')[-1].rstrip(')')), name)
                        sections[current] = sections.get(current, 0) + size
                    pending = None
                else:
                    pending = name
                continue
            if pending:
                m = cont_re.match(line)
                if m:
                    addr, size, obj = int(m.group(1), 16), int(m.group(2), 16), m.group(3).strip()
                    current = None
                    if FLASH(addr) and size:
                        current = (os.path.basename(obj.split('(')[-1].rstrip(')')), pending)
                        sections[current] = sections.get(current, 0) + size
                    pending = None
                    continue
            m = sym_re.match(line)
            if m and current:
                symbols.setdefault(m.group(2), current)
    return sections, symbols

def object_edges(path, base):
    """(source section, target symbol or section) of one object."""
    out = subprocess.run(['readelf', '-rW', path], capture_output=True, text=True, errors='replace').stdout
    edges = []
    src = None
    for line in out.splitlines():
        if line.startswith("Relocation section '.rela"):
            src = line.split("'")[1][len('.rela'):]
            continue
        parts = line.split()
        if src and len(parts) >= 5 and re.match(r'^[0-9a-f]{8}$', parts[0]):
            edges.append((src, parts[4]))
    return edges

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--build', required=True)
    ap.add_argument('--map', default=None)
    ap.add_argument('--nim-dir', default='nimcache')
    ap.add_argument('--cut', action='append', default=[])
    ap.add_argument('--top', type=int, default=40)
    a = ap.parse_args()
    mp = a.map or os.path.join(a.build, 'frameos_esp32.map')
    sections, symbols = parse_map(mp)
    objs = {}
    for root, _, files in os.walk(a.build):
        for fn in files:
            if fn.endswith('.obj') or fn.endswith('.o'):
                objs.setdefault(fn, os.path.join(root, fn))
    nim_objs = {os.path.basename(p) for p in objs.values() if os.sep + a.nim_dir + os.sep in p}
    graph = collections.defaultdict(set)
    by_obj = collections.defaultdict(list)
    for key in sections: by_obj[key[0]].append(key[1])
    for base, path in objs.items():
        if base not in by_obj: continue
        own = set(by_obj[base])
        for src, target in object_edges(path, base):
            if (base, src) not in sections: continue
            if target in own: dst = (base, target)
            elif target in symbols: dst = symbols[target]
            else: continue
            if dst != (base, src): graph[(base, src)].add(dst)
    roots = [k for k in sections if k[0] not in nim_objs]
    cuts = [re.compile(c) for c in a.cut]
    def reach(cut):
        seen = set(roots); stack = list(roots)
        while stack:
            n = stack.pop()
            for d in graph.get(n, ()):
                if d in seen: continue
                if cut and any(c.search(d[1]) for c in cuts): continue
                seen.add(d); stack.append(d)
        return seen
    full, kept = reach(False), reach(True)
    gone = full - kept
    total = sum(sections[k] for k in gone)
    unreached = sum(v for k, v in sections.items() if k not in full)
    per = collections.Counter()
    for k in gone: per[k[0]] += sections[k]
    print(f"sections {len(sections)}, edges {sum(len(v) for v in graph.values())}, nim objects {len(nim_objs)}")
    print(f"reachable {sum(sections[k] for k in full):,} B; not reachable even uncut (data, tables, unresolved) {unreached:,} B")
    print(f"the cut leaves {total:,} B unreachable")
    for obj, size in per.most_common(a.top):
        print(f"{size:>9,}  {obj}")

main()
