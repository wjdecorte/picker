import {maintenanceEnabled} from './maintenance';
import {randomUUID} from 'node:crypto';
import {getPool} from '../db/client';
import {loadState,saveState} from './repository';
import {retrieveWeek} from './score-service';
import {generationConfig} from './llm';
import {syncSeason} from './pick-workflow';
import {generateWeek,type GenerateRequest,type GenerateResult} from './generate';
import {defaultWeek,missingWeeks,nflSeason} from './season';
import {dueSlot,upcomingSlots,type SlotRecord} from './pick-schedule';

const tickMs=5*60000,seasonRetryMs=3600000;
export function schedulerEnabled(env=process.env){return !maintenanceEnabled(env)&&env.AUTO_PICKS!=='false'&&(env.NODE_ENV==='production'||env.AUTO_PICKS==='true');}

type Deps={generate:(d:GenerateRequest)=>Promise<GenerateResult>;configured:()=>Promise<boolean>;retrieve:typeof retrieveWeek};
const defaults:Deps={generate:generateWeek,configured:async()=>(await generationConfig()).configured,retrieve:retrieveWeek};
let lastSeasonLoad=0;

async function records(season:number){
 const rows=(await getPool().query('SELECT slot,status,attempts,updated_at FROM scheduled_runs WHERE season=$1',[season])).rows;
 return new Map<string,SlotRecord>(rows.map(r=>[r.slot,{status:r.status,attempts:r.attempts,updatedAt:new Date(r.updated_at).getTime()}]));
}
async function manualRuns(season:number){
 // Completed generations that the schedule did not start, by week.
 const rows=(await getPool().query("SELECT week,created_at FROM model_runs WHERE season=$1 AND status='completed' AND id NOT IN (SELECT run_id FROM scheduled_runs WHERE run_id IS NOT NULL)",[season])).rows;
 const out=new Map<number,number[]>();for(const r of rows)out.set(r.week,[...(out.get(r.week)||[]),new Date(r.created_at).getTime()]);return out;
}
async function record(slot:{id:string;season:number;week:number;kind:string;runAt:number},status:string,message:string,runId:string|null,attempt:boolean,now:number){
 await getPool().query(`INSERT INTO scheduled_runs(slot,season,week,kind,run_at,status,attempts,run_id,message,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
  ON CONFLICT(slot) DO UPDATE SET status=$6,attempts=scheduled_runs.attempts+$7,run_id=COALESCE($8,scheduled_runs.run_id),message=$9,run_at=$5,updated_at=$10`,[slot.id,slot.season,slot.week,slot.kind,new Date(slot.runAt).toISOString(),status,attempt?1:0,runId,message.slice(0,500),new Date(now).toISOString()]);
}

const iso=(ms:number)=>new Date(ms).toISOString();
// Record each check in the database so a stalled or failing scheduler shows in Settings
// even after the container (and its logs) is replaced. Recording never stops a check.
async function note(sql:string,params:unknown[]){try{await getPool().query(sql,params);}catch(e:any){console.error('[picker] could not record scheduler check:',e?.message||e);}}

// One pass: make sure the season is loaded, then run at most one due slot.
export async function schedulerTick(now=Date.now(),deps:Deps=defaults){
 if(maintenanceEnabled())return null;
 const t0=Date.now(),at=()=>iso(now+(Date.now()-t0));
 const client=await getPool().connect();let held=false;
 try{
  held=(await client.query("SELECT pg_try_advisory_lock(hashtext('picker:scheduler')) AS locked")).rows[0].locked;
  if(!held){await note("INSERT INTO scheduler_checks(id,started_at,error,error_at) VALUES(1,$2,$1,$2) ON CONFLICT(id) DO UPDATE SET error=$1,error_at=$2",['Skipped: the scheduler lock is held by another connection.',iso(now)]);return null;}
  await note("INSERT INTO scheduler_checks(id,started_at,finished_at,outcome) VALUES(1,$1,NULL,'Checking.') ON CONFLICT(id) DO UPDATE SET started_at=$1,finished_at=NULL,outcome='Checking.'",[iso(now)]);
  let outcome='No run due.',result:{slot:string;status:string}|null=null;
  try{
   const season=nflSeason(now);let s=await loadState();
   if(missingWeeks(s.eventGames,season).length&&now-lastSeasonLoad>seasonRetryMs){
    lastSeasonLoad=now;const r=await syncSeason(s,season,deps.retrieve,iso(now));
    if(r.loaded.length&&await saveState(r.state,s.version))s=await loadState();
   }
   const week=defaultWeek(s.eventGames,season,now);
   const decision=week?dueSlot(upcomingSlots(s.eventGames,season,week,now),await records(season),await manualRuns(season),now):null;
   if(!week)outcome='No season schedule loaded.';
   else if(decision){
    const {slot}=decision,label=`Week ${slot.week} ${slot.kind==='sunday'?'Sunday':'week-start'} run`;
    if(decision.action==='manual'){await record(slot,'manual','Picks were generated from the dashboard inside this window.',null,false,now);result={slot:slot.id,status:'manual'};outcome=`${label} skipped: picks were already generated.`;}
    else if(!await deps.configured()){await record(slot,'failed','Model is not connected. Connect ChatGPT or add an API key in Settings.',null,true,now);result={slot:slot.id,status:'failed'};outcome=`${label} failed: model is not connected.`;}
    else{
     const requestId=randomUUID();await record(slot,'running','Generating picks.',requestId,true,now);
     const r=await deps.generate({season:slot.season,week:slot.week,requestId});
     const ok=r.status===200,g=r.body?.generation;
     const message=ok?`Saved ${g?.saved??0} picks${g?.retainedOverrides?`; kept ${g.retainedOverrides} manual override${g.retainedOverrides===1?'':'s'}`:''}.`:String(r.body?.error||'Generation failed.');
     await record(slot,ok?'completed':'failed',message,requestId,false,now);
     console.log(`[picker] scheduled ${slot.kind} picks for ${slot.season} week ${slot.week}: ${message}`);
     result={slot:slot.id,status:ok?'completed':'failed'};outcome=`${label} ${ok?'completed':'failed'}: ${message}`;
    }
   }
  }catch(e:any){
   await note("UPDATE scheduler_checks SET finished_at=$2,outcome='Check failed.',error=$1,error_at=$2 WHERE id=1",[String(e?.message||e).slice(0,500),at()]);throw e;
  }
  await note('UPDATE scheduler_checks SET finished_at=$2,outcome=$1 WHERE id=1',[outcome.slice(0,500),at()]);
  return result;
 }finally{try{if(held)await client.query("SELECT pg_advisory_unlock(hashtext('picker:scheduler'))");}finally{client.release();}}
}

const g=globalThis as typeof globalThis&{pickerScheduler?:NodeJS.Timeout;pickerCheckStarted?:number};
export function startScheduler(){
 if(!schedulerEnabled())return;
 if(g.pickerScheduler)return;
 const tick=()=>{
  // Never stack checks: a check that is still running when the next one is due is reported instead.
  if(g.pickerCheckStarted){console.warn(`[picker] scheduler check started ${iso(g.pickerCheckStarted)} is still running; skipping this one.`);return;}
  g.pickerCheckStarted=Date.now();
  schedulerTick().catch(e=>console.error('[picker] pick schedule failed:',e?.message||e)).finally(()=>{g.pickerCheckStarted=undefined;});
 };
 g.pickerScheduler=setInterval(tick,tickMs);g.pickerScheduler.unref?.();setTimeout(tick,30000).unref?.();
 console.log('[picker] automatic pick updates enabled');
}

// What Settings shows: the next run and the latest outcome.
export async function scheduleStatus(now=Date.now()){
 const enabled=schedulerEnabled();
 try{
  const s=await loadState(),season=nflSeason(now),week=defaultWeek(s.eventGames,season,now);
  const done=await records(season);
  const next=week?upcomingSlots(s.eventGames,season,week,now).find(x=>x.runAt>now||!['completed','manual'].includes(done.get(x.id)?.status||''))||null:null;
  const last=(await getPool().query('SELECT slot,week,kind,status,message,updated_at FROM scheduled_runs ORDER BY updated_at DESC LIMIT 1')).rows[0];
  const c=(await getPool().query('SELECT started_at,finished_at,outcome,error,error_at FROM scheduler_checks WHERE id=1')).rows[0];
  const check=c?{startedAt:iso(new Date(c.started_at).getTime()),finishedAt:c.finished_at?iso(new Date(c.finished_at).getTime()):null,outcome:c.outcome,error:c.error||'',errorAt:c.error_at?iso(new Date(c.error_at).getTime()):null}:null;
  return {enabled,next:next&&{week:next.week,kind:next.kind,runAt:new Date(next.runAt).toISOString(),kickoff:new Date(next.kickoff).toISOString()},last:last?{week:last.week,kind:last.kind,status:last.status,message:last.message,at:new Date(last.updated_at).toISOString()}:null,check,checkEveryMinutes:tickMs/60000};
 }catch{return {enabled,next:null,last:null,check:null,checkEveryMinutes:tickMs/60000};}
}
