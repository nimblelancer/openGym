import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {adapter,vault,inventory,publish,recordPath,evidencePath,unionInventories} from './storage.mjs';
import {canonical,parse,record,logical,id,D,sha,refEntry,same} from './contract.mjs';
import {scope,plan,validGraph,compare,receiptStatus,orphanEvidence} from './planner.mjs';
import {driver} from './driver.mjs';
import {server} from './auth-fixture.mjs';
const B=x=>Buffer.from(canonical(x)),state=(extra={})=>({workouts:[],routines:[],note:'synthetic',...extra});
const auth={owner:'fixture',server:'https://fixture.invalid',epochId:id()};
async function root(t){const p=await mkdtemp(join(tmpdir(),'c1-review-'));t.after(()=>rm(p,{recursive:true,force:true}));return p}
async function entry(v,payload,eventId=id(),recordId=id()){
  const b={eventId,owner:auth.owner,server:auth.server,kind:'owned',at:1,payload};
  const raw=await v.evidence(B({eventId,...logical(b)}));
  return record('entry',{...b,source:{medium:'synthetic-new-event',raw,selector:null},logicalDigest:D('logical-entry',canonical(logical(b)))},recordId);
}
test('Q2 review: actual independent disk same-path divergent record/evidence copies retained and held',async t=>{
  const p=await root(t),q=await root(t),a=adapter(p),b=adapter(q),av=await vault(a),bv=await vault(b),rid=id(),eid=id();
  const x=await entry(av,state({note:'left'}),id(),rid),y=await entry(bv,state({note:'right'}),id(),rid);
  await av.record(x);await bv.record(y);
  await publish(a,evidencePath(eid),Buffer.from('left bytes'));await publish(b,evidencePath(eid),Buffer.from('right bytes'));
  const left=await inventory(a),right=await inventory(b);assert.equal(left.complete,true);assert.equal(right.complete,true);
  const union=unionInventories([{medium:'native',inventory:left},{medium:'browser-fixture',inventory:right}]);
  assert.equal(union.complete,false);assert.ok(union.held.includes('record-collision'));assert.ok(union.held.includes('same-path-divergence'));
  for(const [medium,r,bytes] of [['native',x,'left bytes'],['browser-fixture',y,'right bytes']]){
    assert.ok(union.copies.find(c=>c.medium===medium&&c.path===recordPath(rid)).bytes.equals(B(r)));
    assert.equal(union.copies.find(c=>c.medium===medium&&c.path===evidencePath(eid)).bytes.toString(),bytes);
  }
  assert.equal(plan(union,auth,new Set([x.body.eventId]),{rev:0,state:null},[refEntry(x)]).status,'RECOVERY_HOLD');
  assert.equal(scope(union,auth).rawCopies.filter(c=>c.path===recordPath(rid)).length,2);
  assert.ok((await readFile(join(p,recordPath(rid)))).equals(B(x)));assert.ok((await readFile(join(q,recordPath(rid)))).equals(B(y)));
});
test('Q2 review: delayed underlying write after deadline is a cold orphan, not verified publication',async t=>{
  const p=await root(t),a=adapter(p),v=await vault(a),e=await entry(v,state());let release,entered,finished;
  const gate=new Promise(r=>{release=r}),started=new Promise(r=>{entered=r}),done=new Promise(r=>{finished=r});
  const delayed={...a,async writeFile(o){entered();try{await gate;return await a.writeFile(o)}finally{finished()}}};
  const d=await vault(delayed),late=d.record(e,Date.now()+100);await started;
  try{await assert.rejects(late,/deadline/);assert.equal((await inventory(a)).records.size,0);await assert.rejects(()=>d.check())}finally{release();await done}
  const cold=await inventory(a);assert.ok(cold.raw.get(recordPath(e.id)).equals(B(e)));assert.equal(scope(cold,auth).statuses[0].status,'RECOVERY_HOLD');
  assert.equal(plan(cold,auth,new Set(),{rev:0,state:null},[refEntry(e)]).status,'RECOVERY_HOLD');await assert.rejects(()=>d.check());
  const raw=Buffer.from('unreferenced staged bytes'),path=evidencePath(id());await publish(a,path,raw);
  const next=await inventory(a);assert.deepEqual(orphanEvidence(next),[{path,status:'RECOVERY_HOLD'}]);assert.ok(next.raw.get(path).equals(raw));
  await assert.rejects(()=>publish(a,recordPath(id())+'/extra',B(e)));
});
test('Q3 review: actual stamped conflicting field disposition is HOLD, reset/tombstone blocked before PUT', {timeout:180000},async t=>{
  const s=await server(t,'C1 review disposition'),p=await root(t),a=adapter(p),d=await driver(a,s);
  const original=state({_ts:100,note:'newer on server',edited:{note:100}});
  const initial=await s.send('/api/data','PUT',JSON.stringify({state:original,baseRev:0,stamped:true}));assert.equal(initial.status,200);
  const e=await d.event(state({_ts:10,note:'older local',edited:{note:10}}));
  const base=await d.readBase(),out=await d.attempt([e],base);
  assert.equal(out.ack?.status,200);assert.equal(out.status,'ACK_OBSERVED');assert.equal(out.reason,'unproved-disposition');assert.equal(out.receipt,undefined);
  assert.equal((await s.get()).state.note,'newer on server');assert.equal((await s.get()).rev,base.rev+1);
  const inv=await inventory(a);assert.equal([...inv.records.values()].filter(r=>r.type==='receipt').length,0);assert.ok(inv.raw.get(recordPath(e.id)).equals(B(e)));
  assert.equal((await d.attempt([e],await d.readBase())).status,'RECOVERY_HOLD');
  for(const payload of [state({resetAt:200}),state({deleted:{workouts:{fixture:200}}})]){
    const e2=await d.event(payload),before=await d.readBase();assert.equal((await d.attempt([e2],before)).status,'RECOVERY_HOLD');assert.equal((await s.get()).rev,before.rev);
  }
});
test('Q3/Q4 review: self-consistent forged historical receipt proof, duplicate receipt and missing record bytes HOLD', {timeout:180000},async t=>{
  const s=await server(t,'C1 review graph'),p=await root(t),a=adapter(p),d=await driver(a,s);
  const e=await d.event(state()),out=await d.attempt([e],await d.readBase());assert.equal(out.status,'ACKNOWLEDGED_RETAINED_SCOPED');
  const fresh=await d.event(state({note:'another'})),inv=await inventory(a);assert.equal(validGraph(inv),true);
  const b=out.receipt.body,proof={comparisons:[{field:'note',decision:'exact',value:'forged'}]};
  const bytes=B({proof,digest:D('disposition',canonical(proof))}),ref={id:id(),sha256:sha(bytes),byteLength:bytes.length};
  const forged=record('receipt',{...b,disposition:[{...b.disposition[0],evidence:ref}]},out.receipt.id);
  const bad={...inv,raw:new Map(inv.raw),records:new Map(inv.records)};
  bad.raw.set(evidencePath(ref.id),bytes);bad.raw.set(recordPath(forged.id),B(forged));bad.records.set(forged.id,forged);
  assert.equal(validGraph(bad),false);assert.equal(plan(bad,d.auth,d.fresh,await d.readBase(),[refEntry(fresh)]).status,'RECOVERY_HOLD');
  const duplicate=record('receipt',b),dup={...inv,raw:new Map(inv.raw),records:new Map(inv.records)};
  dup.raw.set(recordPath(duplicate.id),B(duplicate));dup.records.set(duplicate.id,duplicate);assert.equal(validGraph(dup),false);
  const missing={...inv,raw:new Map(inv.raw)};missing.raw.delete(recordPath(e.id));assert.equal(validGraph(missing),false);
  assert.equal(receiptStatus(bad,forged,d.auth,d.live,out.observation).status,'RECOVERY_HOLD');
});
test('Q3 review: actual revocation invalidates fresh and receipt capabilities for entire fixture epoch', {timeout:180000},async t=>{
  const s=await server(t,'C1 review revoke'),p=await root(t),a=adapter(p),d=await driver(a,s);
  const e=await d.event(state()),out=await d.attempt([e],await d.readBase());assert.equal(out.status,'ACKNOWLEDGED_RETAINED_SCOPED');
  const fresh=await d.event(state({note:'not sent'})),base=await d.readBase();
  assert.equal((await s.revoke()).status,200);assert.equal((await s.send('/api/me')).status,401);
  assert.equal((await d.verify(out.receipt,out.observation)).status,'RECOVERY_HOLD');assert.equal(d.fresh.size,0);assert.equal(d.live.size,0);
  assert.equal((await d.attempt([fresh],base)).status,'RECOVERY_HOLD');await assert.rejects(()=>d.event(state()));
  const inv=await inventory(a);assert.ok(inv.raw.get(recordPath(e.id)).equals(B(e)));assert.ok(inv.raw.get(recordPath(fresh.id)).equals(B(fresh)));
  assert.equal([...inv.records.values()].filter(r=>r.type==='intent').length,1);
});
test('Q1 review: exact intent and receipt schema rejects malformed references and extra keys', {timeout:180000},async t=>{
  const s=await server(t,'C1 review schema'),p=await root(t),d=await driver(adapter(p),s);
  const e=await d.event(state()),out=await d.attempt([e],await d.readBase());assert.equal(out.status,'ACKNOWLEDGED_RETAINED_SCOPED');
  for(const r of [out.intent,out.receipt]){
    assert.throws(()=>record(r.type,{...r.body,extra:1}));assert.throws(()=>record(r.type,{...r.body,entries:[]}));
    assert.throws(()=>record(r.type,{...r.body,entries:[{...r.body.entries[0],bodyDigest:'bad'}]}));
    assert.throws(()=>record(r.type,{...r.body,epochId:null}));
  }
  assert.throws(()=>record('intent',{...out.intent.body,base:{...out.intent.body.base,wid:'0123456789abcdef'}}));
  assert.throws(()=>record('receipt',{...out.receipt.body,ack:{rev:'1',wid:out.receipt.body.ack.wid}}));
});
