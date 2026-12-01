import { useEffect, useState } from "react";
import { browserApi, type BrowserCapability } from "./browserApi";

export function BrowserPanel({onClose}:{onClose:()=>void}) {
  const [capability,setCapability]=useState<BrowserCapability|null>(null); const [url,setUrl]=useState("https://example.com");
  const [title,setTitle]=useState(""); const [text,setText]=useState(""); const [image,setImage]=useState(""); const [error,setError]=useState(""); const [busy,setBusy]=useState(false);
  useEffect(()=>{void browserApi.status().then((status)=>setCapability({available:status.available??true,engine:status.engine??"managed-browser",reason:status.reason??null})).catch(()=>setCapability({available:true,engine:"managed-browser",reason:null}));},[]);
  const run=async(action:()=>Promise<void>)=>{setBusy(true);setError("");try{await action();}catch(e){setError(e instanceof Error?e.message:String(e));}finally{setBusy(false);}};
  return <div className="browser-backdrop" onClick={onClose}><section className="browser-panel" aria-label="Browser automation" onClick={(event)=>event.stopPropagation()}>
    <header><div><small>BROWSER SIDECAR</small><h2>{capability?.available?capability.engine:"Unavailable"}</h2></div><button onClick={onClose}>×</button></header>
    {capability && !capability.available?<p className="browser-warning">{capability.reason}</p>:<>
      <form onSubmit={(e)=>{e.preventDefault();void run(async()=>{const result=await browserApi.navigate(url);setTitle(`${result.title} — ${result.url}`);setText((result as unknown as {text?:string}).text??"");setImage("");});}}><input aria-label="Browser URL" value={url} onChange={(e)=>setUrl(e.target.value)}/><button aria-label="Navigate browser" disabled={busy}>Go</button></form>
      <div className="browser-actions"><button disabled={busy} onClick={()=>void run(async()=>{const result=await browserApi.domText();setText(result.text);setImage("");})}>DOM text</button><button disabled={busy} onClick={()=>void run(async()=>{const result=await browserApi.screenshot();setImage(`data:${result.mimeType};base64,${result.base64}`);setText("");})}>Screenshot</button></div>
      <strong className="browser-title">{title}</strong>{text?<pre>{text}</pre>:null}{image?<img src={image} alt="Browser screenshot"/>:null}
    </>}{error?<p role="alert" className="error-text">{error}</p>:null}
  </section></div>;
}
