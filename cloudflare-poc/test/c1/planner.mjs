// Pure fixture planner and comparison. Unknown transformation => HOLD.
// No writes, network calls, credentials or destructive actions here.
import {canonical,parse,decode,record,logical,refEntry,D,sha,id,same,obj,hex,requireThat,wid,keys,serverIdentity} from './contract.mjs';
import {resolveBytes,resolveEntry,recordPath,evidencePath} from './storage.mjs';
import {transition,forClient} from '../../src/sync/transition.js';
import {mergeStates} from '../../../frontend/src/lib/sync-merge.js';
import {referencedFiles} from '../../../frontend/src/lib/media-refs.js';
const B=v=>Buffer.from(canonical(v));
const equal=(a,b)=>a!==undefined&&b!==undefined&&same(a,b);
const HOLD=reason=>({status:'RECOVERY_HOLD',reason});
export function scope(inv,auth,fresh=new Set()){
  const raw=[...inv.raw.keys()], statuses=[], seen=new Map(),digests=new Map();let complete=inv.complete&&validGraph(inv)&&rawMedia(inv).complete;
  for(const r of inv.records.values())if(r.type==='entry'){
    try{
      resolveEntry(inv,refEntry(r));
      const b=r.body, prev=seen.get(b.eventId);if(prev&&!same(logical(prev.body),logical(b)))throw Error('event collision');seen.set(b.eventId,r);const previous=digests.get(b.logicalDigest);if(previous&&!same(logical(previous.body),logical(b)))throw Error('digest collision');digests.set(b.logicalDigest,r);
      const attempted=[...inv.records.values()].some(x=>x.type==='intent'&&x.body.entries.some(e=>e.eventId===b.eventId));
      statuses.push({id:r.id,eventId:b.eventId,status:['manual','legacy-unbound'].includes(b.kind)?'MANUAL_ONLY':
        b.owner!==auth.owner||b.server!==auth.server?'FOREIGN':
        fresh.has(b.eventId)&&b.source.medium==='synthetic-new-event'&&!attempted?'PLAN_ELIGIBLE':'RECOVERY_HOLD'});
    }catch{complete=false;statuses.push({id:r.id,status:'CORRUPT_OR_UNREADABLE'})}
  }
  // Any legacy or mirror source stays in raw inventory, regardless of logical status.
  const legacy=[];for(const path of ['gym_stash','opengym-stash.json'])if(inv.raw.has(path)){try{for(const [selector,e] of Object.entries(parse(inv.raw.get(path))))legacy.push({path,selector,status:e.cleared?'RAW_RETAINED':'RECOVERY_HOLD'})}catch{complete=false}}
  if(!complete)for(const s of statuses)if(s.status==='PLAN_ELIGIBLE')s.status='RECOVERY_HOLD';
  return {raw,statuses,legacy,complete,orphans:orphanEvidence(inv),rawCopies:inv.copies?.map(({medium,path})=>({medium,path}))??raw.map(path=>({path}))};
}
// Enumerate actual application refs plus a conservative structural scan that
// refuses malformed hash/size shapes (including unknown future refs).
export function media(state){
  const found=new Map();
  function add(h,n){requireThat(hex(h)&&Number.isSafeInteger(n)&&n>0);if(found.has(h))requireThat(found.get(h)===n);found.set(h,n)}
  function visit(v){if(!v||typeof v!=='object')return;
    if(Object.hasOwn(v,'hash'))add(v.hash,v.size);
    for(const child of Object.values(v))visit(child)
  }
  visit(state);
  // referencedFiles returns normalized originals/posters; structural walk
  // retains even rejected/device-only shapes instead of dropping them.
  for(const f of referencedFiles(state))add(f.hash,f.size);
  return [...found].sort(([a],[b])=>a.localeCompare(b)).map(([sha256,byteLength])=>({sha256,byteLength}));
}
export function rawMedia(inv){
  try{
    requireThat(inv.complete);const found=new Map();const add=s=>{for(const f of media(s)){if(found.has(f.sha256))requireThat(found.get(f.sha256)===f.byteLength);found.set(f.sha256,f.byteLength)}};
    for(const [path,b] of inv.raw){
      if(path==='gym_stash'||path==='opengym-stash.json'){const all=parse(b);for(const [k,e] of Object.entries(all)){requireThat(obj(e)&&Number.isSafeInteger(e.at)&&e.at>=0);if(e.cleared===true){requireThat(!Object.hasOwn(e,'state'));continue}requireThat(typeof e.uid==='string'&&e.uid&&k===(e.server||'')+'|'+e.uid&&obj(e.state));add(e.state)}}
      if(path==='opengym-state.json'||path==='opengym-state.next.json'){const x=parse(b);add(x.state||x)}
    }
    for(const r of inv.records.values())if(r.type==='entry'){resolveEntry(inv,refEntry(r));add(r.body.payload)}
    return {complete:true,files:[...found].map(([sha256,byteLength])=>({sha256,byteLength}))};
  }catch{return {complete:false,files:[]}}
}
export function obligations(entries){
  const active=[],files=[];
  for(const r of entries){const p=r.body.payload;
    if(p.active!=null){requireThat(obj(p.active));active.push({entryId:r.id,digest:sha(B(p.active)),required:true})}
    for(const f of media(p))files.push({entryId:r.id,...f})
  }
  return {active,media:files};
}
export function plan(inv,auth,fresh,base,refs,{conflictEvents=new Set()}={}){
  try{
    requireThat(inv.complete&&rawMedia(inv).complete&&refs.length>0);
    const view=scope(inv,auth,fresh);requireThat(view.complete);
    const entries=refs.map(e=>resolveEntry(inv,e));requireThat(new Set(entries.map(e=>e.body.eventId)).size===entries.length);
    for(const r of entries){
      const b=r.body;requireThat(b.owner===auth.owner&&b.server===auth.server&&b.kind==='owned'&&b.source.medium==='synthetic-new-event');
      requireThat(view.statuses.some(x=>x.id===r.id&&x.status==='PLAN_ELIGIBLE')||conflictEvents.has(b.eventId));
      // Unsupported reset/tombstone/held semantics cannot generate a receipt.
      requireThat(!b.payload.resetAt&&!b.payload.deleted&&!base.state?.resetAt&&!base.state?.deleted);
    }
    let state=base.state;
    for(const r of entries)state=state===null?structuredClone(r.body.payload):mergeStates(state,r.body.payload);
    requireThat(obj(state));return {status:'PLAN_ELIGIBLE',state,entries,obligations:obligations(entries)};
  }catch{return HOLD('plan')}
}
export function compare(inv,intent,observation,auth,localProof){
  try{
    requireThat(inv.complete&&validGraph(inv)&&rawMedia(inv).complete&&intent.type==='intent');
    const b=intent.body;requireThat(b.owner===auth.owner&&b.server===auth.server&&b.epochId===auth.epochId&&observation.epochId===auth.epochId&&observation.server===auth.server&&typeof auth.fixtureGeneration==='string'&&observation.fixtureGeneration===auth.fixtureGeneration);
    const stored=inv.records.get(intent.id);requireThat(stored&&same(stored,intent));
    const es=b.entries.map(e=>resolveEntry(inv,e));
    requireThat(es.every(r=>r.body.owner===b.owner&&r.body.server===b.server&&r.body.kind==='owned'));
    const baseBytes=resolveBytes(inv,b.base.stateBytes),base=parse(baseBytes,{exact:true});
    requireThat(D('base-client-state',baseBytes)===b.base.stateDigest&&(base===null?b.base.rev===0&&b.base.wid===null:base._rev===b.base.rev&&base._wid===b.base.wid));
    const wire=resolveBytes(inv,b.wire), w=parse(wire), planned=resolveBytes(inv,b.planned.stateBytes);
    keys(w,b.base.rev===0?'state baseRev stamped':'state baseRev baseWid stamped');
    requireThat(wire.equals(observation.wire)&&D('wire',wire)===b.wireDigest&&D('planned-state',planned)===b.planned.stateDigest&&same(parse(planned,{exact:true}),w.state)&&w.baseRev===b.base.rev&&(w.baseWid??null)===b.base.wid);
    let expected=base;for(const r of es)expected=expected===null?structuredClone(r.body.payload):mergeStates(expected,r.body.payload);
    requireThat(same(expected,w.state)&&same(obligations(es),b.obligations));
    const me=x=>x?.status===200&&x.body?.user?.id===b.owner;
    requireThat(me(observation.before)&&me(observation.preRead)&&me(observation.after)&&observation.ack?.status===200);
    const ack=observation.ack.body;requireThat(ack?.ok===true&&wid(ack.wid)&&ack.rev===b.base.rev+1);
    const data=observation.data,rev=observation.rev,doc=data?.body?.state;
    requireThat(data?.status===200&&rev?.status===200&&obj(doc)&&doc._wid===ack.wid&&rev.body.wid===ack.wid&&doc._rev===data.body.rev&&rev.body.rev===doc._rev);
    return proveDisposition(inv,b,es,base,w,ack,doc,localProof,true);
  }catch{return HOLD('authority-or-evidence')}
}
// Deterministic content proof only. No authority or acknowledgement is fabricated
// when checking historical records: stored bytes cannot recreate a live capability.
function proveDisposition(inv,b,es,base,w,ack,doc,localProof,actualAck=false){
    // C1 positive subset: stamped, time-independent, no hidden-state-dependent
    // transformation. Two clock evaluations must yield identical entire client state.
    if(w.stamped!==true||doc._rev!==ack.rev||w.state.deleted||w.state.resetAt||base?.deleted||base?.resetAt)return {status:'ACK_OBSERVED',reason:'unsupported-transform'};
    const x=transition(base,w,{now:1000000000000,wid:()=>ack.wid}),y=transition(base,w,{now:2000000000000,wid:()=>ack.wid});
    requireThat(x.status===200&&y.status===200&&same(forClient(x.next),forClient(y.next))&&same(forClient(x.next),doc)&&x.body.rev===ack.rev&&x.body.wid===ack.wid&&(!actualAck||same(x.body,ack)));
    const dispositions=[];
    for(const r of es){
      const comparisons=[];
      for(const [k,v] of Object.entries(r.body.payload)){
        if(k==='active'){if(v!=null)comparisons.push({field:k,decision:'local-obligation'});continue}
        // Do not silently ignore or declare supersession of differing fields.
        if(!equal(doc[k],v))return {status:'ACK_OBSERVED',reason:'unproved-disposition'};
        comparisons.push({field:k,value:v,decision:'exact'});
      }
      requireThat(comparisons.some(c=>c.decision==='exact'));
      dispositions.push({entryId:r.id,logicalDigest:r.body.logicalDigest,decision:'incorporated',proof:{comparisons}});
    }
    keys(localProof,'active media');
    requireThat(localProof.active.length===b.obligations.active.length&&localProof.media.length===b.obligations.media.length);
    for(const a of b.obligations.active){
      const p=localProof.active.find(x=>x.entryId===a.entryId&&x.digest===a.digest);requireThat(p?.resolution==='exact-owner-tagged-copy');
      const e=parse(resolveBytes(inv,p.evidence),{exact:true}), source=es.find(r=>r.id===a.entryId).body.payload.active;
      requireThat(e.owner===b.owner&&e.server===b.server&&same(e.active,source)&&sha(B(e.active))===a.digest);
      // Proof must match a currently inventoried owner-tagged synthetic mirror.
      requireThat(['opengym-state.json','opengym-state.next.json'].some(path=>inv.raw.get(path)?.equals(resolveBytes(inv,p.evidence))));
      for(const path of ['opengym-state.json','opengym-state.next.json'])if(inv.raw.has(path)){const m=parse(inv.raw.get(path));if(m.owner===b.owner&&m.server===b.server&&m.active!=null)requireThat(same(m.active,source))}
      for(const path of ['gym_stash','opengym-stash.json'])if(inv.raw.has(path))for(const e of Object.values(parse(inv.raw.get(path))))if(e.uid===b.owner&&e.server===b.server&&e.state?.active!=null)requireThat(same(e.state.active,source));
    }
    for(const f of b.obligations.media){const p=localProof.media.find(x=>x.entryId===f.entryId&&x.sha256===f.sha256&&x.byteLength===f.byteLength);requireThat(p);const bytes=resolveBytes(inv,p.evidence);requireThat(sha(bytes)===f.sha256&&bytes.length===f.byteLength)}
    return {status:'RECEIPT_CANDIDATE',ack:{rev:ack.rev,wid:ack.wid},doc,dispositions,localProof};
}
// A durable receipt is not independently sufficient. The driver must retain a
// live capability tying it to a verified attempt; a restart has no capability.
export function receiptStatus(inv,receipt,auth,live,observation){
  try{
    requireThat(inv.complete&&receipt.type==='receipt'&&same(inv.records.get(receipt.id),receipt));
    const b=receipt.body,cap=live.get(receipt.id);requireThat(cap&&cap.epochId===auth.epochId&&cap.digest===receipt.bodyDigest&&b.owner===auth.owner&&b.server===auth.server);
    const intent=inv.records.get(b.intent.id);requireThat(intent?.bodyDigest===b.intent.bodyDigest);
    const result=compare(inv,intent,observation,auth,b.localProof);requireThat(result.status==='RECEIPT_CANDIDATE'&&same(result.ack,b.ack)&&b.attemptId===intent.body.attemptId&&b.wireDigest===intent.body.wireDigest&&same(b.entries,intent.body.entries)&&b.epochId===intent.body.epochId);
    const bytes=resolveBytes(inv,b.committed.stateBytes);requireThat(D('committed-client-state',bytes)===b.committed.stateDigest&&same(parse(bytes,{exact:true}),result.doc)&&b.committed.rev===result.doc._rev&&b.committed.wid===result.doc._wid);
    for(const d of result.dispositions){const actual=b.disposition.find(x=>x.entryId===d.entryId);requireThat(actual&&actual.logicalDigest===d.logicalDigest&&actual.decision===d.decision);
      const proof=parse(resolveBytes(inv,actual.evidence),{exact:true});requireThat(same(proof,{proof:d.proof,digest:D('disposition',canonical(d.proof))}))}
    return {status:'ACKNOWLEDGED_RETAINED_SCOPED'};
  }catch{return HOLD('receipt-authority')}
}

// All referenced evidence must resolve; unknown/missing historical metadata
// cannot be treated as a complete inventory. This is graph integrity, not ACK.
export function validGraph(inv){
  try{
    requireThat(inv.complete);const attempts=new Set(),receipts=new Set(),events=new Map();
    for(const [path,bytes] of inv.raw)if(path.startsWith('p7-c1-records/')){const m=/^p7-c1-records\/([a-f0-9]{64})\.json$/.exec(path);requireThat(m&&inv.records.has(m[1])&&same(decode(bytes,m[1]),inv.records.get(m[1])))}
    for(const r of inv.records.values()){
      const b=r.body;requireThat(inv.raw.get(recordPath(r.id))?.equals(B(r)));
      if(r.type==='entry'){resolveEntry(inv,refEntry(r));const prev=events.get(b.eventId);requireThat(!prev||same(logical(prev.body),logical(b)));events.set(b.eventId,r);continue}
      const entries=b.entries.map(e=>resolveEntry(inv,e));
      requireThat(entries.every(e=>e.body.owner===b.owner&&e.body.server===b.server&&e.body.kind==='owned'&&e.body.source.medium==='synthetic-new-event')&&new Set(entries.map(e=>e.body.eventId)).size===entries.length);
      if(r.type==='intent'){
        requireThat(!attempts.has(b.attemptId));attempts.add(b.attemptId);
        const raw=resolveBytes(inv,b.base.stateBytes),state=parse(raw,{exact:true});
        requireThat(D('base-client-state',raw)===b.base.stateDigest&&(state===null?b.base.rev===0&&b.base.wid===null:state._rev===b.base.rev&&state._wid===b.base.wid));
        const planned=resolveBytes(inv,b.planned.stateBytes),wire=resolveBytes(inv,b.wire),w=parse(wire);
        keys(w,b.base.rev===0?'state baseRev stamped':'state baseRev baseWid stamped');
        requireThat(typeof w.stamped==='boolean'&&w.baseRev===b.base.rev&&(w.baseWid??null)===b.base.wid&&D('planned-state',planned)===b.planned.stateDigest&&D('wire',wire)===b.wireDigest&&same(parse(planned,{exact:true}),w.state)&&same(obligations(entries),b.obligations));
        let expected=state;for(const e of entries)expected=expected===null?structuredClone(e.body.payload):mergeStates(expected,e.body.payload);requireThat(same(expected,w.state));
      }else{
        const intent=inv.records.get(b.intent.id);requireThat(intent?.type==='intent'&&intent.bodyDigest===b.intent.bodyDigest);
        const a=intent.body;requireThat(!receipts.has(a.attemptId));receipts.add(a.attemptId);requireThat(b.attemptId===a.attemptId&&b.owner===a.owner&&b.server===a.server&&b.epochId===a.epochId&&b.wireDigest===a.wireDigest&&same(b.entries,a.entries));
        const bytes=resolveBytes(inv,b.committed.stateBytes),state=parse(bytes,{exact:true});
        requireThat(D('committed-client-state',bytes)===b.committed.stateDigest&&state?._wid===b.committed.wid&&state?._rev===b.committed.rev&&b.ack.wid===b.committed.wid&&b.ack.rev===a.base.rev+1);
        const base=parse(resolveBytes(inv,a.base.stateBytes),{exact:true}),w=parse(resolveBytes(inv,a.wire));
        const result=proveDisposition(inv,a,entries,base,w,b.ack,state,b.localProof);requireThat(result.status==='RECEIPT_CANDIDATE');
        for(const d of b.disposition){const expected=result.dispositions.find(x=>x.entryId===d.entryId);requireThat(expected&&expected.logicalDigest===d.logicalDigest&&expected.decision===d.decision);const e=parse(resolveBytes(inv,d.evidence),{exact:true});keys(e,'proof digest');requireThat(same(e.proof,expected.proof)&&e.digest===D('disposition',canonical(e.proof)))}
      }
    }
    return true;
  }catch{return false}
}

// Raw, unreferenced evidence is retained and explicitly held, not silently
// promoted into an entry or treated as a receipt. Staged evidence between
// publication steps may also appear here; this is a per-item status, not GC.
export function orphanEvidence(inv){
  const refs=new Set();
  for(const r of inv.records.values()){
    const b=r.body,add=x=>{if(x?.id)refs.add(evidencePath(x.id))};
    if(r.type==='entry')add(b.source.raw);
    if(r.type==='intent'){add(b.base.stateBytes);add(b.planned.stateBytes);add(b.wire)}
    if(r.type==='receipt'){add(b.committed.stateBytes);for(const d of b.disposition)add(d.evidence);for(const p of [...b.localProof.active,...b.localProof.media])add(p.evidence)}
  }
  return [...inv.raw.keys()].filter(p=>p.startsWith('p7-c1-evidence/')&&!refs.has(p)).map(path=>({path,status:'RECOVERY_HOLD'}));
}
