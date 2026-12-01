import { listen } from "@tauri-apps/api/event";
import { useEffect, useRef, useState, type PointerEvent } from "react";
import { useAgentStore } from "../../agent/agentStore";
import { useModelStore } from "../../models/modelStore";
import { useWorkspaceStore } from "../../project/workspaceStore";
import { useVoiceStore } from "../../voice/voiceStore";

const TAU = Math.PI * 2;
const phaseEnergy: Record<string, number> = { OFF:.05, IDLE:.08, LISTENING:.52, TRANSCRIBING:.34, THINKING:.42, SPEAKING:1, INTERRUPTED:.2, FAILED:.12 };
type Particle = { x:number; y:number; z:number; seed:number; size:number; band:number };
const buildSphere = ():Particle[] => { const rows=30,columns=46,particles:Particle[]=[];for(let row=0;row<rows;row+=1){const phi=Math.PI*(row+.5)/rows;for(let column=0;column<columns;column+=1){const theta=TAU*column/columns+(row%2)*.035;particles.push({x:Math.sin(phi)*Math.cos(theta),y:Math.cos(phi),z:Math.sin(phi)*Math.sin(theta),seed:((row*columns+column)*73)%101/101,size:.48+(column%7)*.12,band:column%11});}}return particles;};

export function JarvisCore() {
  const canvasRef=useRef<HTMLCanvasElement>(null);
  const pointer=useRef({x:0,y:0,active:false});
  const signal=useRef({phase:"OFF",rms:0,running:false,scan:0});
  const [scan,setScan]=useState(0);
  const workspace=useWorkspaceStore((state)=>state.workspace);
  const choose=useWorkspaceStore((state)=>state.choose);
  const connection=useModelStore((state)=>state.connection);
  const model=useModelStore((state)=>state.settings.model);
  const task=useAgentStore((state)=>state.task);
  const voicePhase=useVoiceStore((state)=>state.status?.phase??"OFF");
  const rms=useVoiceStore((state)=>state.inputLevel.rms);

  useEffect(()=>{signal.current={...signal.current,running:task?.status==="RUNNING",scan};},[scan,task?.status]);
  useEffect(()=>{
    if(voicePhase!=="OFF"||signal.current.phase==="OFF")signal.current={...signal.current,phase:voicePhase,rms};
  },[rms,voicePhase]);

  useEffect(()=>{
    let active=true;let unlisten:(()=>void)|undefined;
    const internals=(window as Window&{__TAURI_INTERNALS__?:{transformCallback?:unknown}}).__TAURI_INTERNALS__;
    if(typeof internals?.transformCallback!=="function")return()=>{active=false;};
    void listen<{phase?:string;rms?:number;peak?:number}>("voice-audio-level",({payload})=>{
      const nextRms=Math.max(typeof payload?.rms==="number"?payload.rms:0,(typeof payload?.peak==="number"?payload.peak:0)*.55);
      signal.current={...signal.current,phase:typeof payload?.phase==="string"?payload.phase:signal.current.phase,rms:Math.max(0,Math.min(1,nextRms))};
    }).then(stop=>{if(active)unlisten=stop;else stop();}).catch(()=>undefined);
    return()=>{active=false;unlisten?.();};
  },[]);

  useEffect(()=>{
    const canvas=canvasRef.current; const context=canvas?.getContext("2d"); if(!canvas||!context)return;
    const reduced=window.matchMedia("(prefers-reduced-motion: reduce)");
    const sphere=buildSphere();
    const debris=Array.from({length:240},(_,i)=>({t:(i%80)/79,side:i%3-1,lane:Math.floor(i/80)-1,depth:(i*29%100)/100,size:.4+(i%6)*.17,seed:(i*47%113)/113}));
    let frame=0,energy=.08,rotation=0,motionTime=0,last=performance.now(),lastPaint=0,w=1,h=1,ratio=1;
    const resizeCanvas=()=>{const rect=canvas.getBoundingClientRect();ratio=Math.min(devicePixelRatio||1,2);const width=Math.max(1,Math.round(rect.width*ratio)),height=Math.max(1,Math.round(rect.height*ratio));if(canvas.width!==width||canvas.height!==height){canvas.width=width;canvas.height=height;}w=width/ratio;h=height/ratio;};
    const draw=(time:number)=>{
      const state=signal.current;const active=state.phase==="SPEAKING"||state.phase==="LISTENING"||state.running;const frameInterval=active?1000/50:1000/30;
      if(time-lastPaint<frameInterval){frame=requestAnimationFrame(draw);return;}lastPaint=time;
      if(Math.min(devicePixelRatio||1,2)!==ratio)resizeCanvas();
      context.setTransform(ratio,0,0,ratio,0,0);
      const base=Math.min(w,h)*.36; const px=pointer.current.active?pointer.current.x*13:0,py=pointer.current.active?pointer.current.y*8:0,cx=w/2+px,cy=h/2+py;
      const target=Math.max(phaseEnergy[state.phase]??.08,Math.min(1,state.rms*2.4),state.running?.4:0); energy+=(target-energy)*(target<energy?.5:.28);
      const dt=Math.min(40,time-last);last=time;motionTime+=dt*(.16+energy*.84);const t=motionTime;rotation+=dt*(.000045+energy*.0002);context.clearRect(0,0,w,h);
      const aura=context.createRadialGradient(cx,cy,base*.06,cx,cy,base*1.8);aura.addColorStop(0,`rgba(46,109,255,${.12+energy*.12})`);aura.addColorStop(.32,`rgba(16,218,255,${.08+energy*.06})`);aura.addColorStop(.7,"rgba(79,28,164,.025)");aura.addColorStop(1,"rgba(0,0,0,0)");context.fillStyle=aura;context.fillRect(0,0,w,h);
      context.save();context.translate(cx,cy);const breathe=1+Math.sin(t*.0018)*.018+energy*.09;context.globalCompositeOperation="lighter";
      context.shadowBlur=0;for(const dot of debris){const direction=dot.side===0?-1:1;const longitudinal=(dot.t*2-1)*base*2.25;const wave=Math.sin(dot.t*TAU*2.2+t*.0018+dot.seed*4)*base*(.12+energy*.08);const x=longitudinal*direction;const y=wave+dot.lane*base*.2+Math.sin(t*.003+dot.seed*9)*base*.035;const fade=Math.sin(dot.t*Math.PI);context.globalAlpha=fade*(.16+dot.depth*.5+energy*.16);context.fillStyle=dot.lane===1&&dot.seed>.72?"#ffb25c":dot.seed>.48?"#6d63ff":"#44e9ff";context.beginPath();context.arc(x,y,dot.size*(.7+dot.depth),0,TAU);context.fill();}
      const cos=Math.cos(rotation),sin=Math.sin(rotation),tilt=.32+pointer.current.y*.09,speaking=state.phase==="SPEAKING";
      for(const p of sphere){const x=p.x*cos-p.z*sin;let z=p.x*sin+p.z*cos,y=p.y;const ty=y*Math.cos(tilt)-z*Math.sin(tilt);z=y*Math.sin(tilt)+z*Math.cos(tilt);y=ty;const organic=Math.sin(y*11+t*.0017+p.seed*5)*.065+Math.sin(x*8-t*.0013)*.045;const voiceWave=speaking?Math.sin(t*.014+p.seed*35+y*7)*energy*.105:0;const shell=(1+organic+voiceWave)*base*breathe;const perspective=1+z*.2,sx=x*shell*perspective,sy=y*shell*perspective,front=(z+1)/2,flicker=.72+Math.sin(t*.006+p.seed*40)*.2;const orange=p.seed>.84&&x>.05,purple=p.seed>.56&&p.seed<.7;context.globalAlpha=(.22+front*.78)*flicker*(.65+energy*.8);context.fillStyle=speaking?(orange?"#ffd6a0":"#e8feff"):orange?"#ffb05e":purple?"#8a68ff":front>.7?"#d9fbff":"#36dcff";context.beginPath();context.arc(sx,sy,p.size*(.72+front*.9+energy*.28),0,TAU);context.fill();if(p.band===0&&front>.38){context.globalAlpha=.08+energy*.08;context.strokeStyle=purple?"#765fff":"#42e8ff";context.lineWidth=.4;context.beginPath();context.moveTo(sx,sy);context.lineTo(sx*(1.035+p.seed*.055),sy*(1.035+p.seed*.055));context.stroke();}}
      context.shadowBlur=0;
      for(let ring=0;ring<3;ring+=1){const r=base*(.72+ring*.16)*breathe,a=rotation*(ring%2?-.55:.72)+ring*.9;context.globalAlpha=.08+energy*.08;context.strokeStyle=ring===1?"#8068ff":"#43e7ff";context.lineWidth=.5;context.setLineDash([2,13+ring*4]);context.lineDashOffset=-t*.01*(ring%2?1:-1);context.beginPath();context.ellipse(0,0,r,r*(.76+ring*.035),a,a+.12,a+TAU*.82);context.stroke();}context.setLineDash([]);
      const coreRadius=base*(.19+energy*.045),core=context.createRadialGradient(0,0,1,0,0,coreRadius*2.7);core.addColorStop(0,`rgba(211,252,255,${.35+energy*.25})`);core.addColorStop(.25,`rgba(35,211,255,${.16+energy*.18})`);core.addColorStop(.58,"rgba(100,70,255,.09)");core.addColorStop(1,"rgba(12,25,80,0)");context.globalAlpha=1;context.fillStyle=core;context.shadowColor="#34dfff";context.shadowBlur=18+energy*25;context.beginPath();context.arc(0,0,coreRadius*2.7,0,TAU);context.fill();context.shadowBlur=0;
      if(state.scan>0){const age=Math.min(1,(time-state.scan)/1300);if(age<1){context.globalAlpha=1-age;context.strokeStyle="#68efff";context.lineWidth=1;context.beginPath();context.arc(0,0,base*(.18+age*1.32),0,TAU);context.stroke();}}
      context.restore();context.globalAlpha=1;context.globalCompositeOperation="source-over";if(!reduced.matches)frame=requestAnimationFrame(draw);
    };
    const resume=()=>{cancelAnimationFrame(frame);last=performance.now();frame=requestAnimationFrame(draw);};
    const resize=new ResizeObserver(()=>{resizeCanvas();resume();});const onWindowResize=()=>{resizeCanvas();resume();};resize.observe(canvas);window.addEventListener("resize",onWindowResize);resizeCanvas();draw(performance.now());return()=>{cancelAnimationFrame(frame);resize.disconnect();window.removeEventListener("resize",onWindowResize);};
  },[]);

  const move=(event:PointerEvent<HTMLDivElement>)=>{const rect=event.currentTarget.getBoundingClientRect();pointer.current={x:(event.clientX-rect.left)/rect.width*2-1,y:(event.clientY-rect.top)/rect.height*2-1,active:true};event.currentTarget.style.setProperty("--hud-x",`${event.clientX-rect.left}px`);event.currentTarget.style.setProperty("--hud-y",`${event.clientY-rect.top}px`);};
  const projectFiles=Array.isArray(workspace?.projectMap)?workspace.projectMap.length:workspace?.projectMap.totalFiles??0;
  const state=task?.status??(connection==="connected"?"READY":"STANDBY"),voiceActive=["LISTENING","TRANSCRIBING","THINKING","SPEAKING"].includes(voicePhase);
  return <div className={`jarvis-home ${voiceActive?"voice-reactive":""} phase-${voicePhase.toLowerCase()}`} onPointerMove={move} onPointerLeave={()=>{pointer.current.active=false;}}>
    <div className="hud-grid" aria-hidden="true"/><div className="neural-visualizer neural-core-visualizer"><canvas ref={canvasRef} className="jarvis-canvas" aria-label={`GravityForge particle core. System ${state}. Voice ${voicePhase}.`}/></div><button className="jarvis-core-hit" aria-label="Run neural scan" onClick={()=>setScan(performance.now())}/><div className="hud-bracket hud-bracket-a" aria-hidden="true"/><div className="hud-bracket hud-bracket-b" aria-hidden="true"/>
    <section className="hud-card hud-card-system"><small>GF // COGNITIVE INTERFACE</small><h1>GRAVITY<span>FORGE</span></h1><p>{workspace?workspace.name:"Awaiting workspace link"}</p><div><i className={connection}/> {model||"NO MODEL"} · {connection.toUpperCase()}</div></section>
    <section className="hud-card hud-card-telemetry"><small>LIVE TELEMETRY</small><dl><div><dt>CORE</dt><dd>{state}</dd></div><div><dt>VOICE</dt><dd>{voicePhase}</dd></div><div><dt>FILES</dt><dd>{projectFiles}</dd></div></dl></section>
    <section className="hud-card hud-card-task"><small>CURRENT DIRECTIVE</small><strong>{task?.goal??"SYSTEM READY"}</strong><p>{task?`${task.iteration} cycles · ${task.toolCalls.length} tool calls`:"Select a workspace or issue a directive."}</p></section>
    <div className="jarvis-readout"><span>PARTICLE MATRIX</span><b>{voiceActive?voicePhase:state}</b><em>{String(Math.round(Math.max(rms,phaseEnergy[voicePhase]??0)*100)).padStart(2,"0")}%</em></div>
    {!workspace?<button className="hud-open-project" onClick={()=>void choose()}><span>＋</span> INITIALIZE WORKSPACE</button>:null}<div className="hud-coordinates" aria-hidden="true">CORE 01 / ONLINE<br/>VOICE-LINK {voiceActive?"ACTIVE":"IDLE"}<br/>LOCAL SECURE CHANNEL</div>
  </div>;
}
