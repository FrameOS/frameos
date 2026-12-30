## The JSX factory in C.
##
## quickts lowers `<div className="x">{a}</div>` to a call of the global
## `__frameosJsx(type, props, ...children)`, and the prelude's factory in
## JavaScript was every element's cost in a UI's get(): a call with rest
## arguments, a property set, an object literal, the component call — on an
## ESP32-S3 each bytecode of it a fetch from flash and a PSRAM read. This
## does the same in one native call: what it returns is what the JavaScript
## returned, `{type, props}` with `props.children` set from the trailing
## arguments, a function component called on the spot, a fragment its
## children. `installNativeJsx` replaces the prelude's factory in a context
## the prelude has run in; the JavaScript one stays the reference (and the
## factory wherever this is not installed).

import frameos/js_runtime/burrito

const FosTreeDecl* = """
#include <string.h>
#include "quickjs/quickjs.h"
#ifndef FOS_TREE_DECL
#define FOS_TREE_DECL
/* A component in the tree an app keeps (below, "The retained tree"), the
   app's get() its root. An element is no fiber: the reader keeps its node
   (jsx.nim), which is the one thing it costs. */
typedef struct FosFiber FosFiber;
struct FosFiber {
  FosFiber *parent, *child, *sibling;
  FosFiber *pending; /* while its output is read: its components not found in it yet */
  FosFiber *tail;    /* ... and the last of those found */
  JSValue type;      /* its function as written */
  JSValue props;
  JSValue rec;       /* its record: its hooks, the signals it read */
  uint64_t place;    /* where it stands in its parent's output: its key's in its list, else its place's */
  JSValue fns;       /* its output's handlers, by their place in it (a JS array), or undefined */
  int32_t *blocks;   /* the tree's blocks they are numbered in, 32 a block: handler k is in blocks[k / 32] */
  int32_t nblocks;
  int32_t slot;      /* its output in the reader's list (jsx.nim), -1 before it is read */
  uint8_t flags;
};
typedef struct {
  FosFiber *root;    /* the app's get(), as a component */
  FosFiber **blocks; /* whose handlers each block numbers (a node says block * 32 + which), NULL for none */
  int32_t *chunk;    /* ... and which 32 of the component's they are */
  int32_t *dead;     /* the slots of fibers gone since the reader last looked */
  int32_t nblocks, freeBlock, handlers, ndead, deadCap, count;
  uint32_t serial;
  JSAtom children, type, props, key, length, ref, look; /* the names every element is read by */
  uint8_t busy;   /* being read: no second reading inside the first */
  uint8_t broken; /* a reading stopped half way: the next one starts over */
  JSValue *cleanups; /* the effects' cleanups of components that left, run once the reading is done */
  int32_t ncleanups, cleanupCap;
} FosTree;
/* What jsx.nim's reader calls of the tree (below, "The retained tree"). */
void frameos_tree_children_begin(FosFiber *f);
void frameos_tree_children_end(JSContext *ctx, JSValueConst tree, FosFiber *f);
FosFiber * frameos_tree_child(JSContext *ctx, JSValueConst tree, FosFiber *parent, JSValueConst type, JSValueConst props, uint64_t list, uint32_t index, int *run);
JSValue frameos_tree_run(JSContext *ctx, FosFiber *f);
int frameos_tree_marked(FosFiber *f);
void frameos_tree_mark(FosFiber *f);
int frameos_tree_begin(JSContext *ctx, JSValueConst tree);
void frameos_tree_end(JSValueConst tree);
void frameos_tree_adopt(FosTree *t);
int frameos_tree_effects(JSContext *ctx, JSValueConst tree, int *ran);
int32_t frameos_tree_block(JSContext *ctx, JSValueConst tree, FosFiber *f, int32_t nth);
void frameos_tree_set_handlers(JSContext *ctx, JSValueConst tree, FosFiber *f, JSValue fns, int32_t count);
int frameos_tree_broken(JSValueConst tree, int set);
uint64_t frameos_tree_props(JSContext *ctx, JSValueConst tree, FosFiber *f, JSValueConst type, JSValueConst props, JSValue *fns, int32_t *nfns, const JSAtom *drawing);
#endif
"""
  ## The tree's two structs, for this module's C and for the reader's
  ## (jsx.nim reads the fibers' fields in place).

{.emit: "/*TYPESECTION*/\n" & FosTreeDecl.}

{.emit: """
/* Whether the app running now keeps a tree (app_runtime.nim sets it: the
   app's config.json says "jsx": "tree"). */
int (*frameos_tree_hook)(void) = NULL;
/* A component's state was set outside a render: app_runtime.nim asks for one. */
void (*frameos_tree_wake)(void) = NULL;
/* The component the tree is running now: its hooks and signal reads are its own. */
static FosFiber *frameos_cur = NULL;
/* A tree is being read (frameos_tree_begin): what is set meanwhile is run
   before it ends, and asks for no render. */
static int fos_reading = 0;

static JSValue frameos_jsx_native(JSContext *ctx, JSValueConst this_val, int argc,
                                  JSValueConst *argv, int magic, JSValue *func_data) {
  (void)this_val; (void)magic;
  JSValueConst type = argc > 0 ? argv[0] : JS_UNDEFINED;
  JSValue props;
  if (argc > 1 && JS_IsObject(argv[1])) {
    /* quickts hands every element a fresh object literal (or null): it is
       this element's own, as the JavaScript factory took it. */
    props = JS_DupValue(ctx, argv[1]);
  } else {
    props = JS_NewObject(ctx);
    if (JS_IsException(props)) return props;
  }
  if (argc > 2) {
    JSValue children;
    if (argc == 3) {
      children = JS_DupValue(ctx, argv[2]);
    } else {
      children = JS_NewArray(ctx);
      if (JS_IsException(children)) { JS_FreeValue(ctx, props); return children; }
      for (int i = 2; i < argc; i++) {
        if (JS_SetPropertyUint32(ctx, children, (uint32_t)(i - 2), JS_DupValue(ctx, argv[i])) < 0) {
          JS_FreeValue(ctx, children); JS_FreeValue(ctx, props); return JS_EXCEPTION;
        }
      }
    }
    if (JS_SetPropertyStr(ctx, props, "children", children) < 0) {
      JS_FreeValue(ctx, props); return JS_EXCEPTION;
    }
  }
  /* func_data[0]: the prelude's __frameosFragment symbol. */
  if (JS_IsSymbol(type) && JS_VALUE_GET_PTR(type) == JS_VALUE_GET_PTR(func_data[0])) {
    JSValue children = JS_GetPropertyStr(ctx, props, "children");
    JS_FreeValue(ctx, props);
    if (JS_IsUndefined(children)) return JS_NULL;
    return children;
  }
  if (JS_IsFunction(ctx, type) && !(frameos_tree_hook && frameos_tree_hook())) {
    /* A function component runs now: the tree an app returns is plain elements.
       An app that keeps a tree leaves it as an element: the tree runs it
       where it stands (below, "The retained tree"). */
    JSValue result = JS_Call(ctx, type, JS_UNDEFINED, 1, (JSValueConst *)&props);
    JS_FreeValue(ctx, props);
    return result;
  }
  JSValue element = JS_NewObject(ctx);
  if (JS_IsException(element)) { JS_FreeValue(ctx, props); return element; }
  if (JS_SetPropertyStr(ctx, element, "type", JS_DupValue(ctx, type)) < 0 ||
      JS_SetPropertyStr(ctx, element, "props", props) < 0) {
    JS_FreeValue(ctx, element); return JS_EXCEPTION;
  }
  return element;
}

/* A component's record (FosMemoRec), made at its first need (a hook, a
   signal read, a context read: fos_rec_of below): its hooks' values, the
   signals it read (the subscriber Sets it is in), and whether one was set. */
static JSClassID frameos_memo_rec_class_id = 0;

typedef struct {
  JSValue deps;    /* the subscriber Sets it is in (a JS array), or undefined */
  uint8_t dirty;   /* a signal it read, or its state, was set */
  FosFiber *fiber; /* where it stands, NULL once it left the tree (or a hook's own, outside one) */
  JSValue *hooks;  /* its hooks' values, in the order it calls them */
  int32_t nhooks, cursor;
  int32_t *effects; /* where its useEffect hooks are among them */
  int32_t neffects;
  uint8_t readsContext; /* it read a context a Provider above it gives: a new value runs it again */
} FosMemoRec;

/* Marks moved since start: a handler that set a signal or a state says so
   (app_runtime.callJsxHandler). */
uint32_t frameos_dirty_marks = 0;

static FosMemoRec *frameos_rec(JSValueConst v) {
  return JS_GetOpaque(v, frameos_memo_rec_class_id);
}

static void frameos_rec_finalizer(JSRuntime *rt, JSValue val) {
  FosMemoRec *r = frameos_rec(val);
  if (!r) return;
  JS_FreeValueRT(rt, r->deps);
  for (int32_t i = 0; i < r->nhooks; i++) JS_FreeValueRT(rt, r->hooks[i]);
  js_free_rt(rt, r->hooks);
  js_free_rt(rt, r->effects);
  js_free_rt(rt, r);
}

static void frameos_rec_mark(JSRuntime *rt, JSValueConst val, JS_MarkFunc *mark_func) {
  FosMemoRec *r = frameos_rec(val);
  if (!r) return;
  JS_MarkValue(rt, r->deps, mark_func);
  for (int32_t i = 0; i < r->nhooks; i++) JS_MarkValue(rt, r->hooks[i], mark_func);
}

static JSClassDef frameos_memo_rec_class = { "FrameOSMemoRecord", frameos_rec_finalizer, frameos_rec_mark, NULL, NULL };

/* memo(Component)'s comparison: props shallow-equal (Object.is per own key).
   Scene code is untrusted here: a props object is the app's own (a getter,
   a proxy), so both are held by the caller for the call. */
static int frameos_same_props(JSContext *ctx, JSValueConst a, JSValueConst b) {
  if (!JS_IsObject(a) || !JS_IsObject(b)) return 0;
  JSPropertyEnum *ta = NULL, *tb = NULL;
  uint32_t na = 0, nb = 0;
  if (JS_GetOwnPropertyNames(ctx, &ta, &na, a, JS_GPN_STRING_MASK | JS_GPN_ENUM_ONLY) < 0) return 0;
  if (JS_GetOwnPropertyNames(ctx, &tb, &nb, b, JS_GPN_STRING_MASK | JS_GPN_ENUM_ONLY) < 0) {
    JS_FreePropertyEnum(ctx, ta, na);
    return 0;
  }
  int same = na == nb;
  for (uint32_t i = 0; same && i < na; i++) {
    JSValue va = JS_GetProperty(ctx, a, ta[i].atom);
    JSValue vb = JS_GetProperty(ctx, b, ta[i].atom);
    same = JS_SameValue(ctx, va, vb);
    JS_FreeValue(ctx, va);
    JS_FreeValue(ctx, vb);
  }
  JS_FreePropertyEnum(ctx, ta, na);
  JS_FreePropertyEnum(ctx, tb, nb);
  return same;
}

/* The record leaves every signal it read: its next run reads them again. */
static void frameos_rec_unsubscribe(JSContext *ctx, JSValueConst recValue) {
  FosMemoRec *r = frameos_rec(recValue);
  if (!r || JS_IsUndefined(r->deps)) return;
  JSValue deps = r->deps;
  r->deps = JS_UNDEFINED;
  int32_t n = 0;
  JSValue len = JS_GetPropertyStr(ctx, deps, "length");
  JS_ToInt32(ctx, &n, len);
  JS_FreeValue(ctx, len);
  JSAtom del = JS_NewAtom(ctx, "delete");
  for (int32_t i = 0; i < n; i++) {
    JSValue set = JS_GetPropertyUint32(ctx, deps, i);
    JS_FreeValue(ctx, JS_Invoke(ctx, set, del, 1, (JSValueConst *)&recValue));
    JS_FreeValue(ctx, set);
  }
  JS_FreeAtom(ctx, del);
  JS_FreeValue(ctx, deps);
}

/* A record, empty. */
static JSValue frameos_rec_new(JSContext *ctx) {
  JSRuntime *rt = JS_GetRuntime(ctx);
  if (frameos_memo_rec_class_id == 0) JS_NewClassID(&frameos_memo_rec_class_id);
  if (!JS_IsRegisteredClass(rt, frameos_memo_rec_class_id) &&
      JS_NewClass(rt, frameos_memo_rec_class_id, &frameos_memo_rec_class) < 0)
    return JS_EXCEPTION;
  JSValue rec = JS_NewObjectClass(ctx, frameos_memo_rec_class_id);
  if (JS_IsException(rec)) return rec;
  FosMemoRec *r = js_mallocz(ctx, sizeof(FosMemoRec));
  if (!r) { JS_FreeValue(ctx, rec); return JS_EXCEPTION; }
  r->deps = JS_UNDEFINED;
  JS_SetOpaque(rec, r);
  return rec;
}

static void fos_mark(FosMemoRec *r);
static FosMemoRec *fos_rec_of(JSContext *ctx, FosFiber *f);

/* signal()'s one native (the prelude's, docs/jsx-ui.md "Signals"), by op:
   0 the record of the component running now (null outside one);
   1 (rec, set): it read a signal, whose subscribers are the set;
   2 (rec): a signal it read was set: it runs again. */
static JSValue frameos_signal_op(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val;
  int32_t op = -1;
  if (argc > 0) JS_ToInt32(ctx, &op, argv[0]);
  FosMemoRec *r = argc > 1 ? frameos_rec(argv[1]) : NULL;
  switch (op) {
  case 0:
    if (frameos_cur && fos_rec_of(ctx, frameos_cur)) return JS_DupValue(ctx, frameos_cur->rec);
    return JS_NULL;
  case 1: {
    if (!r || argc < 3) return JS_UNDEFINED;
    if (JS_IsUndefined(r->deps)) {
      r->deps = JS_NewArray(ctx);
      if (JS_IsException(r->deps)) { r->deps = JS_UNDEFINED; return JS_EXCEPTION; }
    }
    int32_t n = 0;
    JSValue len = JS_GetPropertyStr(ctx, r->deps, "length");
    JS_ToInt32(ctx, &n, len);
    JS_FreeValue(ctx, len);
    /* Defined, not set: a set asks Array.prototype for a setter first. */
    JS_DefinePropertyValueUint32(ctx, r->deps, n, JS_DupValue(ctx, argv[2]), JS_PROP_C_W_E);
    return JS_UNDEFINED;
  }
  case 2:
    if (r) fos_mark(r);
    return JS_UNDEFINED;
  }
  return JS_UNDEFINED;
}

/* After an out-of-memory abort (a longjmp out of the calls running): the
   components it jumped out of run no more. */
static void frameos_memo_abandon(void) {
  frameos_cur = NULL;
  fos_reading = 0;
}

/* memo(Component), as React's: in a tree its element runs again only with
   props that are not shallow-equal to the last ones (frameos_tree_child).
   Called as a function, or where no tree keeps it (a drawing, an app's own
   tests), it is the component. */
static JSValue frameos_memo_call(JSContext *ctx, JSValueConst this_val, int argc,
                                 JSValueConst *argv, int magic, JSValue *func_data) {
  (void)this_val; (void)magic;
  return JS_Call(ctx, func_data[0], JS_UNDEFINED, argc > 0 ? 1 : 0, argv);
}

static JSValue frameos_memo(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val;
  JSValueConst component = argc > 0 ? argv[0] : JS_UNDEFINED;
  JSValue fn = JS_NewCFunctionData(ctx, frameos_memo_call, 1, 0, 1, &component);
  /* What it wraps, for a tree: there memo() is the comparison alone. */
  if (!JS_IsException(fn))
    JS_DefinePropertyValueStr(ctx, fn, "__frameosMemo", JS_DupValue(ctx, component), 0);
  return fn;
}

/* ---------------------------------------------------------------------------
   The retained tree (docs/jsx-ui.md "The retained tree").

   An app whose config.json says "jsx": "tree" keeps what it rendered: the
   factory above leaves its function components as elements, and the tree
   is the components, get() its root. The reader (jsx.nim treeRead) reads a
   component's output and asks here for each component it holds
   (frameos_tree_child): the one that stood there with that function, by its
   key in its list, else by its place, and whether it runs: new, its own
   state set (the hooks below), a signal() it read set, or new props (the
   same props object, or memo()'s equal props, are not). An element is no
   fiber: the reader keeps its node.

   A handler is found through its component, never by a number a render
   gave it alone: a component's handlers are numbered in blocks of 32 of the
   tree's table (frameos_tree_block), and a new arrow function each render
   changes no node.

   Scene code is untrusted here as above: a props object can be a proxy, a
   component can throw, and anything called can call back in. So a tree is
   never read while it is being read (busy), a reading that stopped half way
   starts over (broken), what a fiber holds is a reference of its own, and
   the tree's object is held for as long as a reading lasts (the app can
   drop its entry from inside).
   ------------------------------------------------------------------------ */
#define FOS_DIRTY_BELOW 4 /* a component at or under it is to run again */
#define FOS_MEMO 8        /* a memo()'d component: new props, or it stays */
#define FOS_PROVIDER 16   /* a context's Provider: another value runs what read it */
#define FOS_MARKED 32     /* marked to run again before it had a record (frameos_tree_mark) */
#define FOS_EFFECT_BELOW 128 /* a component at or under it has an effect to run */
#define FOS_MAX_FIBERS 20000 /* jsx.nim MaxNodes */

static uint32_t frameos_tree_serial = 0;
static JSClassID frameos_tree_class_id = 0;

static FosTree *fos_tree(JSValueConst v) {
  return JS_GetOpaque(v, frameos_tree_class_id);
}

static void fos_set(JSContext *ctx, JSValue *slot, JSValue v) {
  JSValue was = *slot;
  *slot = v;
  JS_FreeValue(ctx, was);
}

/* Its node, or one above it, is to be read again: up to the first fiber
   that says so already (one that is new is its maker's to report). */
/* The way up to a marked component, so a reading finds it. */
static void fos_mark_up(FosFiber *f) {
  frameos_dirty_marks++;
  for (; f && !(f->flags & FOS_DIRTY_BELOW); f = f->parent) f->flags |= FOS_DIRTY_BELOW;
  if (!frameos_cur && !fos_reading && frameos_tree_wake) frameos_tree_wake();
}

/* A state or a signal of the component was set. */
static void fos_mark(FosMemoRec *r) {
  FosFiber *f = r->fiber;
  if (!f) return; /* it left the tree: a setter kept past its component */
  r->dirty = 1;
  fos_mark_up(f);
}

/* A cleanup to run once the reading is done; lost when there is no room. */
static void fos_queue_cleanup(JSContext *ctx, FosTree *t, JSValue fn) {
  if (t->ncleanups == t->cleanupCap) {
    int32_t cap = t->cleanupCap ? t->cleanupCap * 2 : 8;
    JSValue *grown = js_realloc(ctx, t->cleanups, sizeof(JSValue) * cap);
    if (!grown) { JS_FreeValue(ctx, fn); return; }
    t->cleanups = grown;
    t->cleanupCap = cap;
  }
  t->cleanups[t->ncleanups++] = fn;
}

/* `f` and what is under it, out of the tree already. With `ctx` its
   components leave their signals, which runs code: each is gone from the
   tree (no fiber, no hooks) before it does. Without (the tree's finalizer)
   nothing runs. */
static void fos_free(JSRuntime *rt, JSContext *ctx, FosTree *t, FosFiber *f) {
  for (FosFiber *c = f->child, *next; c; c = next) {
    next = c->sibling;
    fos_free(rt, ctx, t, c);
  }
  for (FosFiber *c = f->pending, *next; c; c = next) {
    next = c->sibling;
    fos_free(rt, ctx, t, c);
  }
  FosMemoRec *r = frameos_rec(f->rec);
  if (r) {
    /* Its effects' cleanups run once the reading is done; with no `ctx` (the
       tree goes with its interpreter) none can. */
    for (int32_t i = 0; ctx && i < r->neffects; i++) {
      int32_t e = r->effects[i] + 1;
      if (e < r->nhooks && JS_IsFunction(ctx, r->hooks[e])) fos_queue_cleanup(ctx, t, JS_DupValue(ctx, r->hooks[e]));
    }
    js_free_rt(rt, r->effects);
    r->effects = NULL;
    r->neffects = 0;
    r->fiber = NULL;
    JSValue *hooks = r->hooks;
    int32_t n = r->nhooks;
    r->hooks = NULL;
    r->nhooks = 0;
    for (int32_t i = 0; i < n; i++) JS_FreeValueRT(rt, hooks[i]);
    js_free_rt(rt, hooks);
    if (ctx) frameos_rec_unsubscribe(ctx, f->rec);
  }
  JS_FreeValueRT(rt, f->rec);
  for (int32_t i = 0; i < f->nblocks; i++) {
    int32_t b = f->blocks[i];
    t->blocks[b] = NULL;
    if (b < t->freeBlock) t->freeBlock = b;
    t->handlers--;
  }
  js_free_rt(rt, f->blocks);
  JS_FreeValueRT(rt, f->fns);
  if (f->slot >= 0) {
    /* For the reader to let its output go; without room to say so the
       output stays until the tree does. */
    if (t->ndead == t->deadCap) {
      int32_t cap = t->deadCap ? t->deadCap * 2 : 16;
      int32_t *grown = js_realloc_rt(rt, t->dead, sizeof(int32_t) * cap);
      if (grown) { t->dead = grown; t->deadCap = cap; }
    }
    if (t->ndead < t->deadCap) t->dead[t->ndead++] = f->slot;
  }
  JS_FreeValueRT(rt, f->type);
  JS_FreeValueRT(rt, f->props);
  js_free_rt(rt, f);
  t->count--;
}

static void fos_tree_finalizer(JSRuntime *rt, JSValue val) {
  FosTree *t = fos_tree(val);
  if (!t) return;
  if (t->root) fos_free(rt, NULL, t, t->root);
  for (int32_t i = 0; i < t->ncleanups; i++) JS_FreeValueRT(rt, t->cleanups[i]);
  js_free_rt(rt, t->cleanups);
  js_free_rt(rt, t->chunk);
  js_free_rt(rt, t->blocks);
  js_free_rt(rt, t->dead);
  JS_FreeAtomRT(rt, t->children);
  JS_FreeAtomRT(rt, t->type);
  JS_FreeAtomRT(rt, t->props);
  JS_FreeAtomRT(rt, t->key);
  JS_FreeAtomRT(rt, t->length);
  JS_FreeAtomRT(rt, t->ref);
  JS_FreeAtomRT(rt, t->look);
  js_free_rt(rt, t);
}

static void fos_mark_fibers(JSRuntime *rt, FosFiber *f, JS_MarkFunc *mark_func) {
  for (; f; f = f->sibling) {
    JS_MarkValue(rt, f->type, mark_func);
    JS_MarkValue(rt, f->props, mark_func);
    JS_MarkValue(rt, f->rec, mark_func);
    JS_MarkValue(rt, f->fns, mark_func);
    fos_mark_fibers(rt, f->child, mark_func);
    fos_mark_fibers(rt, f->pending, mark_func);
  }
}

static void fos_tree_gc_mark(JSRuntime *rt, JSValueConst val, JS_MarkFunc *mark_func) {
  FosTree *t = fos_tree(val);
  if (!t) return;
  fos_mark_fibers(rt, t->root, mark_func);
}

static JSClassDef frameos_tree_class = { "FrameOSTree", fos_tree_finalizer, fos_tree_gc_mark, NULL, NULL };

/* A component under `parent`, new; NULL with an exception thrown. */
static FosFiber *fos_new(JSContext *ctx, FosTree *t, FosFiber *parent, JSValueConst type) {
  FosFiber *f = js_mallocz(ctx, sizeof(FosFiber));
  if (!f) return NULL;
  f->parent = parent;
  f->slot = -1;
  f->fns = JS_UNDEFINED;
  f->type = JS_DupValue(ctx, type);
  f->props = JS_UNDEFINED;
  /* Its record (hooks, the signals it read) is made when it first needs one
     (fos_rec_of): a component with none costs its fiber alone. */
  f->rec = JS_UNDEFINED;
  if (JS_IsObject(type)) {
    /* memo(Component) is the comparison here, and the component what runs. */
    JSValue inner = JS_GetPropertyStr(ctx, type, "__frameosMemo");
    if (JS_IsFunction(ctx, inner)) f->flags |= FOS_MEMO;
    JS_FreeValue(ctx, inner);
    JSValue mark = JS_GetPropertyStr(ctx, type, "__frameosContext");
    if (JS_ToBool(ctx, mark) > 0) f->flags |= FOS_PROVIDER;
    JS_FreeValue(ctx, mark);
  }
  t->count++;
  return f;
}

/* What runs for the component at `f`: its function, or memo()'s inner one.
   A reference of the caller's. */
static JSValue fos_function(JSContext *ctx, FosFiber *f) {
  if (f->flags & FOS_MEMO) {
    JSValue inner = JS_GetPropertyStr(ctx, f->type, "__frameosMemo");
    if (JS_IsFunction(ctx, inner)) return inner;
    JS_FreeValue(ctx, inner);
  }
  return JS_DupValue(ctx, f->type);
}

/* The record of the component at `f`, made at its first need (a hook, a
   signal read, a context read): borrowed from the fiber, NULL when there is
   no room. */
static FosMemoRec *fos_rec_of(JSContext *ctx, FosFiber *f) {
  if (JS_IsUndefined(f->rec)) {
    JSValue rec = frameos_rec_new(ctx);
    if (JS_IsException(rec)) {
      JS_FreeValue(ctx, JS_GetException(ctx));
      return NULL;
    }
    f->rec = rec;
    frameos_rec(rec)->fiber = f;
  }
  return frameos_rec(f->rec);
}

/* The components under a Provider that read a context, marked to run again. */
static void fos_mark_readers(FosFiber *f) {
  for (; f; f = f->sibling) {
    FosMemoRec *r = frameos_rec(f->rec);
    if (r && r->readsContext) fos_mark(r);
    fos_mark_readers(f->child);
    fos_mark_readers(f->pending);
  }
}

/* Its output is about to be read (jsx.nim): what it had are its components
   not found yet, each taken back where it stands now (frameos_tree_child). */
void frameos_tree_children_begin(FosFiber *f) {
  /* A reading stopped half way left some pending: they stay with the rest. */
  FosFiber *last = f->child;
  if (last) {
    while (last->sibling) last = last->sibling;
    last->sibling = f->pending;
    f->pending = f->child;
  }
  f->child = NULL;
  f->tail = NULL;
}

/* Its output was read: the components that were in it before and are not
   now leave the tree (their effects' cleanups run once the reading is done). */
void frameos_tree_children_end(JSContext *ctx, JSValueConst tree, FosFiber *f) {
  FosTree *t = fos_tree(tree);
  FosFiber *gone = f->pending;
  f->pending = NULL;
  f->tail = NULL;
  for (FosFiber *next; gone; gone = next) {
    next = gone->sibling;
    gone->sibling = NULL;
    if (t) fos_free(JS_GetRuntime(ctx), ctx, t, gone);
  }
}

static uint64_t fos_mix(uint64_t h, uint64_t v) {
  return (h ^ v) * 1099511628211ull;
}

/* The component written as type with `props` at `index` of a list of the
   output of `parent` (jsx.nim says which list, as a number): the one that
   stood there with that function, by its key in the list when it has one,
   else by its place, or a new one. *run says whether it is to run: new,
   marked (its state, a signal it read), or new props that memo() does not
   find the same. NULL with an exception thrown (*run -1: a key's toString
   can throw), or with none when the tree is full. */
FosFiber *frameos_tree_child(JSContext *ctx, JSValueConst tree, FosFiber *parent, JSValueConst type,
                             JSValueConst props, uint64_t list, uint32_t index, int *run) {
  FosTree *t = fos_tree(tree);
  *run = 0;
  if (!t || !parent) return NULL;
  uint64_t place = fos_mix(list, (uint64_t)index + 1);
  JSValue key = JS_GetProperty(ctx, props, t->key);
  if (!JS_IsUndefined(key) && !JS_IsNull(key)) {
    size_t n;
    const char *text = JS_ToCStringLen(ctx, &n, key);
    if (!text) {
      JS_FreeValue(ctx, key);
      *run = -1;
      return NULL;
    }
    uint64_t k = 0x6b6579;
    for (size_t i = 0; i < n; i++) k = fos_mix(k, (uint8_t)text[i]);
    JS_FreeCString(ctx, text);
    place = fos_mix(list, k);
  }
  JS_FreeValue(ctx, key);
  FosFiber *f = parent->pending, *before = NULL;
  for (; f; before = f, f = f->sibling)
    if (f->place == place && JS_StrictEq(ctx, f->type, type)) break;
  int fresh = !f;
  if (f) {
    if (before) before->sibling = f->sibling;
    else parent->pending = f->sibling;
    f->sibling = NULL;
  } else {
    if (t->count >= FOS_MAX_FIBERS) return NULL;
    f = fos_new(ctx, t, parent, type);
    if (!f) {
      *run = -1;
      return NULL;
    }
    f->place = place;
  }
  if (parent->tail) parent->tail->sibling = f;
  else parent->child = f;
  parent->tail = f;
  FosMemoRec *r = frameos_rec(f->rec);
  int marked = (r && r->dirty) || (f->flags & FOS_MARKED);
  if (!fresh && !marked) {
    /* The same element as last time: the same subtree (what a component under
       it set is the settling's to run). */
    if (JS_IsObject(f->props) && JS_VALUE_GET_PTR(f->props) == JS_VALUE_GET_PTR(props)) return f;
    if ((f->flags & FOS_MEMO) && frameos_same_props(ctx, f->props, props)) return f;
  }
  /* A Provider whose value is another: what reads it under it runs again. */
  if (!fresh && (f->flags & FOS_PROVIDER)) {
    JSValue was = JS_GetPropertyStr(ctx, f->props, "value"), now = JS_GetPropertyStr(ctx, props, "value");
    if (!JS_SameValue(ctx, was, now)) fos_mark_readers(f->child);
    JS_FreeValue(ctx, was);
    JS_FreeValue(ctx, now);
  }
  fos_set(ctx, &f->props, JS_DupValue(ctx, props));
  *run = 1;
  return f;
}

/* The component at `f`, run with its props: what it returns (the caller's),
   or an exception. */
JSValue frameos_tree_run(JSContext *ctx, FosFiber *f) {
  JSValue rec = JS_DupValue(ctx, f->rec);
  FosMemoRec *r = frameos_rec(rec);
  f->flags &= (uint8_t)~FOS_MARKED;
  if (r) {
    /* It leaves every signal it read: this run reads them again. */
    frameos_rec_unsubscribe(ctx, rec);
    r->dirty = 0;
    r->cursor = 0;
  }
  JSValue fn = fos_function(ctx, f), arg = JS_DupValue(ctx, f->props);
  FosFiber *up = frameos_cur;
  frameos_cur = f;
  JSValue made = JS_Call(ctx, fn, JS_UNDEFINED, 1, (JSValueConst *)&arg);
  frameos_cur = up;
  JS_FreeValue(ctx, fn);
  JS_FreeValue(ctx, arg);
  /* Its props go once it ran where nothing runs it alone or compares them
     (no hook, no signal or context read, no memo(), no Provider): they hold
     the elements its parent made, which the reading lets go of as the
     classic walk does. */
  /* (Its record, made by a hook or a read in the run, is the fiber's.) */
  r = frameos_rec(f->rec);
  if (!JS_IsException(made) && f->parent && !(f->flags & (FOS_MEMO | FOS_PROVIDER)) &&
      (!r || (!r->nhooks && !r->readsContext && JS_IsUndefined(r->deps))))
    fos_set(ctx, &f->props, JS_UNDEFINED);
  JS_FreeValue(ctx, rec);
  return made;
}

/* Whether the component at `f` is marked to run (its state, a signal it read). */
int frameos_tree_marked(FosFiber *f) {
  FosMemoRec *r = frameos_rec(f->rec);
  return (r && r->dirty) || (f->flags & FOS_MARKED);
}

/* Marks the component at `f` to run again at a whole reading (a picture its
   output names by a ref, another theme). One that let its props go once it
   ran (nothing runs it alone: frameos_tree_run) runs from the nearest one
   above it that kept them, which hands it new ones; under get(), which runs
   at every whole reading, nothing needs a mark. */
void frameos_tree_mark(FosFiber *f) {
  while (f->parent && JS_IsUndefined(f->props)) f = f->parent;
  if (!f->parent) return;
  FosMemoRec *r = frameos_rec(f->rec);
  if (r) {
    fos_mark(r);
  } else {
    f->flags |= FOS_MARKED;
    fos_mark_up(f);
  }
}

/* The cleanups of the components that left, in the order they left. */
static int fos_run_cleanups(JSContext *ctx, FosTree *t, int *ran) {
  int err = 0;
  while (t->ncleanups > 0) {
    JSValue *list = t->cleanups;
    int32_t n = t->ncleanups;
    t->cleanups = NULL;
    t->ncleanups = 0;
    t->cleanupCap = 0;
    for (int32_t i = 0; i < n; i++) {
      if (!err) {
        JSValue done = JS_Call(ctx, list[i], JS_UNDEFINED, 0, NULL);
        if (JS_IsException(done)) err = -1;
        JS_FreeValue(ctx, done);
        (*ran)++;
      }
      JS_FreeValue(ctx, list[i]);
    }
    js_free(ctx, list);
  }
  return err;
}

/* The effects to run at and under `f`: a component's after its children's,
   as React runs them, each after the cleanup the effect returned last time. */
static int fos_run_effects(JSContext *ctx, FosTree *t, FosFiber *f, int *ran) {
  if (!(f->flags & FOS_EFFECT_BELOW)) return 0;
  f->flags &= (uint8_t)~FOS_EFFECT_BELOW;
  for (FosFiber *c = f->child; c; c = c->sibling)
    if (fos_run_effects(ctx, t, c, ran) < 0) return -1;
  JSValue rec = JS_DupValue(ctx, f->rec);
  FosMemoRec *r = frameos_rec(rec);
  int err = 0;
  for (int32_t i = 0; r && i < r->neffects && !err; i++) {
    int32_t e = r->effects[i];
    if (!r->fiber || e + 2 >= r->nhooks || !JS_IsFunction(ctx, r->hooks[e + 2])) continue;
    JSValue fn = r->hooks[e + 2], cleanup = r->hooks[e + 1];
    r->hooks[e + 2] = JS_UNDEFINED;
    r->hooks[e + 1] = JS_UNDEFINED;
    (*ran)++;
    if (JS_IsFunction(ctx, cleanup)) {
      JSValue done = JS_Call(ctx, cleanup, JS_UNDEFINED, 0, NULL);
      if (JS_IsException(done)) err = -1;
      JS_FreeValue(ctx, done);
    }
    JS_FreeValue(ctx, cleanup);
    if (!err) {
      JSValue got = JS_Call(ctx, fn, JS_UNDEFINED, 0, NULL);
      if (JS_IsException(got)) err = -1;
      else if (r->fiber && e + 1 < r->nhooks && JS_IsFunction(ctx, got)) {
        fos_set(ctx, &r->hooks[e + 1], got);
        got = JS_UNDEFINED;
      }
      JS_FreeValue(ctx, got);
    }
    JS_FreeValue(ctx, fn);
  }
  JS_FreeValue(ctx, rec);
  return err;
}

/* A reading begins: no second inside the first. 0 with an exception thrown. */
int frameos_tree_begin(JSContext *ctx, JSValueConst tree) {
  FosTree *t = fos_tree(tree);
  if (!t || t->busy) {
    JS_ThrowInternalError(ctx, "this UI is being rendered already");
    return 0;
  }
  t->busy = 1;
  fos_reading++;
  return 1;
}

void frameos_tree_end(JSValueConst tree) {
  FosTree *t = fos_tree(tree);
  if (t && t->busy) {
    t->busy = 0;
    fos_reading--;
  }
}

/* The effects due, once what the reading marked has run: the cleanups of
   the components that left, then each component's, children first. */
int frameos_tree_effects(JSContext *ctx, JSValueConst tree, int *ran) {
  FosTree *t = fos_tree(tree);
  if (!t) return 0;
  if (fos_run_cleanups(ctx, t, ran) < 0) return -1;
  return fos_run_effects(ctx, t, t->root, ran);
}

/* The block the handler numbered `nth` of the output of the component at
   `f` is in, taken when it has none (a node says block * 32 + nth % 32, below
   the numbers the UI keeps for its keyboard, its options and its links);
   -1 when there is no room. */
int32_t frameos_tree_block(JSContext *ctx, JSValueConst tree, FosFiber *f, int32_t nth) {
  FosTree *t = fos_tree(tree);
  int32_t need = nth / 32;
  if (!t || nth < 0) return -1;
  while (f->nblocks <= need) {
    int32_t at = t->freeBlock;
    while (at < t->nblocks && t->blocks[at]) at++;
    if (at == t->nblocks) {
      int32_t cap = t->nblocks ? t->nblocks * 2 : 16;
      if (cap > 16384) return -1;
      FosFiber **grown = js_realloc(ctx, t->blocks, sizeof(FosFiber *) * cap);
      if (!grown) return -1;
      t->blocks = grown;
      int32_t *chunk = js_realloc(ctx, t->chunk, sizeof(int32_t) * cap);
      if (!chunk) return -1;
      t->chunk = chunk;
      memset(grown + t->nblocks, 0, sizeof(FosFiber *) * (cap - t->nblocks));
      t->nblocks = cap;
    }
    int32_t *mine = js_realloc(ctx, f->blocks, sizeof(int32_t) * (f->nblocks + 1));
    if (!mine) return -1;
    f->blocks = mine;
    t->blocks[at] = f;
    t->chunk[at] = f->nblocks;
    f->blocks[f->nblocks++] = at;
    t->freeBlock = at + 1;
    t->handlers++;
  }
  return f->blocks[need];
}

/* The handlers the output of the component at `f` was read with (a JS array,
   taken; undefined for none), `count` of them: the blocks past them go. */
void frameos_tree_set_handlers(JSContext *ctx, JSValueConst tree, FosFiber *f, JSValue fns, int32_t count) {
  FosTree *t = fos_tree(tree);
  if (count == 0) {
    JS_FreeValue(ctx, fns);
    fns = JS_UNDEFINED;
  } else if (JS_IsObject(fns)) {
    /* The list written over: what stood past its handlers goes. */
    JS_SetPropertyStr(ctx, fns, "length", JS_NewInt32(ctx, count));
  }
  fos_set(ctx, &f->fns, fns);
  int32_t keep = (count + 31) / 32;
  while (t && f->nblocks > keep) {
    int32_t b = f->blocks[--f->nblocks];
    t->blocks[b] = NULL;
    if (b < t->freeBlock) t->freeBlock = b;
    t->handlers--;
  }
}

/* What an element (its tag and props) says, hashed, as jsx.nim's element()
   reads it (own enumerable names in their order; not children or key;
   null and undefined say nothing), its handlers (on + a capital) and its ref numbered
   into the output's list of the component at f as element() numbers them:
   in *fns at *nfns on, each taking its block (frameos_tree_block). Odd; its
   bit 2 says the element has a look (a theme dresses it). 0 when the props
   say what a hash cannot (an object: a picture by its ref, points={[...]}; a
   <Scene>), and then nothing is numbered: element() reads them. With no tree,
   `drawing` (the names children and look): an element of a drawing, which has
   no handlers or refs (element() reads none: a function says nothing), its
   key hashed with the rest, and no look (0: read in full). */
uint64_t frameos_tree_props(JSContext *ctx, JSValueConst tree, FosFiber *f, JSValueConst type, JSValueConst props,
                            JSValue *fns, int32_t *nfns, const JSAtom *drawing) {
  JSPropertyEnum *tab;
  uint32_t count;
  size_t n;
  const char *tag = JS_ToCStringLen(ctx, &n, type);
  if (!tag) {
    JS_FreeValue(ctx, JS_GetException(ctx));
    return 0;
  }
  uint64_t h = 0xcbf29ce484222325ull;
  for (size_t k = 0; k < n; k++) h = fos_mix(h, (uint8_t)tag[k]);
  int scene = !strcmp(tag, "Scene") || !strcmp(tag, "yield");
  JS_FreeCString(ctx, tag);
  if (scene || !JS_IsObject(props) ||
      JS_GetOwnPropertyNames(ctx, &tab, &count, props, JS_GPN_STRING_MASK | JS_GPN_ENUM_ONLY) < 0) {
    JS_FreeValue(ctx, JS_GetException(ctx));
    return 0;
  }
  int32_t first = *nfns;
  int dressed = 0;
  FosTree *t = drawing ? NULL : fos_tree(tree);
  int named = t || drawing;
  JSAtom kids = t ? t->children : named ? drawing[0] : 0, keyName = t ? t->key : 0;
  for (uint32_t i = 0; named && i < count && h; i++) {
    /* A name by its atom: one name is one atom while it is in use, and
       the elements' names are the app's code's. */
    JSAtom atom = tab[i].atom;
    if (atom == kids || atom == keyName) continue;
    if (!t && atom == drawing[1]) {
      h = 0;
      continue;
    }
    if (t && atom == t->ref) {
      /* ref={r} (useRef's object, or a function): numbered with the handlers,
         as element() numbers it, and the box the layout gives the node is set
         on it (jsx.nim treeRefs). Anything else is no ref. */
      JSValue v = JS_GetProperty(ctx, props, atom);
      if (JS_IsException(v)) {
        h = 0;
      } else if (JS_IsObject(v)) {
        int32_t nth = *nfns;
        if (frameos_tree_block(ctx, tree, f, nth) >= 0) {
          if (JS_IsUndefined(*fns)) *fns = JS_NewArray(ctx);
          if (JS_IsObject(*fns) && JS_SetPropertyUint32(ctx, *fns, (uint32_t)nth, JS_DupValue(ctx, v)) >= 0) {
            (*nfns)++;
            h = fos_mix(h, 0x60000ull + (uint64_t)nth);
          }
        }
      }
      JS_FreeValue(ctx, v);
      continue;
    }
    if (t && atom == t->look) dressed = 1;
    h = fos_mix(h, 0x50000ull + atom);
    JSValue v = JS_GetProperty(ctx, props, atom);
    if (JS_IsException(v)) {
      h = 0;
    } else if (JS_IsFunction(ctx, v)) {
      if (!t) {
        JS_FreeValue(ctx, v);
        continue;
      }
      const char *name = JS_AtomToCString(ctx, atom);
      int handler = name && name[0] == 'o' && name[1] == 'n' && name[2] >= 'A' && name[2] <= 'Z';
      JS_FreeCString(ctx, name);
      if (handler) {
        int32_t nth = *nfns;
        if (frameos_tree_block(ctx, tree, f, nth) >= 0) {
          if (JS_IsUndefined(*fns)) *fns = JS_NewArray(ctx);
          if (JS_IsObject(*fns) && JS_SetPropertyUint32(ctx, *fns, (uint32_t)nth, JS_DupValue(ctx, v)) >= 0) {
            (*nfns)++;
            h = fos_mix(h, 0x10000ull + (uint64_t)nth);
          }
        }
      }
    } else if (JS_IsObject(v)) {
      h = 0;
    } else if (JS_IsString(v)) {
      size_t n;
      const char *text = JS_ToCStringLen(ctx, &n, v);
      if (!text) h = 0;
      else {
        h = fos_mix(h, 0x20000ull + n);
        for (size_t k = 0; k < n; k++) h = fos_mix(h, (uint8_t)text[k]);
        JS_FreeCString(ctx, text);
      }
    } else if (JS_IsNumber(v)) {
      double d;
      uint64_t bits;
      JS_ToFloat64(ctx, &d, v);
      if (d == 0) d = 0; /* -0 says "0" */
      memcpy(&bits, &d, sizeof bits);
      h = fos_mix(fos_mix(h, 0x30000ull), bits);
    } else if (JS_IsBool(v)) {
      h = fos_mix(h, JS_ToBool(ctx, v) ? 0x40001ull : 0x40000ull);
    }
    JS_FreeValue(ctx, v);
  }
  if (!named) h = 0;
  for (uint32_t i = 0; i < count; i++) JS_FreeAtom(ctx, tab[i].atom);
  js_free(ctx, tab);
  if (!h) *nfns = first; /* element() numbers them: the same slots, again */
  return h ? ((h | 1) & ~2ull) | (dressed ? 2 : 0) : 0; /* 0 says nothing a hash can */
}

/* The tree of `holder` (an app's entry in the prelude's __frameosApps), made
   when it has none: a reference of the caller's, undefined when there is
   none to be had. */
static JSValue frameos_tree_value(JSContext *ctx, JSValueConst holder) {
  if (!JS_IsObject(holder)) return JS_UNDEFINED;
  JSValue tree = JS_GetPropertyStr(ctx, holder, "tree");
  if (fos_tree(tree)) return tree;
  JS_FreeValue(ctx, tree);
  JSRuntime *rt = JS_GetRuntime(ctx);
  if (frameos_tree_class_id == 0) JS_NewClassID(&frameos_tree_class_id);
  if (!JS_IsRegisteredClass(rt, frameos_tree_class_id) &&
      JS_NewClass(rt, frameos_tree_class_id, &frameos_tree_class) < 0)
    return JS_UNDEFINED;
  tree = JS_NewObjectClass(ctx, frameos_tree_class_id);
  FosTree *t = JS_IsException(tree) ? NULL : js_mallocz(ctx, sizeof(FosTree));
  if (t) {
    t->serial = ++frameos_tree_serial;
    t->children = JS_NewAtom(ctx, "children");
    t->type = JS_NewAtom(ctx, "type");
    t->props = JS_NewAtom(ctx, "props");
    t->key = JS_NewAtom(ctx, "key");
    t->length = JS_NewAtom(ctx, "length");
    t->ref = JS_NewAtom(ctx, "ref");
    t->look = JS_NewAtom(ctx, "look");
    JS_SetOpaque(tree, t);
    t->root = fos_new(ctx, t, NULL, JS_UNDEFINED);
  }
  if (!t || !t->root || JS_SetPropertyStr(ctx, holder, "tree", JS_DupValue(ctx, tree)) < 0) {
    JS_FreeValue(ctx, tree);
    JS_FreeValue(ctx, JS_GetException(ctx));
    return JS_UNDEFINED;
  }
  return tree;
}

/* The places its components' outputs had in a reader's list, forgotten. */
static void fos_slots_gone(FosFiber *f) {
  for (; f; f = f->sibling) {
    f->slot = -1;
    fos_slots_gone(f->child);
    fos_slots_gone(f->pending);
  }
}

/* A reader that has not read this tree last takes it (jsx.nim treeRead). The
   tree is an object of the app's entry, which scene code can take out, put
   back or put in another app's: the places its fibers name are in the list
   of the reader before. A new number, so that one starts over too. */
void frameos_tree_adopt(FosTree *t) {
  t->serial = ++frameos_tree_serial;
  t->ndead = 0;
  fos_slots_gone(t->root);
}

/* get() is about to run: it is the tree's root component, so its hooks and
   its signal reads are the root's. What ran before, for frameos_tree_leave. */
static FosFiber *frameos_tree_enter(JSContext *ctx, JSValueConst tree) {
  FosFiber *up = frameos_cur;
  FosTree *t = fos_tree(tree);
  if (t && !t->busy) {
    JSValue rec = JS_DupValue(ctx, t->root->rec);
    FosMemoRec *r = frameos_rec(rec);
    t->root->flags &= (uint8_t)~FOS_MARKED;
    if (r) {
      frameos_rec_unsubscribe(ctx, rec);
      r->dirty = 0;
      r->cursor = 0;
    }
    JS_FreeValue(ctx, rec);
    frameos_cur = t->root;
  }
  return up;
}

static void frameos_tree_leave(FosFiber *up) {
  frameos_cur = up;
}

/* No component of a tree is running for a while (the walker runs one of a
   drawing where it reads it): what was, for frameos_tree_leave. */
static FosFiber *frameos_tree_pause(void) {
  FosFiber *up = frameos_cur;
  frameos_cur = NULL;
  return up;
}

/* Whether a reading of the tree stopped half way (a component threw): the
   next starts over. set >= 0 says so. */
int frameos_tree_broken(JSValueConst tree, int set) {
  FosTree *t = fos_tree(tree);
  if (!t) return 0;
  if (set >= 0) t->broken = (uint8_t)set;
  return t->broken;
}

/* The handler a node's attribute names (jsx.nim: the element's block times
   32, plus which of its function props), from the props the element has
   now; undefined when it is gone. */
static JSValue frameos_tree_handler(JSContext *ctx, JSValueConst tree, int32_t id) {
  FosTree *t = fos_tree(tree);
  int32_t block = id >> 5, nth = id & 31;
  if (!t || block < 0 || block >= t->nblocks || !t->blocks[block]) return JS_UNDEFINED;
  FosFiber *f = t->blocks[block];
  if (!JS_IsObject(f->fns)) return JS_UNDEFINED;
  JSValue found = JS_GetPropertyUint32(ctx, f->fns, (uint32_t)(t->chunk[block] * 32 + nth));
  if (JS_IsException(found)) {
    JS_FreeValue(ctx, JS_GetException(ctx));
    return JS_UNDEFINED;
  }
  return found;
}

/* Whether `v` is an element a tree reads: {type: a tag or a function, props}. */
static int frameos_tree_element(JSContext *ctx, JSValueConst v) {
  if (!JS_IsObject(v) || JS_IsArray(ctx, v)) return 0;
  JSValue type = JS_GetPropertyStr(ctx, v, "type"), props = JS_GetPropertyStr(ctx, v, "props");
  int is = JS_IsObject(props) && (JS_IsString(type) || JS_IsFunction(ctx, type));
  JS_FreeValue(ctx, type);
  JS_FreeValue(ctx, props);
  return is;
}

/* Hooks, React's, for the component a tree is running (get() is one). A
   component's hooks are a list of values in the order it calls them; they
   live with its place in the tree, and with the interpreter: what must
   outlive it is the app's state or frameos.remember.
   useState(initial) and useReducer(reducer, initial, init): [value, set],
   the set the same function for the component's life; a set to another
   value marks the component, and it runs again, alone.
   useMemo(make, deps), useCallback(fn, deps), useRef(initial). */
static JSValue frameos_set_state(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv,
                                 int magic, JSValue *data) {
  (void)this_val;
  FosMemoRec *r = frameos_rec(data[0]);
  int32_t at = JS_VALUE_GET_INT(data[1]);
  JSValueConst given = argc > 0 ? argv[0] : JS_UNDEFINED;
  if (!r || !r->fiber || at + 2 + magic > r->nhooks) return JS_UNDEFINED;
  JSValue next;
  if (magic || JS_IsFunction(ctx, given)) {
    /* A reducer's (state, action), or set(previous => next). */
    JSValue args[2] = { JS_DupValue(ctx, r->hooks[at]), JS_DupValue(ctx, given) };
    JSValue fn = JS_DupValue(ctx, magic ? r->hooks[at + 2] : given);
    next = JS_Call(ctx, fn, JS_UNDEFINED, magic ? 2 : 1, (JSValueConst *)args);
    JS_FreeValue(ctx, fn);
    JS_FreeValue(ctx, args[0]);
    JS_FreeValue(ctx, args[1]);
    if (JS_IsException(next)) return next;
  } else {
    next = JS_DupValue(ctx, given);
  }
  if (!r->fiber || at >= r->nhooks || JS_SameValue(ctx, r->hooks[at], next)) {
    JS_FreeValue(ctx, next);
    return JS_UNDEFINED;
  }
  fos_set(ctx, &r->hooks[at], next);
  fos_mark(r);
  return JS_UNDEFINED;
}

static int fos_same_deps(JSContext *ctx, JSValueConst was, JSValueConst now) {
  if (!JS_IsArray(ctx, was) || !JS_IsArray(ctx, now)) return 0;
  int32_t a = 0, b = 0;
  JSValue la = JS_GetPropertyStr(ctx, was, "length"), lb = JS_GetPropertyStr(ctx, now, "length");
  JS_ToInt32(ctx, &a, la);
  JS_ToInt32(ctx, &b, lb);
  JS_FreeValue(ctx, la);
  JS_FreeValue(ctx, lb);
  int same = a == b;
  for (int32_t i = 0; same && i < a; i++) {
    JSValue va = JS_GetPropertyUint32(ctx, was, (uint32_t)i), vb = JS_GetPropertyUint32(ctx, now, (uint32_t)i);
    same = JS_SameValue(ctx, va, vb);
    JS_FreeValue(ctx, va);
    JS_FreeValue(ctx, vb);
  }
  return same;
}

static JSValue frameos_hook(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv, int magic) {
  (void)this_val;
  /* Its record is held by its fiber, which no reading frees under a call.
     With no component of a tree running (a drawing's component, an app's own
     tests calling get(), an app that keeps no tree) a hook is its first
     state, kept nowhere: a record of this call's own, whose setter sets
     nothing. */
  JSValue own = JS_UNDEFINED, rec;
  if (frameos_cur) {
    if (!fos_rec_of(ctx, frameos_cur)) return JS_ThrowOutOfMemory(ctx);
    rec = frameos_cur->rec;
  } else {
    own = frameos_rec_new(ctx);
    if (JS_IsException(own)) return own;
    rec = own;
  }
  FosMemoRec *r = frameos_rec(rec);
  JSValueConst a0 = argc > 0 ? argv[0] : JS_UNDEFINED, a1 = argc > 1 ? argv[1] : JS_UNDEFINED;
  /* Its slots: 0 useState [value, set], 1 useReducer [value, dispatch, reducer],
     2 useMemo and 3 useCallback [value, deps], 4 useRef [the object],
     5 useEffect [deps, the cleanup it returned, the effect to run]. */
  static const uint8_t slots[6] = { 2, 3, 2, 2, 1, 3 };
  int32_t at = r->cursor, n = slots[magic];
  int fresh = at + n > r->nhooks;
  if (fresh) {
    JSValue *grown = js_realloc(ctx, r->hooks, sizeof(JSValue) * (size_t)(at + n));
    if (!grown) return JS_EXCEPTION;
    for (int32_t i = r->nhooks; i < at + n; i++) grown[i] = JS_UNDEFINED;
    r->hooks = grown;
    r->nhooks = at + n;
  }
  r->cursor = at + n;
  JSValue made = JS_UNDEFINED;
  if (magic <= 1) {
    if (fresh) {
      if (magic == 0) made = JS_IsFunction(ctx, a0) ? JS_Call(ctx, a0, JS_UNDEFINED, 0, NULL) : JS_DupValue(ctx, a0);
      else made = argc > 2 && JS_IsFunction(ctx, argv[2]) ? JS_Call(ctx, argv[2], JS_UNDEFINED, 1, &a1)
                                                           : JS_DupValue(ctx, a1);
      if (!JS_IsException(made) && at + n <= r->nhooks) {
        JSValue data[2] = { rec, JS_NewInt32(ctx, at) };
        fos_set(ctx, &r->hooks[at], made);
        fos_set(ctx, &r->hooks[at + 1], JS_NewCFunctionData(ctx, frameos_set_state, 1, magic, 2, data));
        made = JS_UNDEFINED;
      }
    }
    if (!JS_IsException(made) && at + n <= r->nhooks) {
      if (magic == 1) fos_set(ctx, &r->hooks[at + 2], JS_DupValue(ctx, a0));
      made = JS_NewArray(ctx);
      if (!JS_IsException(made)) {
        JS_DefinePropertyValueUint32(ctx, made, 0, JS_DupValue(ctx, r->hooks[at]), JS_PROP_C_W_E);
        JS_DefinePropertyValueUint32(ctx, made, 1, JS_DupValue(ctx, r->hooks[at + 1]), JS_PROP_C_W_E);
      }
    }
  } else if (magic <= 3) {
    if (fresh || !fos_same_deps(ctx, r->hooks[at + 1], a1)) {
      made = magic == 2 ? JS_Call(ctx, a0, JS_UNDEFINED, 0, NULL) : JS_DupValue(ctx, a0);
      if (!JS_IsException(made) && at + n <= r->nhooks) {
        fos_set(ctx, &r->hooks[at], made);
        fos_set(ctx, &r->hooks[at + 1], JS_DupValue(ctx, a1));
        made = JS_UNDEFINED;
      }
    }
    if (!JS_IsException(made) && at + n <= r->nhooks) made = JS_DupValue(ctx, r->hooks[at]);
  } else if (magic == 4) {
    if (fresh) {
      made = JS_NewObject(ctx);
      if (!JS_IsException(made)) {
        JS_SetPropertyStr(ctx, made, "current", JS_DupValue(ctx, a0));
        fos_set(ctx, &r->hooks[at], made);
      }
    }
    if (!JS_IsException(made)) made = JS_DupValue(ctx, r->hooks[at]);
  } else if (frameos_cur && at + n <= r->nhooks) {
    /* useEffect(effect, deps): run once the tree is read (frameos_tree_begin),
       when it is new or a dep is another (no deps: every run). Where no tree
       runs the component nothing is: an effect has nowhere to be kept. */
    if (fresh) {
      int32_t *grown = js_realloc(ctx, r->effects, sizeof(int32_t) * (size_t)(r->neffects + 1));
      if (!grown) made = JS_EXCEPTION;
      else {
        r->effects = grown;
        r->effects[r->neffects++] = at;
      }
    }
    if (!JS_IsException(made) && JS_IsFunction(ctx, a0) &&
        (fresh || JS_IsUndefined(a1) || !fos_same_deps(ctx, r->hooks[at], a1))) {
      fos_set(ctx, &r->hooks[at], JS_DupValue(ctx, a1));
      fos_set(ctx, &r->hooks[at + 2], JS_DupValue(ctx, a0));
      for (FosFiber *f = frameos_cur; f && !(f->flags & FOS_EFFECT_BELOW); f = f->parent) f->flags |= FOS_EFFECT_BELOW;
    }
  }
  /* A hook that threw as it was made is not one: its next call makes it. */
  if (JS_IsException(made) && fresh && r->nhooks >= at) {
    for (int32_t i = at; i < r->nhooks; i++) JS_FreeValue(ctx, r->hooks[i]);
    r->nhooks = at;
  }
  JS_FreeValue(ctx, own);
  return made;
}

/* createContext(defaultValue): {Provider}. <Ctx.Provider value={v}> gives `v`
   to every component under it that asks useContext(Ctx); one under no
   Provider gets the default. A Provider is a component that is its children. */
static JSValue frameos_provider(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv,
                                int magic, JSValue *data) {
  (void)this_val; (void)magic; (void)data;
  if (argc < 1 || !JS_IsObject(argv[0])) return JS_NULL;
  JSValue children = JS_GetPropertyStr(ctx, argv[0], "children");
  if (JS_IsUndefined(children)) return JS_NULL;
  return children;
}

static JSValue frameos_create_context(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val;
  JSValue c = JS_NewObject(ctx);
  if (JS_IsException(c)) return c;
  JSValue p = JS_NewCFunctionData(ctx, frameos_provider, 1, 0, 0, NULL);
  if (JS_IsException(p)) { JS_FreeValue(ctx, c); return p; }
  JS_DefinePropertyValueStr(ctx, p, "__frameosContext", JS_TRUE, 0);
  JS_DefinePropertyValueStr(ctx, c, "Provider", p, JS_PROP_C_W_E);
  JS_DefinePropertyValueStr(ctx, c, "__frameosDefault", JS_DupValue(ctx, argc > 0 ? argv[0] : JS_UNDEFINED), 0);
  return c;
}

/* useContext(Ctx): the value of the nearest Ctx.Provider above the component
   running, which runs it again when that value is another; the default
   with none (or with no tree running the component). */
static JSValue frameos_use_context(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val;
  if (argc < 1 || !JS_IsObject(argv[0])) return JS_UNDEFINED;
  JSValue provider = JS_GetPropertyStr(ctx, argv[0], "Provider");
  if (frameos_cur && JS_IsObject(provider)) {
    for (FosFiber *f = frameos_cur->parent; f; f = f->parent) {
      if (JS_IsObject(f->type) && JS_VALUE_GET_PTR(f->type) == JS_VALUE_GET_PTR(provider)) {
        FosMemoRec *me = fos_rec_of(ctx, frameos_cur);
        if (me) me->readsContext = 1;
        JS_FreeValue(ctx, provider);
        return JS_GetPropertyStr(ctx, f->props, "value");
      }
    }
  }
  JS_FreeValue(ctx, provider);
  return JS_GetPropertyStr(ctx, argv[0], "__frameosDefault");
}

static int frameos_install_native_jsx(JSContext *ctx) {
  JSValue global = JS_GetGlobalObject(ctx);
  JSValue fragment = JS_GetPropertyStr(ctx, global, "__frameosFragment");
  int ok = 0;
  if (JS_IsSymbol(fragment)) {
    JSValue fn = JS_NewCFunctionData(ctx, frameos_jsx_native, 2, 0, 1, &fragment);
    if (!JS_IsException(fn)) {
      ok = JS_SetPropertyStr(ctx, global, "__frameosJsx", fn) >= 0;
    }
  }
  if (ok) {
    JSValue memo = JS_NewCFunction(ctx, frameos_memo, "memo", 1);
    if (!JS_IsException(memo)) JS_SetPropertyStr(ctx, global, "memo", memo);
    /* What the prelude's signal() needs of the records (docs/jsx-ui.md "Signals"). */
    JS_SetPropertyStr(ctx, global, "__frameosSignal", JS_NewCFunction(ctx, frameos_signal_op, "__frameosSignal", 3));
    /* The hooks of a tree's components (above). */
    static const char *const hooks[7] = { "useState", "useReducer", "useMemo", "useCallback", "useRef", "useEffect",
                                          "useLayoutEffect" };
    for (int i = 0; i < 7; i++)
      JS_SetPropertyStr(ctx, global, hooks[i], JS_NewCFunctionMagic(ctx, frameos_hook, hooks[i], 2, JS_CFUNC_generic_magic,
                                                                     i < 6 ? i : 5));
    JS_SetPropertyStr(ctx, global, "createContext", JS_NewCFunction(ctx, frameos_create_context, "createContext", 1));
    JS_SetPropertyStr(ctx, global, "useContext", JS_NewCFunction(ctx, frameos_use_context, "useContext", 1));
  }
  JS_FreeValue(ctx, fragment);
  JS_FreeValue(ctx, global);
  return ok;
}
""".}

proc frameosInstallNativeJsx(ctx: ptr JSContext): cint {.importc: "frameos_install_native_jsx", nodecl.}

proc installNativeJsx*(js: QuickJS): bool =
  ## The C factory as `__frameosJsx` and the C `memo` in `js`, whose prelude
  ## defined `__frameosFragment`; false (the JavaScript ones stay) otherwise.
  frameosInstallNativeJsx(js.context) != 0

proc frameosMemoAbandon() {.importc: "frameos_memo_abandon", nodecl.}

proc memoAbandon*() =
  ## The memo()'d calls an out-of-memory abort jumped out of are running no
  ## more (app_runtime.abandonMidCallJsAppRuntimes): a signal read after it
  ## must not find one of them.
  frameosMemoAbandon()

var frameosDirtyMarks {.importc: "frameos_dirty_marks", nodecl.}: uint32

proc signalMarks*(): uint32 =
  ## How many components a signal() or a state set has marked since start: a
  ## handler that moved it set one (app_runtime.callJsxHandler).
  frameosDirtyMarks

# The retained tree (the C above, "The retained tree"). A tree is a JS object
# an app's entry holds; these take it as the value, held by the caller for as
# long as it works on it.

type
  FosFiber* {.importc: "FosFiber", nodecl.} = object
    ## A component of the tree (the root: get()).
    parent*, child*, sibling*: ptr FosFiber
    props*: JSValue
    fns*: JSValue ## its output's handlers as the last reading numbered them
    slot*: int32 ## its output in the reader's list, -1 before it is read
    flags*: uint8
  FosTree* {.importc: "FosTree", nodecl.} = object
    root*: ptr FosFiber
    childrenAtom* {.importc: "children".}, typeAtom* {.importc: "type".}, propsAtom* {.importc: "props".},
      lengthAtom* {.importc: "length".}: uint32 ## the names an element is read by, made once
    dead*: ptr UncheckedArray[int32]
    ndead*, handlers*: int32
    serial*: uint32

const
  FosDirtyBelow* = 4'u8 ## a component at or under it is to run again

proc frameosTreeValue(ctx: ptr JSContext, holder: JSValueConst): JSValue {.importc: "frameos_tree_value", nodecl.}
proc frameosTreeOf(tree: JSValueConst): ptr FosTree {.importc: "fos_tree", nodecl.}
proc frameosTreeEnter(ctx: ptr JSContext, tree: JSValueConst): pointer {.importc: "frameos_tree_enter", nodecl.}
proc frameosTreeLeave(up: pointer) {.importc: "frameos_tree_leave", nodecl.}
proc frameosTreePause(): pointer {.importc: "frameos_tree_pause", nodecl.}
proc frameosTreeHandler(ctx: ptr JSContext, tree: JSValueConst, id: int32): JSValue {.importc: "frameos_tree_handler", nodecl.}
proc frameosTreeElement(ctx: ptr JSContext, v: JSValueConst): cint {.importc: "frameos_tree_element", nodecl.}
proc treeBegin*(ctx: ptr JSContext, tree: JSValueConst): bool {.importc: "frameos_tree_begin", nodecl.}
  ## A reading of `tree` begins; false, with an exception, inside another.
proc treeEnd*(tree: JSValueConst) {.importc: "frameos_tree_end", nodecl.}
proc treeAdopt*(t: ptr FosTree) {.importc: "frameos_tree_adopt", nodecl.}
  ## Another reader takes `t`: its components' places are in no list yet.
proc treeChildrenBegin*(f: ptr FosFiber) {.importc: "frameos_tree_children_begin", nodecl.}
  ## `f`'s output is about to be read: what it had are its components not found yet.
proc treeChildrenEnd*(ctx: ptr JSContext, tree: JSValueConst, f: ptr FosFiber) {.importc: "frameos_tree_children_end", nodecl.}
  ## `f`'s output was read: the components not found in it leave the tree.
proc treeChild*(ctx: ptr JSContext, tree: JSValueConst, parent: ptr FosFiber, kind, props: JSValueConst,
    list: uint64, index: uint32, run: var cint): ptr FosFiber {.importc: "frameos_tree_child", nodecl.}
  ## The component written as `kind` at `index` of the list `list` of
  ## `parent`'s output (by its key there when it has one), and whether it is
  ## to run (1); nil with an exception pending (`run` -1), or with none (the
  ## tree is full).
proc treeRun*(ctx: ptr JSContext, f: ptr FosFiber): JSValue {.importc: "frameos_tree_run", nodecl.}
  ## The component at `f`, run: what it returned (the caller's), or an exception.
proc treeMarked*(f: ptr FosFiber): bool {.importc: "frameos_tree_marked", nodecl.}
proc treeMark*(f: ptr FosFiber) {.importc: "frameos_tree_mark", nodecl.}
proc treeEffects*(ctx: ptr JSContext, tree: JSValueConst, ran: var cint): cint {.importc: "frameos_tree_effects", nodecl.}
  ## The effects due run: -1 when one threw (pending). `ran` counts them.
proc treeBlock*(ctx: ptr JSContext, tree: JSValueConst, f: ptr FosFiber, nth: cint): cint {.importc: "frameos_tree_block", nodecl.}
  ## The block the handler numbered `nth` of `f`'s output is in: its node
  ## says block * 32 + nth mod 32. -1 when there is no room.
proc treeSetHandlers*(ctx: ptr JSContext, tree: JSValueConst, f: ptr FosFiber, fns: JSValue, count: cint) {.importc: "frameos_tree_set_handlers", nodecl.}
proc treeBroken*(tree: JSValueConst, mark: cint): bool {.importc: "frameos_tree_broken", nodecl.}
proc treeProps*(ctx: ptr JSContext, tree: JSValueConst, f: ptr FosFiber, kind, props: JSValueConst, fns: var JSValue,
    nfns: var int32, drawing: ptr JSAtom = nil): uint64 {.importc: "frameos_tree_props", nodecl.}
  ## What an element (its tag `kind` and its props) says, hashed, its
  ## handlers numbered into `fns` from `nfns` on (as element() numbers them);
  ## 0 where a hash cannot say it (an object, a look, a `<Scene>`), and then
  ## nothing is numbered.
  ## Whether a reading stopped half way (a component threw); `mark` >= 0 says so.
var
  frameosTreeHook {.importc: "frameos_tree_hook", nodecl.}: proc(): cint {.cdecl.}
  frameosTreeWake {.importc: "frameos_tree_wake", nodecl.}: proc() {.cdecl.}

proc treeValue*(ctx: ptr JSContext, holder: JSValueConst): JSValue =
  ## The tree of an app's entry, made when it has none: the caller's to free.
  ## Undefined when there is none to be had (the entry is gone).
  frameosTreeValue(ctx, holder)

proc treeOf*(tree: JSValueConst): ptr FosTree =
  ## The tree behind its value, for the reader; nil when it is not one.
  frameosTreeOf(tree)

proc treeEnter*(ctx: ptr JSContext, tree: JSValueConst): pointer =
  ## get() is about to run as the tree's root component: its hooks and signal
  ## reads are the root's until `treeLeave`, which takes what this returned.
  frameosTreeEnter(ctx, tree)

proc treeLeave*(up: pointer) =
  frameosTreeLeave(cast[pointer](up))

proc treePause*(): pointer =
  ## No component of a tree is running until `treeLeave`, which takes what
  ## this returned: the walker runs a drawing's component where it reads it,
  ## and that one's hooks are no hooks of get().
  frameosTreePause()

proc treeHandler*(ctx: ptr JSContext, tree: JSValueConst, id: int): JSValue =
  ## The handler a node of the tree names (`on-click="65"`: a block of its
  ## component's handlers times 32 and which of those), as that component's
  ## output was read last; undefined when it is gone.
  frameosTreeHandler(ctx, tree, id.int32)

proc treeElement*(ctx: ptr JSContext, v: JSValueConst): bool =
  ## Whether `v` is an element as a tree reads them: a component's too.
  frameosTreeElement(ctx, v) != 0

proc setTreeHooks*(keeps: proc(): cint {.cdecl.}, wake: proc() {.cdecl.}) =
  ## `keeps`: whether the app running now keeps a tree. `wake`: a component's
  ## state was set outside a render.
  frameosTreeHook = keeps
  frameosTreeWake = wake
