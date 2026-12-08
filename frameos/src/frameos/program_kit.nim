## The scene programs' kit and their compiler (docs/scene-compiler.md), as
## JavaScript: both bytecode in the ESP32's image (tools/prelude_bytecode.nim),
## loaded by js_runtime/runtime.nim (`programKit`, `runSceneCompiler`).

const SceneCompilerJs* = staticRead("scene_compiler.js")
  ## The compiler (scene_compiler.js): a scene's graph, as
  ## scene_compiler.nim `compilerInput` writes it, to its program.

# What is the same in every program is not in it (scene_compiler.js): it is
# the kit below, evaluated once in each context programs run in
# (js_runtime/runtime.nim `programKit`, bytecode built into the ESP32's image)
# and handed to every program evaluated there. Parsing it in each program was most of a small
# scene's first load: ~105 µs of a three-node scene's 120 µs on a laptop,
# about 60 ms on an ESP32-S3.

const ProgramKit* = "\"use strict\";(N)=>{const T={a:0},\n" &
  # `T.a` is the node whose code runs, which a console line names.
  "__L=(l,a)=>N.L({event:\"interpreter:jsConsole\",level:l,nodeId:T.a,args:a});\n" &
  # What the snippets see.
  "return{console:{log:(...a)=>__L(\"log\",a),warn:(...a)=>__L(\"warn\",a),error:(...a)=>__L(\"error\",a)},\n" &
  "__S:new Proxy({},{get:(_,k)=>typeof k==\"string\"?N.st(k):undefined}),__C:new Proxy({},{get:(_,k)=>typeof k==\"string\"?N.cx(k):undefined}),__E:{},\n" &
  # The glue `G`, given the natives and its helpers, which read the
  # program's snippet table (`SN` where each snippet is, `SC` their texts).
  "glue(G,SN,SC){const{L,zv,v,j,ei}=N,MS=x=>x&&x.message||String(x),ST=x=>x&&(x.nimStack||x.stack)||String(x),\n" &
  # A location in the program, put back into the snippet it is in.
  "MAP=t=>String(t).replace(/<frameos:scene>:(\\d+)/g,(w,l)=>{for(const[a,b,n]of SN)if(l>=a&&l<=b)return n+\":\"+(l-a+1);return w}),\n" &
  # A snippet's error: logged with its location, and the zero of the type
  # its value was to have; `D` names the arguments defaulted on the way.
  "JE=(id,sr,x,ty,D)=>{const e={event:\"interpreter:jsError\",nodeId:id,message:MAP(MS(x)),stack:MAP(ST(x))};if(sr)e.sourceNodeId=sr;if(D){const p=[],a=[];for(let i=0;i<D.length;i+=2){const t=MS(D[i+1]);p.push(D[i]+\" failed: \"+(t.length>200?t.slice(0,200)+\"...\":t));a.push({arg:D[i],error:t})}e.message+=\" (defaulted inputs: \"+p.join(\"; \")+\")\";e.defaultedArgs=a}L(e);return zv(ty,1)},\n" &
  "I=(id,sr,f)=>{T.a=id;try{return v(f(),\"\")}catch(x){return JE(id,sr,x,\"\")}},X=(id,sr,f)=>{T.a=id;try{return[f()]}catch(x){JE(id,sr,x,\"\");return[null]}},A=H=>{const a={};for(const k in H)a[k]=j(H[k]);return a},\n" &
  # An input whose producer failed (kind 0 an app's wired input, 1 inline,
  # 2 a dispatch node's, 4 a scene node's): logged, and an app's image field
  # gets the error painted.
  "EI=(k,id,f,pr,x)=>{const e={event:[\"interpreter:setField:error\",\"interpreter:setField:error:inlineCode\",\"interpreter:dispatch:setField:error\",0,\"interpreter:setChildState:error\"][k],nodeId:id,input:f,error:MS(x),stacktrace:ST(x)};if(k==4)e.parentSceneId=1;if(k==1)e.code=SC[pr];else e.producer=pr;L(e);if(!k)ei(id,f,e.error)},\n" &
  # A code node's argument whose producer failed: its type's zero.
  "ZA=(id,a,pr,x,ty)=>{const h=zv(ty,0),e={event:\"interpreter:codeArg:error\",nodeId:id,arg:a,error:MS(x),stacktrace:ST(x),defaulted:true,defaultValue:j(h)};if(pr<0){e.event+=\":inlineCode\";e.code=SC[-1-pr]}else e.producer=pr;L(e);return h},\n" &
  "LE=(n,id,x)=>L({event:\"runEventInterpreted:error\",contextEvent:n,nodeId:id,error:MS(x),stacktrace:ST(x)}),NF=i=>L({event:\"interpreter:nodeNotFound\",nodeId:i}),CY=(id,V)=>L({event:\"interpreter:graph:cycle\",startNodeId:V.values().next().value,atNodeId:id}),XC=(id,k,m)=>{L({event:\"interpreter:cacheExpression:error\",nodeId:id,code:SC[k],error:m})},\n" &
  # Every listener filtered the event out: said, with the payload where the
  # event's may be logged (a key's never is, event_log.nim).
  "NL=(n,w)=>L({event:\"runEvent:noListenerMatched\",contextEvent:n,expected:w,error:'\"'+n+'\" reached the scene but every listener filtered it out'+(w.length?\" (nodes want \"+w.join(\", \")+\")\":\"\")},1);\n" &
  # The program apps (`ProgramApps`): `g` reads a field of the config `c`
  # with its default `d`, in its kind (s string, b bool as app_config reads
  # "true"/"yes", j JSON as it is, f a number, i/n an integer); `r` runs a
  # logic app, else a data app's value goes back as a handle. `P` is the
  # program, for logic/ifElse's branch (`scene.execNode` is `flow`).
  """let P;const AP=(k,c,r,nm)=>{const g=(f,t,d)=>{const x=c[f];if(x==null)return d;switch(t){case"s":return String(x);case"b":return typeof x=="string"?/^(true|1|yes|y)$/i.test(x):!!x;case"j":return x}const n=+x;return x===""||n!=n?d:t=="f"?n:Math.trunc(n)};
if(r)switch(k){case"logic/ifElse":{const n=g(g("condition","b",true)?"thenNode":"elseNode","n",0);if(n)P.flow(n)}return;
case"logic/breakIfRendering":if(N.ir())throw Error("Abording run because scene is rendering");return;
case"logic/nextSleepDuration":{const d=g("duration","f",0);N.ns(d);L({event:"log:"+nm,message:"Set sleep duration between renders to "+d+" seconds"})}return;
case"logic/setAsState":{const s=g("valueString","s",""),x=g("valueJson","j",null),y=g("stateKey","s","");if(s&&x!=null)return void L({event:"error:"+nm,error:"Both valueString and valueJson are set. Only one can be set."});if(x!=null)N.sw(y,x);else if(s)N.sw(y,s);if(g("debugLog","b",false))L({event:"log:"+nm+":setAsState",key:y,value:N.st(y)??null})}return}
else switch(k){case"data/log":{const x=g("inputJson","j",null);if(x!=null)L({event:"log:"+nm+":log",message:x});return v(x,"json")}
case"data/parseJson":{let x;try{x=JSON.parse(g("text","s",""))}catch(e){throw Error("Failed to parse JSON: "+e.message)}return v(x,"json")}
case"data/prettyJson":return v(JSON.stringify(g("json","j",null),null,g("prettify","b",true)?g("ident","i",2):0),"string")}
throw Error(r?"App '"+k+"' cannot be run; use get().":"Unknown app keyword: "+k)};
""" &
  "return P=G(N,{T,JE,I,X,A,EI,ZA,LE,NF,CY,XC,NL,AP})}}}\n"

