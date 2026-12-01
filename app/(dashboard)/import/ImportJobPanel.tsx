"use client";
import {useEffect,useState} from "react";
import {isImportJobActive,pollingDelay,requestImportJob,type ImportJob,type ImportJobKind} from "@/lib/import-jobs";

export default function ImportJobPanel({kind,selectedIds,totalImports,onFinished}:{
  kind:ImportJobKind; selectedIds:string[]; totalImports:number; onFinished:()=>Promise<void>;
}){
  const [jobs,setJobs]=useState<ImportJob[]>([]),[job,setJob]=useState<ImportJob|null>(null);
  const [busy,setBusy]=useState(false),[error,setError]=useState(""),[visible,setVisible]=useState(50);
  const cutout=kind==="cutout",shopifyImage=kind==="shopify-image",imageJob=cutout||shopifyImage;
  const name=cutout?"cutouts":shopifyImage?"Shopify images":"Shopify text";
  useEffect(()=>{
    let mounted=true;const controller=new AbortController();
    void requestImportJob<{jobs:ImportJob[]}>(kind,"",{signal:controller.signal}).then(result=>{
      if(mounted){setJobs(result.jobs);setJob(result.jobs.find(isImportJobActive)||result.jobs[0]||null);}
    }).catch(reason=>{if(mounted)setError(reason instanceof Error?reason.message:"Could not load jobs.");});
    return()=>{mounted=false;controller.abort();};
  },[kind]);
  useEffect(()=>{
    if(!job||!isImportJobActive(job))return;
    let mounted=true,failures=0;let timer:ReturnType<typeof setTimeout>;
    const controller=new AbortController();
    const refresh=async()=>{
      try{
        const updated=await requestImportJob<ImportJob>(kind,"/"+job.id,{signal:controller.signal});
        if(!mounted)return;
        setJob(updated);setJobs(current=>current.map(item=>item.id===updated.id?updated:item));
        setError("");failures=0;
        if(isImportJobActive(updated))timer=setTimeout(refresh,updated.status==="paused"?15_000:5_000);
        else void onFinished();
      }catch(reason){
        if(!mounted)return;
        setError(reason instanceof Error?reason.message:"Could not refresh progress.");
        const delay=pollingDelay(reason,failures++);
        if(delay!==null)timer=setTimeout(refresh,delay);
      }
    };
    timer=setTimeout(refresh,job.status==="paused"?15_000:5_000);
    return()=>{mounted=false;clearTimeout(timer);controller.abort();};
  },[kind,job?.id,job?.status,onFinished]);
  const apply=(result:ImportJob)=>{
    setJob(result);setVisible(50);setJobs(current=>[result,...current.filter(item=>item.id!==result.id)].slice(0,10));
  };
  async function start(all:boolean){
    if(shopifyImage&&all)return;
    setBusy(true);setError("");
    try{apply(await requestImportJob<ImportJob>(kind,"",{method:"POST",body:JSON.stringify(all?{all_imports:true}:{record_ids:selectedIds})}));}
    catch(reason){setError(reason instanceof Error?reason.message:"Could not start job.");}
    finally{setBusy(false);}
  }
  async function action(value:"pause"|"resume"|"cancel"|"retry"|"refresh"){
    if(!job)return;
    setBusy(true);setError("");
    try{
      apply(await requestImportJob<ImportJob>(kind,"/"+job.id+(value==="refresh"?"":"/"+value),{method:value==="refresh"?"GET":"POST"}));
      if(value==="refresh")void onFinished();
    }catch(reason){setError(reason instanceof Error?reason.message:"Could not update job.");}
    finally{setBusy(false);}
  }
  const active=isImportJobActive(job);
  return <section aria-label={cutout?"Bulk image cutouts":shopifyImage?"Selected Shopify images":"Bulk Shopify text"} className="space-y-4 rounded-2xl border border-[#dbe2ee] bg-white p-5">
    <div>
      <h2 className="text-lg font-semibold text-[#172544]">{cutout?"Image cutouts only":shopifyImage?"Shopify images from cutouts":"Shopify product text"}</h2>
      <p className="mt-1 text-sm text-[#667a99]">{cutout
        ?"Create transparent cutouts one product at a time. Products without an image or with an existing valid cutout are skipped."
        :shopifyImage?"Create a Shopify image from the existing transparent cutout for selected products only. Missing cutouts and existing valid Shopify images are skipped."
        :"Generate Shopify titles, descriptions, tags and SEO one product at a time. Unchanged, previously generated text is skipped."}</p>
      {shopifyImage?<p className="mt-1 text-sm text-[#667a99]">Select products with the checkboxes in the table below. Images are composed locally with no additional AI image-generation requests.</p>:null}
      <p className="mt-1 text-sm text-[#667a99]">Jobs continue when you leave this page. Each queue processes one product at a time across all jobs.</p>
    </div>
    <div className="flex flex-wrap gap-3">
      <button type="button" disabled={busy||selectedIds.length===0} onClick={()=>void start(false)} className="rounded-lg bg-[#172544] px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
        {cutout?"Create cutouts":shopifyImage?"Create Shopify images":"Generate text"} for selected ({selectedIds.length})
      </button>
      {!shopifyImage?<button type="button" disabled={busy||totalImports===0} onClick={()=>void start(true)} className="rounded-lg border border-[#d5dcea] px-4 py-2 text-sm font-semibold text-[#31415e] disabled:opacity-50">
        {cutout?"Create missing cutouts for all":"Generate Shopify text for all"}
      </button>:null}
    </div>
    <p className="text-xs text-[#667a99]">{cutout?"This job changes only cutouts.":shopifyImage?"This job saves only the Shopify image.":"This job changes only Shopify text."} Prices, stock and publication are handled separately.</p>
    {error?<p role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{error}</p>:null}
    {jobs.length>1?<label className="block text-sm text-[#667a99]">{name} job
      <select aria-label={name+" job"} className="ml-3 rounded-lg border p-2" value={job?.id||""}
        onChange={event=>{setJob(jobs.find(item=>item.id===event.target.value)||null);setVisible(50);}}>
        {jobs.map(item=><option key={item.id} value={item.id}>{new Date(item.created_at).toLocaleString()} · {item.status} · {item.total} products</option>)}
      </select>
    </label>:null}
    {job?<div className="space-y-3">
      <p role="status" className="text-sm font-semibold text-[#31415e]">{job.status.replaceAll("_"," ")} · {job.processed}/{job.total} processed · {job.counts.succeeded} saved · {job.counts.skipped} skipped · {job.counts.failed} failed</p>
      {job.items.some(item=>item.status==="running")?<p className="text-sm text-[#667a99]">Processing: {job.items.find(item=>item.status==="running")?.title}</p>:null}
      <progress aria-label={name+" progress"} className="h-3 w-full" max={job.total||1} value={job.processed}/>
      <div className="flex flex-wrap gap-2">
        {active&&!["paused","pausing","cancelling"].includes(job.status)?<button disabled={busy} onClick={()=>void action("pause")} className="rounded-lg border px-3 py-2 text-sm">Pause after current product</button>:null}
        {["paused","pausing"].includes(job.status)?<button disabled={busy} onClick={()=>void action("resume")} className="rounded-lg border px-3 py-2 text-sm">Resume job</button>:null}
        {active&&job.status!=="cancelling"?<button disabled={busy} onClick={()=>void action("cancel")} className="rounded-lg border px-3 py-2 text-sm">Cancel remaining</button>:null}
        {!active&&(job.counts.failed>0||job.counts.cancelled>0)?<button disabled={busy} onClick={()=>void action("retry")} className="rounded-lg border px-3 py-2 text-sm">Retry failed / cancelled</button>:null}
        <button disabled={busy} onClick={()=>void action("refresh")} className="rounded-lg border px-3 py-2 text-sm">Refresh progress</button>
      </div>
      {active?<p className="text-xs text-[#667a99]">Pause and cancel let the current product finish before stopping queued work.</p>:null}
      <div className="max-h-96 overflow-auto"><table className="w-full text-left text-sm">
        <thead><tr><th className="p-2">Product</th><th className="p-2">Status</th><th className="p-2">Result</th></tr></thead>
        <tbody>{job.items.slice(0,visible).map(item=><tr key={item.record_id} className="border-t border-[#edf0f7]">
          <td className="p-2">{item.title||item.record_id}</td><td className="p-2">{item.status}</td>
          <td className="p-2">{item.message}{imageJob&&item.ready?<img loading="lazy" alt={(cutout?"Cutout for ":"Shopify image for ")+item.title}
            src={"/api/product-ai/imports/products/"+item.record_id+"/image?kind="+(cutout?"transparent_cutout":"shopify")+"&v="+encodeURIComponent(item.finished||"")}
            className="mt-2 h-20 w-20 rounded border object-contain"/>:null}</td>
        </tr>)}</tbody>
      </table>{job.items.length>visible?<button onClick={()=>setVisible(value=>value+50)} className="p-2 text-sm text-blue-700">Show more products</button>:null}</div>
    </div>:<p className="text-sm text-[#667a99]">No {name} jobs yet.</p>}
  </section>;
}
