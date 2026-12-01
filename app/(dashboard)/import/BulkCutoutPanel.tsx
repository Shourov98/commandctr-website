"use client";
import ImportJobPanel from "./ImportJobPanel";
import type {ImportJob} from "@/lib/import-jobs";
export type CutoutJob=ImportJob;
export default function BulkCutoutPanel(props:{selectedIds:string[];totalImports:number;onFinished:()=>Promise<void>}){
 return <ImportJobPanel kind="cutout" {...props}/>;
}
