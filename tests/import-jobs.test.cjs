const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs"),vm=require("node:vm"),ts=require("typescript");
function load(fetch){
  const source=fs.readFileSync(require.resolve("../lib/import-jobs.ts"),"utf8");
  const code=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
  const mod={exports:{}};
  vm.runInNewContext(code,{module:mod,exports:mod.exports,fetch,Date,Error,Number,Math,Response});
  return mod.exports;
}
test("all-product text job sends an all_imports snapshot request without a ten-product limit",async()=>{
  const calls=[];
  const api=load(async(path,init)=>{
    calls.push({path,init});
    return Response.json({id:"job",total:120,status:"queued"});
  });
  const job=await api.requestImportJob("text","",{method:"POST",body:JSON.stringify({all_imports:true})});
  assert.equal(job.total,120);
  assert.equal(calls[0].path,"/api/product-ai/imports/text-jobs");
  assert.deepEqual(JSON.parse(calls[0].init.body),{all_imports:true});
});
test("rate limited polling respects Retry-After and never treats 429 as logout",async()=>{
  const api=load(async()=>Response.json({message:"Wait"},{status:429,headers:{"Retry-After":"25"}}));
  await assert.rejects(api.requestImportJob("cutout","/job"),error=>{
    assert.equal(error.status,429);assert.equal(api.pollingDelay(error,0),25000);return true;
  });
});
test("polling backs off on outages and stops on definitive authorization failures",()=>{
  const api=load();
  assert.equal(api.pollingDelay(new api.ImportJobError("unavailable",503),0),5000);
  assert.equal(api.pollingDelay(new api.ImportJobError("unavailable",503),2),20000);
  assert.equal(api.pollingDelay(new api.ImportJobError("unavailable",503),10),60000);
  assert.equal(api.pollingDelay(new api.ImportJobError("unauthorized",401),0),null);
  assert.equal(api.pollingDelay(new api.ImportJobError("blocked",403),0),null);
});
test("paused and pausing jobs retain controls and persisted progress",()=>{
  const api=load();
  for(const status of ["queued","running","pausing","paused","cancelling"])assert.equal(api.isImportJobActive({status}),true);
  for(const status of ["completed","completed_with_errors","cancelled"])assert.equal(api.isImportJobActive({status}),false);
});
test("cutout controls use a separate queue and propagate the abort signal",async()=>{
  let recorded;
  const controller=new AbortController();
  const api=load(async(path,init)=>{recorded={path,init};return Response.json({status:"pausing"});});
  const result=await api.requestImportJob("cutout","/job/pause",{method:"POST",signal:controller.signal});
  assert.equal(result.status,"pausing");assert.equal(recorded.path,"/api/product-ai/imports/cutout-jobs/job/pause");
  assert.equal(recorded.init.signal,controller.signal);
});

test("Shopify image panel exposes selected-only action and disables it without selection",()=>{
  const React=require("react"),{renderToStaticMarkup}=require("react-dom/server");
  const source=fs.readFileSync(require.resolve("../app/(dashboard)/import/ImportJobPanel.tsx"),"utf8");
  const code=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX}}).outputText;
  const mod={exports:{}};
  vm.runInNewContext(code,{module:mod,exports:mod.exports,require:name=>name==="@/lib/import-jobs"?load():require(name)});
  const props={kind:"shopify-image",selectedIds:[],totalImports:120,onFinished:async()=>{}};
  const empty=renderToStaticMarkup(React.createElement(mod.exports.default,props));
  assert.match(empty,/Create Shopify images/);
  assert.match(empty,/disabled=""/);
  assert.doesNotMatch(empty,/>[^<]*for all</);
  assert.match(empty,/no additional AI image-generation requests/);
  const selected=renderToStaticMarkup(React.createElement(mod.exports.default,{...props,selectedIds:["one","two"]}));
  assert.doesNotMatch(selected,/disabled=""/);
  assert.match(selected,/selected \(<!-- -->2<!-- -->\)|selected \(2\)|selected \([^)]*2[^)]*\)/);
});
test("selected Shopify image job sends only explicit IDs to its own endpoint",async()=>{
  let recorded;
  const api=load(async(path,init)=>{recorded={path,init};return Response.json({total:2,status:"queued"});});
  const result=await api.requestImportJob("shopify-image","",{method:"POST",body:JSON.stringify({record_ids:["one","two"]})});
  assert.equal(result.total,2);
  assert.equal(recorded.path,"/api/product-ai/imports/shopify-image-jobs");
  assert.deepEqual(JSON.parse(recorded.init.body),{record_ids:["one","two"]});
});
