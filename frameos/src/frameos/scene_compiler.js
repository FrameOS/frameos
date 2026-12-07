"use strict";
// The scene compiler (docs/scene-compiler.md): a scene's graph, as
// scene_compiler.nim `sceneGraph` read it, turned into the one JavaScript
// program its scene runs. It used to be Nim (24.8 KB of the ESP32's flash);
// as JavaScript it is bytecode in the image (tools/prelude_bytecode.nim),
// loaded only while a scene is compiled, which a scene that is one app
// (`singleApp`, most of them) never is.
//
// It evaluates to a function of the graph as JSON text (`compilerInput` in
// scene_compiler.nim):
//   n  the nodes, [id, type, data] in the scene's order
//   x  the `next` edges, [from, to]
//   a  the inputs into app, dispatch and scene node fields, [target, inputs]
//   c  the same into code node arguments; an input is
//      [field, source, inline, snippet]
//   f  the nodes a `field/<name>` edge names
//   p  the debug profile on
//   b  cached nodes whose expression did not compile, [id, why]
// and answers JSON text: s the program, l the events listened for, w whether
// one render listener's flow is one node, p the snippets as
// [nodeId, kind (0 code, 1 inline, 2 cache), name, snippet, firstLine, lastLine].
//
// What the program says is decided here, once: the flow after each node,
// which node feeds which field, which listeners an event reaches and what
// they filter on, where a cycle is. What is left at run time is the program:
// a function per node, calling the functions of the nodes that feed it.
//
// The program has two scopes. The outer one is what the scene's own code
// sees: `state`, `args` and `context` (handed to every snippet), `console`,
// and the snippets themselves, as functions named `__c<id>` (a code node),
// `__i<n>` (an inline input) and `__x<n>` (a cache expression). They are
// defined in a function whose own `__K` (nothing) hides the kit and so the
// natives. The glue lives in an inner function with the natives under short
// names (the kit, scene_compiler.nim `ProgramKit`).
(text) => {
  const { n: list, x: edges, a: appIn, c: codeIn, f: fieldTargets, p: profile, b: broken } = JSON.parse(text);
  const MaxDepth = 64;
  const SnippetLines = 3; // the line of the first snippet function's header
  const ProgramApps = ["data/log", "data/parseJson", "data/prettyJson",
    "logic/breakIfRendering", "logic/ifElse", "logic/nextSleepDuration", "logic/setAsState"];

  const isObj = (x) => x !== null && typeof x == "object" && !Array.isArray(x);
  const str = (x) => typeof x == "string" ? x : "";
  // Nim's strip: ASCII white space only.
  const strip = (s) => s.replace(/^[ \t\v\r\n\f]+|[ \t\v\r\n\f]+$/g, "");
  const esc = (s) => JSON.stringify(s);
  const boolOr = (o, k, d) => {
    if (!isObj(o) || !(k in o)) return d;
    const v = o[k];
    return typeof v == "boolean" ? v : typeof v == "string" ? ["true", "1", "yes", "y"].includes(v.toLowerCase())
      : typeof v == "number" ? v != 0 : d;
  };

  const nodes = list.map(([id, type, data]) => ({ id, type, data, kw: isObj(data) ? str(data.keyword) : "" }));
  const index = new Map(nodes.map((nd, i) => [nd.id, i]));
  const has = (id) => index.has(id);
  const node = (id) => nodes[index.get(id)];
  const next = new Map(edges);
  const appInputs = new Map(appIn), codeInputs = new Map(codeIn);
  const inputs = (table, id) => (table.get(id) || []).map(([field, source, inline, snippet]) =>
    ({ field, source, inline, snippet }));

  const cacheOf = (data) => {
    const cc = isObj(data) && isObj(data.cache) ? data.cache : null;
    const c = { enabled: boolOr(cc, "enabled", false), input: false, expr: false, expression: "" };
    if (c.enabled) {
      c.input = boolOr(cc, "inputEnabled", false);
      c.expr = boolOr(cc, "expressionEnabled", false);
      if (c.expr) {
        c.expression = strip(str(cc.expression));
        if (!c.expression) c.expr = false;
      }
    }
    return c;
  };

  // ---------------------------------------------------------------- analysis

  const n = nodes.length;
  const producers = nodes.map((nd) => {
    const r = [];
    for (const t of [appInputs, codeInputs])
      for (const [, source, inline] of t.get(nd.id) || [])
        if (!inline && has(source)) r.push(index.get(source));
    return r;
  });

  // The nodes on a cycle of the data graph (an input fed, through any number
  // of producers, by the node itself): Tarjan's components, iteratively.
  const cyclic = new Array(n).fill(false);
  {
    const idx = new Array(n).fill(0), low = new Array(n).fill(0), on = new Array(n).fill(false), stack = [];
    let counter = 1;
    for (let root = 0; root < n; root++) {
      if (idx[root]) continue;
      const work = [[root, 0]];
      while (work.length) {
        const top = work[work.length - 1], v = top[0];
        if (top[1] == 0) {
          idx[v] = low[v] = counter++;
          stack.push(v);
          on[v] = true;
        }
        if (top[1] < producers[v].length) {
          const w = producers[v][top[1]++];
          if (!idx[w]) work.push([w, 0]);
          else if (on[w]) low[v] = Math.min(low[v], idx[w]);
          continue;
        }
        work.pop();
        if (work.length) {
          const parent = work[work.length - 1][0];
          low[parent] = Math.min(low[parent], low[v]);
        }
        if (low[v] == idx[v]) {
          const members = [];
          let w;
          do {
            w = stack.pop();
            on[w] = false;
            members.push(w);
          } while (w != v);
          if (members.length > 1 || producers[v].includes(v)) for (const m of members) cyclic[m] = true;
        }
      }
    }
  }

  // How deep each node's producer chain goes (1 = no producers), outside the
  // cycles, which are guarded at run time instead (0 for a node on one).
  const depths = new Array(n).fill(0);
  for (let root = 0; root < n; root++) {
    if (cyclic[root]) continue;
    const work = [root];
    while (work.length) {
      const i = work[work.length - 1];
      if (depths[i]) {
        work.pop();
        continue;
      }
      let deepest = 0, waiting = false;
      for (const p of producers[i]) {
        if (cyclic[p]) deepest = Math.max(deepest, 1);
        else if (depths[p]) deepest = Math.max(deepest, depths[p]);
        else {
          work.push(p);
          waiting = true;
        }
      }
      if (!waiting) {
        depths[i] = deepest + 1;
        work.pop();
      }
    }
  }

  const nextOf = (i) => {
    const id = nodes[i].id;
    return next.has(id) && has(next.get(id)) ? index.get(next.get(id)) : -1;
  };

  // The nodes on a cycle of `next` edges. Each node has at most one next, so
  // walking from every node finds them.
  const looping = new Array(n).fill(false);
  {
    const seen = new Array(n).fill(0); // 1 on the current walk, 2 done
    for (let start = 0; start < n; start++) {
      if (seen[start]) continue;
      const path = [];
      let at = start;
      while (at >= 0) {
        if (seen[at] == 1) {
          for (let k = path.length - 1; k >= 0; k--) {
            looping[path[k]] = true;
            if (path[k] == at) break;
          }
          break;
        }
        if (seen[at] == 2) break;
        seen[at] = 1;
        path.push(at);
        at = nextOf(at);
      }
      for (const p of path) seen[p] = 2;
    }
  }

  // The nodes a flow can reach: what an event node or a `field/<name>` edge
  // (an app's execNode) leads to, the chains of `next` from there, and any
  // node a `next` edge touches. The others are only ever read for their
  // value, and get no flow function.
  const inFlow = new Array(n).fill(false);
  {
    const work = [];
    nodes.forEach((nd, i) => {
      if (nd.type == "event" || next.has(nd.id)) work.push(i);
    });
    for (const t of fieldTargets) if (has(t)) work.push(index.get(t));
    for (const [, t] of next) if (has(t)) work.push(index.get(t));
    while (work.length) {
      const i = work.pop();
      if (inFlow[i]) continue;
      inFlow[i] = true;
      const after = nextOf(i);
      if (after >= 0) work.push(after);
    }
  }

  // ---------------------------------------------------------------- emitting

  const names = []; // the snippet functions, handed from their scope to the glue's
  const snippets = [];
  let snip = "", glue = "", snipLines = 0;
  const add = (s) => { glue += s; };
  // `fragment` with every `#` the node's id: most of a node's code is one call.
  const put = (fragment, id) => { glue += fragment.split("#").join(id); };
  // The id the scene JSON gave the node, which the editor puts errors on, or 0.
  const addSource = (nd) => add(isObj(nd.data) && typeof nd.data.__frameosSourceNodeId == "string"
    ? esc(nd.data.__frameosSourceNodeId) : "0");

  // A snippet as a function of the outer scope (`header` for a code node's);
  // its name, for the glue to call.
  const snippetFunction = (nodeId, kind, name, snippet, header) => {
    const fn = kind == 0 ? "__c" + nodeId : (kind == 2 ? "__x" : "__i") + snippets.length;
    names.push(fn);
    snip += header || "const " + fn + "=(state=__S,args=__E,context=__C)=>(\n";
    const first = SnippetLines + snipLines + 1, lines = snippet.split("\n").length - 1;
    snippets.push([nodeId, kind, name, snippet, first, first + lines]);
    snip += snippet + (header ? "\n))(__S,A,__C)}\n" : "\n);\n");
    snipLines += lines + 3;
    return fn;
  };

  // The value for one input: its producer's, or its inline snippet's (`I`:
  // an error in it is logged and becomes nothing).
  const addProducer = (input, nd) => {
    if (input.inline) {
      const fn = snippetFunction(nd.id, 1, input.field, input.snippet);
      put("I(#,", nd.id);
      addSource(nd);
      add("," + fn + ")");
    } else put("g#()", input.source);
  };

  const addFlowCall = (id, passV) => put(!has(id) ? "NF(#)" : passV ? "f#(V)" : "f#()", id);
  const addThrow = (message) => add("throw Error(" + esc(message) + ")");

  // Wired inputs first, then inline ones; a wired one whose producer is not
  // in the scene is skipped.
  const ordered = (table, id) => {
    const all = inputs(table, id);
    return all.filter((x) => !x.inline && has(x.source)).concat(all.filter((x) => x.inline));
  };

  // A wired input's producer may throw, and so may an app's field refuse an
  // inline value; an inline value alone never throws (`I` catches).
  const needsCatch = (kind, input) => !input.inline || kind == 0;

  // `catch(x){EI(…)}` for an input whose producer threw (kind as in `EI`).
  const addInputFailure = (kind, id, input) => {
    if (!needsCatch(kind, input)) return add(";\n");
    add("}catch(x){EI(" + (kind + (input.inline ? 1 : 0)) + "," + id + "," + esc(input.field) + "," +
      (input.inline ? snippets.length - 1 : input.source) + ",x)}\n");
  };

  // `,X(id, …)` after a cached node's id: the expression's value, which
  // recomputes the node when it changes. One that did not compile says so on
  // every run instead (`XC`), and the node caches without it.
  const emitCacheExpression = (nd, id) => {
    const cache = cacheOf(nd.data);
    if (!cache.expr) return;
    for (const [brokenId, error] of broken) {
      if (brokenId == nd.id) {
        // Its text only (for the log line), not in the program.
        snippets.push([nd.id, 2, "__cacheExpression", cache.expression, 0, -1]);
        put(",XC(#,", id);
        add(snippets.length - 1 + "," + esc(error) + ")");
        return;
      }
    }
    const fn = snippetFunction(id, 2, "__cacheExpression", cache.expression);
    put(",X(#,", id);
    addSource(nd);
    add("," + fn + ")");
  };

  // The type a code node declares for its first output (`codeOutputs`, name
  // "") or for an argument (`codeArgs`).
  const codeType = (nd, key, name) => {
    const declared = isObj(nd.data) ? nd.data[key] : null;
    if (Array.isArray(declared))
      for (const item of declared)
        if (isObj(item) && (name ? str(item.name) == name : str(item.name).length > 0)) return str(item.type);
    return "";
  };

  // A code node's work, its result's handle left in `h`: each argument a
  // handle (one that fails is its type's zero and named in `D`, so the result
  // is not cached and an error says why), then the node's function on their
  // values.
  const emitCodeBody = (nd, id, data) => {
    const cache = cacheOf(nd.data);
    const cached = data && cache.enabled;
    add("const H={};let D;\n");
    for (const input of ordered(codeInputs, id)) {
      const f = esc(input.field);
      let producer = input.source;
      add("try{H[" + f + "]=");
      if (input.inline) {
        // An inline argument that throws is defaulted like a producer that fails.
        const fn = snippetFunction(id, 1, input.field, input.snippet);
        producer = -snippets.length;
        put("(T.a=#,v(", id);
        add(fn + "(),\"\"))");
      } else put("g#()", producer);
      if (cached && cache.input) {
        put(";ka(#,", id);
        add(f + ",H[" + f + "])");
      }
      add("}catch(x){H[" + f + "]=");
      put("ZA(#,", id);
      add(f + "," + producer + ",x," + esc(codeType(nd, "codeArgs", input.field)) + ");(D||=[]).push(" + f + ",x)}\n");
    }
    const outputType = esc(codeType(nd, "codeOutputs", ""));
    if (cached) {
      put("const K=cq(#,D?0:1", id);
      emitCacheExpression(nd, id);
      add(");if(K>=0)return K;\n");
    }
    put("T.a=#;try{h=v(__c#(A(H)),", id);
    add(outputType);
    put(")}catch(x){h=JE(#,", id);
    addSource(nd);
    add(",x," + outputType + ",D)}\n");
    if (cached) put("cs(#,h,D?0:1);\n", id);
    else if (boolOr(nd.data, "logOutput", false)) put("lo(#,h);\n", id);
  };

  // `__c<id>(A)`: the node's code, given its arguments' values by name and as
  // `args`.
  const emitCodeFunction = (nd, id) => {
    const argNames = [];
    const declared = isObj(nd.data) ? nd.data.codeArgs : null;
    if (Array.isArray(declared))
      for (const arg of declared) {
        const name = isObj(arg) ? str(arg.name) : "";
        if (name && !argNames.includes(name)) argNames.push(name);
      }
    for (const input of inputs(codeInputs, id)) if (!argNames.includes(input.field)) argNames.push(input.field);
    let header = "function __c" + id + "(A){";
    const idents = [];
    for (const name of argNames) {
      // These would shadow what the code is handed, and never did.
      if (["state", "args", "context", "console", "getargor", "parsets", "format", "now"]
        .includes(name.toLowerCase())) continue;
      // The name as an identifier: what may not stand there an underscore,
      // a first character that may not two.
      const ident = name.replace(/^[^A-Za-z_$]|[^\w$]/g, (c, at) => at ? "_" : "__") || "_";
      if (idents.includes(ident)) continue;
      idents.push(ident);
      header += "const " + ident + "=A[" + esc(name) + "];";
    }
    header += "return((state,args,context)=>(\n";
    // A code node's JavaScript: `codeJS` (a trailing comma or semicolon the
    // editor once saved dropped), else `code` as it is, else nothing.
    let code = "";
    if (isObj(nd.data)) {
      if (typeof nd.data.codeJS == "string") {
        code = strip(nd.data.codeJS);
        while (code && ",;".includes(code[code.length - 1])) code = strip(code.slice(0, -1));
      } else code = str(nd.data.code);
    }
    snippetFunction(id, 0, "codeJS", code, header);
  };

  // ------------------------------------------------------------ program apps
  //
  // A built-in app the program runs itself (`ProgramApps`): a constant
  // `C<id>` holding the node's config, a wired input setting a key of it, and
  // a call of the kit's `AP`, which reads the config with the app's defaults
  // and does the app's work.

  // `AP(keyword, C<id>, run, name)`: a run (logic apps), or the value's handle.
  const addProgramAppCall = (nd, id, run) => {
    const name = isObj(nd.data) ? str(nd.data.name) : "";
    add("AP(" + esc(nd.kw));
    put(",C#,", id);
    add((run ? "1," : "0,") + esc(name ? id + ":" + name : "" + id) + ")");
  };

  // What a listener's payload must say (every filter it sets; an empty one
  // matches anything; the node's own `label` when the config sets none), and
  // the same as the log line names it. A value as the string the payload is
  // compared with (values.nim `eventFilterValue`).
  const filterValue = (v) => typeof v == "string" ? strip(v) : typeof v == "object" ? JSON.stringify(v) : String(v);
  const eventFilters = (nd) => {
    const match = [], expected = [];
    if (!isObj(nd.data)) return { match, expected };
    let hasLabel = false;
    const config = nd.data.config, hasConfig = isObj(config);
    if (hasConfig)
      for (const key in config) {
        const want = filterValue(config[key]);
        if (want) {
          if (key == "label") hasLabel = true;
          match.push(key, want);
          expected.push(key + "=" + want);
        }
      }
    if (nd.data.label !== undefined) {
      const want = filterValue(nd.data.label);
      if (want) {
        if (!hasLabel) match.push("label", want);
        if (!hasConfig) expected.push("label=" + want);
      }
    }
    return { match, expected };
  };

  // What running a node that cannot run says.
  const addNodeThrow = (kind) => addThrow(kind == "source" ? "Source nodes are not implemented for interpreted scenes"
    : kind == "event" ? "Event nodes not implemented in interpreted scenes yet" : "Unknown node type: " + kind);

  // Around a node's work: on a cycle of its own inputs it keeps itself in `W`
  // while it works, and a value read of a node already there is refused; with
  // the debug profile on, it is measured.
  const wrapStart = (id, cyc, isData) => {
    if (cyc) {
      if (isData) put("if(W.has(#))throw Error(\"Node # depends on itself: its input is produced by a node that is still resolving it (cycle through \"+W.size+\" node(s))\");", id);
      put("W.add(#);try{", id);
    }
    if (profile) put(isData ? "n0(#,1);" : "n0(#,0);", id);
  };
  const wrapEnd = (id, cyc, isData) => {
    if (profile) put(isData ? ";n1(#,1,h);" : ";n1(#,0,0);", id);
    if (isData) add(";return h");
    if (cyc) put("}finally{W.delete(#)}", id);
  };

  if (cyclic.includes(true)) add("const W=new Set();\n");

  nodes.forEach((nd, i) => {
    const id = nd.id, kind = nd.type;
    const throws = !["app", "code", "dispatch", "scene", "state"].includes(kind);
    const program = kind == "app" && ProgramApps.includes(nd.kw);
    const cache = cacheOf(nd.data);
    const cached = kind == "app" && cache.enabled;
    const config = isObj(nd.data) && isObj(nd.data.config) ? JSON.stringify(nd.data.config) : "{}";
    if (program) {
      // `const C<id>=`: the node's config, which holds the targets of its
      // `field/<name>` edges too (logic/ifElse's branches).
      put("const C#=", id);
      add(config + ";\n");
    }
    if (kind == "code") emitCodeFunction(nd, id);
    else if (kind == "app" && appInputs.has(id)) {
      // i<id>(): its fields set from their producers.
      put("function i#(){", id);
      for (const input of ordered(appInputs, id)) {
        if (program) {
          // The handle as a JavaScript value; `AP` reads it in the field's kind.
          add("try{const H=");
          addProducer(input, nd);
          add(";");
          if (cached && cache.input) {
            put("ka(#,", id);
            add(esc(input.field) + ",H);");
          }
          put("C#[", id);
          add(esc(input.field) + "]=j(H)");
        } else {
          put("try{s(#,", id);
          add(esc(input.field) + ",");
          addProducer(input, nd);
          add(")");
        }
        addInputFailure(0, id, input);
      }
      add("}\n");
    }

    // ---- g<id>(): the node's value, a handle in `h`
    put("function g#(){", id);
    if (depths[i] > MaxDepth)
      addThrow("Node " + id + " is nested deeper than " + MaxDepth + " levels of producers; refusing to resolve it");
    else if (throws) addNodeThrow(kind);
    else {
      wrapStart(id, cyclic[i], true);
      add("let h;");
      if (kind == "app") {
        if (appInputs.has(id)) put("i#();", id);
        if (!program) {
          put("h=g(#", id);
          if (cached) emitCacheExpression(nd, id);
          add(")");
        } else {
          if (cached) {
            put("const K=cq(#,1", id);
            emitCacheExpression(nd, id);
            add(");if(K>=0)return K;");
          }
          add("h=");
          addProgramAppCall(nd, id, false);
          if (cached) put(";cs(#,h,1)", id);
        }
      } else if (kind == "code") {
        add("\n");
        emitCodeBody(nd, id, true);
      } else if (kind == "dispatch") {
        // Its config with its inputs over it: the payload it sends.
        add("const Y={..." + config + "};\n");
        for (const input of ordered(appInputs, id)) {
          if (needsCatch(2, input)) add("try{");
          add("Y[" + esc(input.field) + "]=j(");
          addProducer(input, nd);
          add(")");
          addInputFailure(2, id, input);
        }
        put("h=d(#,Y)", id);
      } else if (kind == "scene") {
        for (const input of ordered(appInputs, id)) {
          if (needsCatch(4, input)) add("try{");
          put("ss(#,", id);
          add(esc(input.field) + ",");
          addProducer(input, nd);
          add(")");
          addInputFailure(4, id, input);
        }
        put("sc(#);h=0", id);
      } else add("h=t(" + esc(nd.kw) + ")"); // state
      wrapEnd(id, cyclic[i], true);
    }
    add("}\n");

    // ---- f<id>(V): the node in a flow, then the one after it
    if (!inFlow[i]) return;
    put("function f#(V){", id);
    if (looping[i]) put("V||=new Set();if(V.has(#))return CY(#,V);V.add(#);", id);
    // Whatever draws first pays the background still owed; an app settles it
    // in `p` (a planned image edge may waive it).
    if (kind != "app" || program) add("bg();");
    if (throws) addNodeThrow(kind);
    else if (kind == "dispatch" || kind == "scene" || kind == "state") put("g#();", id); // their value, dropped
    else {
      wrapStart(id, cyclic[i], false);
      if (program) {
        if (appInputs.has(id)) put("i#();", id);
        addProgramAppCall(nd, id, true);
      } else if (kind == "app") {
        put("const P=p(#);", id);
        if (appInputs.has(id)) put("i#();", id);
        put("q(#,P);r(#);", id);
      } else {
        add("let h;\n");
        emitCodeBody(nd, id, false);
      }
      wrapEnd(id, cyclic[i], false);
    }
    if (next.has(id) && !throws) {
      add(";");
      addFlowCall(next.get(id), true);
    }
    add("}\n");
  });

  // ---- the listeners
  const listeners = new Map();
  for (const nd of nodes)
    if (nd.type == "event") {
      if (!listeners.has(nd.kw)) listeners.set(nd.kw, []);
      listeners.get(nd.kw).push(nd.id);
    }
  const after = (id) => next.has(id) ? next.get(id) : -1;
  add("return{ev(n){let M=0;switch(n){\n");
  for (const [event, ids] of listeners) {
    add("case " + esc(event) + ":");
    let canMiss = false;
    const expected = [];
    for (const id of ids) {
      const to = after(id);
      if (to == 0 || to == -1) {
        // A listener with nowhere to go counts as filtered out.
        canMiss = true;
        continue;
      }
      const filters = eventFilters(node(id));
      if (filters.match.length) {
        canMiss = true;
        expected.push(...filters.expected);
        add("if(m(" + filters.match.map(esc).join(",") + ")){");
      }
      add("M++;try{");
      addFlowCall(to, false);
      put("}catch(x){LE(n,#,x)}", to);
      if (filters.match.length) add("}");
      add("\n");
    }
    if (canMiss) add("if(!M)NL(n,[" + expected.map(esc).join(",") + "]);");
    add("break;\n");
  }
  add("}return M},\nflow(i){switch(i){");
  // A node no flow reaches, run anyway (an execNode a config names by hand):
  // its value, dropped.
  nodes.forEach((nd, k) => put(inFlow[k] ? "case #:return f#();" : "case #:return void g#();", nd.id));
  add("}NF(i)},\ndata(i){switch(i){");
  for (const nd of nodes) put("case #:return g#();", nd.id);
  add("}NF(i);return 0}}},");

  let wholeFrame = false;
  const renders = listeners.get("render");
  if (renders && renders.length == 1) {
    const first = after(renders[0]);
    if (first != 0 && first != -1) {
      const then = after(first);
      wholeFrame = then == 0 || then == -1;
    }
  }
  // The snippets' places and texts, for the kit's error lines: the glue's
  // last two arguments.
  const tables = "[" + snippets.map(([id, kind, name, , first, last]) => "[" + first + "," + last + "," +
    esc(kind == 0 ? "<frameos:code:" + id + ">" : "<frameos:inline:" + id + ":" + name + ">") + "]").join(",") +
    "],[" + snippets.map((s) => esc(s[3])).join(",") + "])}\n";
  const all = names.join(",");
  return JSON.stringify({
    s: "\"use strict\";(__K)=>{const{console,__S,__C,__E}=__K;\nconst __F=((__K)=>{\n" + snip +
      "return{" + all + "}})();\nreturn __K.glue((N,Z)=>{const{" + all + "}=__F;\n" +
      "const{g,r,s,p,q,t,j,v,d,ss,sc,ka,cq,cs,m,bg,n0,n1,lo}=N,{T,JE,I,X,A,EI,ZA,LE,NF,CY,XC,NL,AP}=Z;\n" +
      glue + tables,
    l: [...listeners.keys()],
    w: wholeFrame,
    p: snippets,
  });
}
