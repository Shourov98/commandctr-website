const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs"),vm=require("node:vm"),ts=require("typescript"),Module=require("node:module");
const source=fs.readFileSync(require.resolve("../app/(dashboard)/products/add/AddProductEditor.tsx"),"utf8");
const ast=ts.createSourceFile("editor.tsx",source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
const functions={};
function visit(node){
 if(ts.isFunctionDeclaration(node)&&node.name){
  const name=node.name.getText(ast),text=node.getText(ast);
  if(name==="imageUrlFor"&&text.includes("currentImportRecordId"))functions.preview=text;
  if(name==="fetchSourceImageAsFile")functions.fetchSource=text;
  if(name==="applyImportRecord")functions.apply=text;
 }
 ts.forEachChild(node,visit);
}
visit(ast);
assert(functions.preview&&functions.fetchSource&&functions.apply);
const utility=new Module(__filename);
utility._compile(ts.transpileModule(fs.readFileSync(require.resolve("../lib/amazon-ai.ts"),"utf8"),{
 compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}
}).outputText,__filename);
const {productImageUrl,importImageUrl}=utility.exports;
function load(name,context){
 const compiled=ts.transpileModule(functions[name]+"\nmodule.exports="+({preview:"imageUrlFor",fetchSource:"fetchSourceImageAsFile",apply:"applyImportRecord"}[name])+";",{
  compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}
 }).outputText;
 const mod={exports:{}};
 vm.runInNewContext(compiled,{module:mod,exports:mod.exports,productImageUrl,importImageUrl,File,Response,fetch,...context});
 return mod.exports;
}
test("import source CDN URL and local cutout/Shopify images use the import owner endpoint",()=>{
 const images={
  source:{absolute_path:"https://cdn.dummyjson.com/product-images/soap.webp"},
  transparent_cutout:{absolute_path:"/server/output/import-cutouts/id/cutout.png"},
  shopify:{absolute_path:"/server/output/import-shopify-images/id/images/shopify.png"}
 };
 const image=load("preview",{isImportMode:true,currentImportRecordId:"import-1",productId:"different-product",
   imageRevision:"saved:2",draft:{images}});
 for(const [kind,asset]of Object.entries(images)){
  assert.equal(image(asset.absolute_path,kind),"/api/product-ai/imports/products/import-1/image?kind="+kind+"&v=saved%3A2");
  assert.equal(image(asset.absolute_path),image(asset.absolute_path,kind));
 }
 assert.equal(image("/not-a-saved-asset"),null);
});
test("explicit image kind disambiguates two import assets with the same path",()=>{
 const image=load("preview",{isImportMode:true,currentImportRecordId:"import-1",productId:null,
   imageRevision:"",draft:{images:{source:{absolute_path:"same"},shopify:{absolute_path:"same"}}}});
 assert.equal(image("same","shopify"),"/api/product-ai/imports/products/import-1/image?kind=shopify");
});
test("ordinary product previews keep the normal authenticated product route",()=>{
 const image=load("preview",{isImportMode:false,currentImportRecordId:null,productId:"product-1",
   imageRevision:"new",draft:{images:{}}});
 assert.equal(image("/output/source.png","source"),"/api/product-ai/products/product-1/image?path=%2Foutput%2Fsource.png&v=new");
});
test("source file reloads use import identity even if a normal product ID is present",async()=>{
 let requested;
 const read=load("fetchSource",{fetch:async url=>{
  requested=url;return new Response(new Uint8Array([1,2,3]),{headers:{"Content-Type":"image/webp"}});
 }});
 const image=await read("https://cdn.dummyjson.com/soap.webp","source.png",undefined,"wrong-product","import-1");
 assert.equal(requested,"/api/product-ai/imports/products/import-1/image?kind=source");
 assert.equal(image.name,"source.webp");assert.equal(image.type,"image/webp");
});
test("loading an import uses authoritative image paths and refreshes their revision",()=>{
 let applied,revision;
 const noop=()=>{};
 const apply=load("apply",{
  draft:{images:{source:{absolute_path:"/stale/source.png"},transparent_cutout:{absolute_path:"/stale/cutout.png"}}},
  setImportRecordId:noop,setImageRevision:value=>revision=value,setDraft:value=>applied=value,
  setVariantsByMarket:noop,setSourceTitle:noop,setPublishVendor:noop,setPublishPrice:noop,
  setPublishDescription:noop,setPublishSku:noop,clearPricingSnapshot:noop,setDraftSaveState:noop,setStatusMessage:noop,
  activeMarket:"shopify",
 });
 apply({id:"new-import",updated_at:"current-revision",variants:{},
   product:{core:{source_title:"Product",attributes:{},product_summary:"Summary"},shopify:{body_html:"Text"},
     images:{source:{absolute_path:""},transparent_cutout:null,shopify:{absolute_path:""}}}},"Loaded");
 assert.equal(applied.images.source.absolute_path,"");assert.equal(applied.images.transparent_cutout,null);
 assert.equal(revision,"current-revision");
});
