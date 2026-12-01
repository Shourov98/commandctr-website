export type ImportJobKind = "text" | "cutout" | "shopify-image";
export type ImportJobItem = {record_id:string; title:string; status:string; message:string; ready:boolean; finished:string|null};
export type ImportJob = {
  id:string; kind?:ImportJobKind; status:string; paused?:boolean; created_at:string; total:number; processed:number;
  counts:Record<"queued"|"running"|"succeeded"|"failed"|"skipped"|"cancelled",number>; items:ImportJobItem[];
};
export const isImportJobActive=(job:ImportJob|null)=>Boolean(job&&["queued","running","pausing","paused","cancelling"].includes(job.status));
export class ImportJobError extends Error {
  constructor(message:string,public status:number,public retryAfterMs=0){super(message);this.name="ImportJobError";}
}
export function pollingDelay(error:unknown,failures:number):number|null {
  if(error instanceof ImportJobError&&[401,403].includes(error.status))return null;
  return Math.max(error instanceof ImportJobError?error.retryAfterMs:0,Math.min(60_000,5_000*2**Math.min(failures,4)));
}
export async function requestImportJob<T>(kind:ImportJobKind,path="",init?:RequestInit):Promise<T>{
  const response=await fetch("/api/product-ai/imports/"+kind+"-jobs"+path,{
    cache:"no-store",...init,headers:{"Content-Type":"application/json",...init?.headers},
  });
  const body=await response.json().catch(()=>null);
  if(!response.ok){
    const raw=response.headers.get("Retry-After"),seconds=Number(raw);
    const retry=raw?(Number.isFinite(seconds)?Math.max(0,seconds*1000):Math.max(0,Date.parse(raw)-Date.now())||0):0;
    throw new ImportJobError(typeof body?.detail==="string"?body.detail:typeof body?.message==="string"?body.message:"Import job request failed.",response.status,retry);
  }
  return body as T;
}
