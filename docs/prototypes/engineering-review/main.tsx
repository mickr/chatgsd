import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { marked, type Tokens } from "marked";
import { defineCatalog, type Spec } from "@json-render/core";
import { defineRegistry, JSONUIProvider, Renderer } from "@json-render/react";
import { schema } from "@json-render/react/schema";
import { z } from "zod";
import review from "./review.json";
import face from "../../../src/assets/agent-face.png";
import "./style.css";

// Both inputs are fixed local artifacts from this run. No editable or remote HTML.
function Markdown({ text }: { text: string }) {
  return <div className="prose" dangerouslySetInnerHTML={{__html: marked.parse(text, {async:false})}}/>;
}
const sections = review.markdown.split(/^#{2,3} /m).slice(1).map(s => {
  const end=s.indexOf("\n");
  return { heading:s.slice(0,end), body:s.slice(end).trim() };
});
const checkData = z.object({columns:z.array(z.string()),rows:z.array(z.array(z.string()))});
const revisionData = z.object({passing:z.string(), failing:z.string(), hunk:z.string()});
const catalog=defineCatalog(schema,{components:{
  ContractChecks:{props:checkData,description:"Compare implementations under the selected contract requirements."},
  RevisionPair:{props:revisionData,description:"Compare the recorded probe outcome at two revisions."},
},actions:{}});
function ContractChecks({columns,rows}:z.infer<typeof checkData>) {
  const [required,setRequired]=useState(columns.slice(1,3));
  const results=rows.map(row=>required.every(check=>row[columns.indexOf(check)]==="Pass"));
  return <div className="lens"><fieldset><legend>Required by the contract</legend>
    {columns.slice(1).map(check=><label key={check}><input type="checkbox" checked={required.includes(check)}
      onChange={e=>setRequired(old=>e.target.checked ? [...old,check] : old.filter(c=>c!==check))}/>{check}</label>)}</fieldset>
    <p className="count" role="status">{required.length ? results.filter(Boolean).length+" of "+rows.length+" implementations meet these checks" : "Choose a check to compare implementations"}</p>
    <ul className="outcomes">{rows.map((r,i)=><li key={r[0]}><span>{r[0]}</span><b className={required.length && results[i] ? "pass":"neutral"}>{!required.length ? "—" : results[i] ? "Meets contract" : "Excluded"}</b></li>)}</ul>
    <small>Computed from the recorded Pass / Fail cells.</small></div>;
}
function RevisionPair({passing,failing,hunk}:z.infer<typeof revisionData>) {
  const [revision,setRevision]=useState(failing);
  return <div className="lens"><div className="switch" role="group" aria-label="Revision">{[passing,failing].map(r=><button aria-pressed={revision===r} key={r} onClick={()=>setRevision(r)}>{r}</button>)}</div>
    <p className="verdict" role="status">{revision===passing ? "Passed · the idle window left the request unanswered." : "Failed · the idle window sent one negative reply."}</p>
    {revision===failing && <><blockquote>“This run is no longer active.”</blockquote><details><summary>Inspect the change in AgentContext.tsx</summary><pre>{hunk}</pre><small>Local Git diff retrieved when building this view.</small></details></>}
    <small>Probe outcome recorded in the engineering note.</small></div>;
}
const {registry}=defineRegistry(catalog,{components:{
  ContractChecks:({props})=><ContractChecks {...props}/>, RevisionPair:({props})=><RevisionPair {...props}/>,
}});
const labels=["Contract explorer","Revision comparison"];
function Section({index}:{index:number}) {
  const {heading,body}=sections[index];
  const [source,setSource]=useState(false);
  const chunks: string[]=body.split(/\n\n+/);
  const table=marked.lexer(body).find((t): t is Tokens.Table => t.type==="table");
  const revisions=body.match(/passed on `([a-f0-9]+)`\. It failed on `([a-f0-9]+)`/);
  // These are the two choices in the recorded final turn.
  const spec:Spec|null=index===0 && table?.type==="table" ? {root:"checks",elements:{checks:{type:"ContractChecks",props:{
    columns:table.header.map(c=>c.text),rows:table.rows.map(row=>row.map(c=>c.text)),
  }}}} : index===1 && revisions ? {root:"revisions",elements:{revisions:{type:"RevisionPair",props:{passing:revisions[1],failing:revisions[2],hunk:review.hunk}}}} : null;
  const lens=spec && <JSONUIProvider registry={registry}><Renderer registry={registry} spec={spec}/></JSONUIProvider>;
  return <section id={'passage-'+index}><h2>{heading}</h2>
    {spec && <div className="switch" role="group" aria-label={'View for '+heading}><button aria-pressed={!source} onClick={()=>setSource(false)}>{labels[index]}</button><button aria-pressed={source} onClick={()=>setSource(true)}>Original Markdown</button></div>}
    {source ? <pre className="source">{body}</pre> : index===0 && spec ? chunks.map((p,i)=><React.Fragment key={i}>{p.startsWith("|") ? lens : <Markdown text={p}/>}</React.Fragment>) :
    <><Markdown text={body}/>{lens}</>}
  </section>;
}
function Transcript(){
  return <aside><header><img src={face} alt=""/><b>Agent chat</b><span>Recorded in ChatGSD</span></header>
    <div className="chat"><h2>Choosing inline views</h2><p className="caption">Two turns · Antigravity · read-only review</p>
    {review.events.map((e,i)=>{
      if(e.kind==="tool")return <details className="tool" key={i}><summary><code>{e.name}</code> <b>{e.ok?"Succeeded":"Failed"}</b></summary><p>{e.output}</p><pre>{JSON.stringify(e.input,null,2)}</pre></details>;
      if(e.kind==="user"){
        const [lead,...rest]=e.text!.split("\n\n");
        return <div key={i} className="request"><small>Request sent in the trial</small><p>{lead}</p>
        {rest.length>0 && <details><summary>Two pasted passages</summary><Markdown text={rest.join("\n\n")}/></details>}
        <details><summary>Active-note context sent</summary><pre>{[e.context?.before,e.context?.after].filter(Boolean).join("\n")}</pre></details></div>;
      }
      return <div key={i} className="answer"><small>Agent reply</small><Markdown text={e.text!.split("\n\n")[0]}/>
        <details><summary>Read full reply</summary><Markdown text={e.text!}/></details>
        {i===review.events.length-1 && <nav aria-label="Agent selections">{labels.map((label,j)=><a key={label} href={'#passage-'+j}>{label} ↖</a>)}</nav>}</div>;
    })}</div></aside>;
}
function App(){return <div className="layout"><main><header><b>ChatGSD</b><span>Engineering notes</span></header><article><div className="meta">Writing capabilities review · December 2, 2026</div><h1>Compatibility and writing regressions</h1>
  {sections.map((s,i)=><Section key={s.heading} index={i}/>)}
  <footer>Four source sections excerpted from <code>{review.source}</code>.</footer>
  </article></main><Transcript/></div>;}
createRoot(document.getElementById("root")!).render(<App/>);
