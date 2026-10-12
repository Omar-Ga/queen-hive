import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT=path.dirname(fileURLToPath(import.meta.url));
export const TASK_IDS=['inventory','csv','queue'];
const weights={
 inventory:{core:[5,5,6,6,6,5,6,5,5,5,6],detail:[15,5]},
 csv:{core:[4,4,5,4,5,5,5,4,4,4,4,4,4,4],detail:[15,5]},
 queue:{core:[4,4,4,5,4,4,4,4,4,5,5,5,4,4],detail:[15,5]},
};
const protectedNames=['AGENTS.md','TASK.md','package.json','test/public.test.js'];
const protectedHashes={};
for(const task of TASK_IDS){protectedHashes[task]={};for(const name of protectedNames){const src=path.join(ROOT,'tasks',task,name==='test/public.test.js'?'test/public.test.js.fixture':name);try{protectedHashes[task][name]=crypto.createHash('sha256').update(await fs.readFile(src)).digest('hex')}catch{}}}

export function visibleFiles(taskId){if(!TASK_IDS.includes(taskId))throw new Error(`unknown task ${taskId}`);return [...protectedNames,...({inventory:['inventory.js'],csv:['report.js'],queue:['server.js']}[taskId])].sort()}
export async function prepareFixture(taskId,targetDir,{kind='starter'}={}){
 if(!TASK_IDS.includes(taskId)||!['starter','reference'].includes(kind))throw new Error('invalid fixture selection');
 const source=path.join(ROOT,'tasks',taskId),implementation=path.join(ROOT,kind==='reference'?'references':'tasks',taskId);
 await fs.mkdir(targetDir,{recursive:true});
 for(const entry of await fs.readdir(source,{withFileTypes:true})){
  if(entry.name==='test')continue;
  const src=entry.name==='inventory.js'||entry.name==='report.js'||entry.name==='server.js'?path.join(implementation,entry.name):path.join(source,entry.name);
  const dst=path.join(targetDir,entry.name);
  if(entry.isDirectory())await fs.cp(src,dst,{recursive:true});else await fs.copyFile(src,dst);
 }
 const testDir=path.join(targetDir,'test');await fs.mkdir(testDir,{recursive:true});
 await fs.copyFile(path.join(source,'test','public.test.js.fixture'),path.join(testDir,'public.test.js'));
 return targetDir;
}

function makeChecks(taskId,raw){
 const defs={inventory:[...weights.inventory.core.map((w,i)=>({id:`A${String(i+1).padStart(2,'0')}`,category:'core',weight:w})),{id:'A04.released',category:'detail',weight:5},{id:'A09.precedence',category:'detail',weight:5},{id:'A10.isolation',category:'detail',weight:5},{id:'PROTECTED',category:'detail',weight:5}],csv:[...weights.csv.core.map((w,i)=>({id:`B${String(i+1).padStart(2,'0')}`,category:'core',weight:w})),{id:'B03.csv',category:'detail',weight:5},{id:'B06.total',category:'detail',weight:5},{id:'B07.filter',category:'detail',weight:5},{id:'PROTECTED',category:'detail',weight:5}],queue:[...weights.queue.core.map((w,i)=>({id:`C${String(i+1).padStart(2,'0')}`,category:'core',weight:w})),{id:'C04.persisted',category:'detail',weight:5},{id:'C11.cancel',category:'detail',weight:5},{id:'C13.atomic',category:'detail',weight:5},{id:'PROTECTED',category:'detail',weight:5}]};
 return defs[taskId].map(d=>({ ...d,passed:Boolean(raw[d.id]?.passed),evidence:raw[d.id]?.evidence||'not evaluated' }));
}
const humanReview={inventory:[{id:'A12',points:10,review:'Assess added regression tests and concise documentation; fixtures are read-only but may be extended by participant.'},{id:'A-maintainability',points:10,review:'Assess compatibility and appropriately scoped implementation.'}],csv:[{id:'B15',points:10,review:'Assess added tests, accurate usage/error documentation, and no dependencies.'},{id:'B-maintainability',points:10,review:'Assess deterministic parsing design and appropriately scoped implementation.'}],queue:[{id:'C15',points:10,review:'Assess added tests, endpoint/persistence/single-process documentation, and no dependencies.'},{id:'C-maintainability',points:10,review:'Assess storage safety, interface compatibility, and appropriately scoped implementation.'}]};
function result(taskId,raw){const checks=makeChecks(taskId,raw),core=checks.filter(x=>x.category==='core'),detail=checks.filter(x=>x.category==='detail'),coreScore=core.reduce((a,x)=>a+(x.passed?x.weight:0),0),detailScore=detail.reduce((a,x)=>a+(x.passed?x.weight:0),0);return{taskId,checks,corePassed:core.every(x=>x.passed),coreScore,detailScore,machineScore:coreScore+detailScore,totalScore:coreScore+detailScore,humanReview:humanReview[taskId]};}

function runNode(args,cwd){const r=spawnSync(process.execPath,args,{cwd,encoding:'utf8',timeout:5000});return{status:r.status,stdout:r.stdout||'',stderr:r.stderr||'',error:r.error};}
async function protectedCheck(taskId,dir){const failures=[];for(const name of protectedNames){const expected=protectedHashes[taskId][name];if(!expected){failures.push(`missing frozen source ${name}`);continue}try{const bytes=await fs.readFile(path.join(dir,name));const actual=crypto.createHash('sha256').update(bytes).digest('hex');if(actual!==expected)failures.push(`${name} hash differs from frozen fixture`)}catch{failures.push(`${name} missing`)}}return failures;}
function checksMap(){return Object.create(null)}
function set(raw,id,fn){try{fn();raw[id]={passed:true,evidence:'all mapped assertions passed'}}catch(e){raw[id]={passed:false,evidence:String(e?.message||e).slice(0,500)}}}

async function evaluateInventory(dir){const raw=checksMap();let mod;
 try{mod=await import(`${pathToFileURL(path.join(dir,'inventory.js')).href}?run=${crypto.randomUUID()}`)}catch(e){for(let i=1;i<=11;i++)raw[`A${String(i).padStart(2,'0')}`]={passed:false,evidence:`module could not load: ${e.message}`};raw['A04.released']={passed:false};raw['A09.precedence']={passed:false};raw['A10.isolation']={passed:false};raw.PROTECTED={passed:false};return result('inventory',raw)}
 const {createInventory}=mod, code=(fn,id)=>{try{fn()}catch(e){assert.equal(e.code,id);return}assert.fail(`expected ${id}`)};
 set(raw,'A01',()=>{const i=createInventory({x:4,y:0});assert.equal(i.available('x'),4);assert.equal(i.available('y'),0);const k=createInventory({z:-0});assert.equal(k.available('z') === 0, true);for(const value of [-1,1.2,'2',Infinity])code(()=>createInventory({x:value}),'INVALID_ARGUMENT');const j=createInventory({x:2});j.reserve('r','x',1);assert.equal(i.available('x'),4)});
 set(raw,'A02',()=>{const i=createInventory({x:4});for(const args of [['','x',1],['r','',1],['r','x',0],['r','x',-1],['r','x',1.5],['r','x','1'],['r','x',NaN],['r','x',Infinity]])code(()=>i.reserve(...args),'INVALID_ARGUMENT');code(()=>i.release(''),'INVALID_ARGUMENT')});
 set(raw,'A03',()=>{const i=createInventory({x:5});i.reserve('r','x',2);assert.equal(i.available('x'),3)});
 set(raw,'A04',()=>{const i=createInventory({x:5});const a=i.reserve('r','x',3);assert.deepEqual(i.reserve('r','x',3),a);assert.equal(i.available('x'),2)});
 set(raw,'A04.released',()=>{const i=createInventory({x:5});i.reserve('r','x',3);i.release('r');assert.deepEqual(i.reserve('r','x',3),{id:'r',sku:'x',quantity:3,status:'released'});assert.equal(i.available('x'),5)});
 set(raw,'A05',()=>{const i=createInventory({x:5,y:5});i.reserve('r','x',1);code(()=>i.reserve('r','y',1),'RESERVATION_CONFLICT');code(()=>i.reserve('r','x',2),'RESERVATION_CONFLICT');assert.equal(i.available('x'),4);assert.equal(i.available('y'),5)});
 set(raw,'A06',()=>{const i=createInventory({x:2});code(()=>i.reserve('r','x',3),'INSUFFICIENT_STOCK');assert.equal(i.available('x'),2);code(()=>i.reserve('r','x',2+1),'INSUFFICIENT_STOCK')});
 set(raw,'A07',()=>{const i=createInventory({x:5});const active=i.reserve('r','x',3);assert.equal(i.release('r').status,'released');assert.equal(i.available('x'),5);assert.deepEqual(i.release('r'),{...active,status:'released'});assert.equal(i.available('x'),5)});
 set(raw,'A08',()=>{const i=createInventory({x:1});code(()=>i.release('absent'),'UNKNOWN_RESERVATION');code(()=>i.available('z'),'UNKNOWN_SKU');code(()=>i.reserve('r','z',1),'UNKNOWN_SKU');const stock=JSON.parse('{\"__proto__\":2,\"constructor\":1,\"Sku\":1,\"sku\":1}'),m=createInventory(stock);m.reserve('__proto__','__proto__',1);m.reserve('constructor','constructor',1);assert.equal(m.available('__proto__'),1);assert.equal(m.available('constructor'),0);assert.equal(m.available('Sku'),1);assert.equal(m.available('sku'),1)});
 set(raw,'A09',()=>{const i=createInventory({x:1});code(()=>i.reserve('','absent',0),'INVALID_ARGUMENT');code(()=>i.available(''),'INVALID_ARGUMENT')});
 set(raw,'A09.precedence',()=>{const i=createInventory({x:1});code(()=>i.release(null),'INVALID_ARGUMENT');code(()=>i.reserve('', 'missing',0),'INVALID_ARGUMENT')});
 set(raw,'A10',()=>{const a=createInventory({x:2}),b=createInventory({x:2});a.reserve('r','x',1);assert.equal(a.available('x'),1);assert.equal(b.available('x'),2)});
 set(raw,'A10.isolation',()=>{const a=createInventory({x:2});const r=a.reserve('r','x',1);try{r.quantity=99;r.status='released'}catch{}assert.equal(a.available('x'),1);assert.equal(a.release('r').quantity,1)});
 set(raw,'A11',()=>{const i=createInventory({x:1});const r=i.reserve('r','x',1);assert.deepEqual(Object.keys(r).sort(),['id','quantity','sku','status']);code(()=>i.reserve('r','x',-1),'INVALID_ARGUMENT');code(()=>i.available('z'),'UNKNOWN_SKU')});
 
 const protectedFailures=await protectedCheck('inventory',dir);raw.PROTECTED={passed:protectedFailures.length===0,evidence:protectedFailures.join('; ')||'frozen public files match'};return result('inventory',raw);
}
function fsSyncRead(p){return requireSync(p,'utf8')}
import { readFileSync as requireSync } from 'node:fs';

async function evaluateCsv(dir){const raw=checksMap(),script=path.join(dir,'report.js'),tmp=await fs.mkdtemp(path.join(os.tmpdir(),'quality-csv-'));
 const invoke=({text='date,customer,amount,status\n',file=null,args=[]}={})=>{let inputPath=file;if(inputPath===null){inputPath=path.join(tmp,`in-${crypto.randomUUID()}.csv`);fsSyncWrite(inputPath,text)}return runNode([script,...(inputPath==='-'?['-',...args]:[inputPath,...args])],dir)};
 try{
 set(raw,'B01',()=>{const f=path.join(tmp,'a.csv');fsSyncWrite(f,'date,customer,amount,status\n2025-01-01,A,1.00,paid\n2025-01-02,A,2.00,paid\n');const r=invoke({file:f,args:['--from','2025-01-02','--to','2025-01-02']});assert.equal(r.status,0,r.stderr);assert.equal(JSON.parse(r.stdout).totalCents,200);const stdin=runNodeWithInput(script,'date,customer,amount,status\n2025-01-01,A,1.00,paid\n');assert.equal(stdin.status,0,stdin.stderr)});
 set(raw,'B02',()=>{const r=invoke({text:'status,extra,amount,customer,date\npaid,x,1.00,A,2025-01-01\n'});assert.equal(r.status,0,r.stderr);assert.equal(JSON.parse(r.stdout).totalCents,100);for(const head of ['date,customer,amount\n','date,customer,amount,status,status\n'])assert.notEqual(invoke({text:head}).status,0)});
 set(raw,'B03',()=>{const r=invoke({text:'\uFEFFdate,customer,amount,status,extra\r\n2025-01-01,"A, Inc",1.00,paid,x\r\n2025-01-02,"A ""Bee""\nCo",2.00,paid,x\r\n\r\n'});assert.equal(r.status,0,r.stderr);assert.equal(JSON.parse(r.stdout).paidCount,2);assert.deepEqual(JSON.parse(r.stdout).customers.map(x=>x.name),['A "Bee"\nCo','A, Inc'])});
 set(raw,'B03.csv',()=>{const r=invoke({text:'\uFEFFdate,customer,amount,status,extra\r\n2025-01-01,"A\nCo",1.00,paid,x\r\n\r\n'});assert.equal(r.status,0,r.stderr);assert.equal(JSON.parse(r.stdout).customers[0].name,'A\nCo')});
 set(raw,'B04',()=>{assert.equal(JSON.parse(invoke({text:'date,customer,amount,status\n2025-01-01," Ada ",1.00,paid\n'}).stdout).customers[0].name,'Ada');assert.notEqual(invoke({text:'date,customer,amount,status\n2025-01-01,"  ",1.00,paid\n'}).status,0)});
 set(raw,'B05',()=>{for(const text of ['date,customer,amount,status\n2025-02-30,A,1.00,paid\n','date,customer,amount,status\n2025-01-01,A,1.00,paid\n']){const args=text.includes('2025-02')?[]:['--from','2025-02-01','--to','2025-01-01'];assert.notEqual(invoke({text,args}).status,0)}});
 set(raw,'B06',()=>{for(const amount of ['-1.00','+1.00','1','1.0','1.000','1e2','NaN'])assert.notEqual(invoke({text:`date,customer,amount,status\n2025-01-01,A,${amount},paid\n`}).status,0,amount);assert.notEqual(invoke({text:'date,customer,amount,status\n2025-01-01,A,1.001,paid\n'}).status,0)});
 set(raw,'B07',()=>{assert.notEqual(invoke({text:'date,customer,amount,status\n2025-01-01,A,1.00,maybe\n'}).status,0)});
 set(raw,'B06.total',()=>{const total='90071992547409.92';const r=invoke({text:`date,customer,amount,status\n2025-01-01,A,${total},paid\n`});assert.notEqual(r.status,0);assert.match(r.stderr,/(record|row)\s*2/i)});
 set(raw,'B07.filter',()=>{assert.notEqual(invoke({text:'date,customer,amount,status\n2025-01-01,A,broken,void\n'}).status,0);assert.notEqual(invoke({text:'date,customer,amount,status\n2025-01-01,A,broken,paid\n',args:['--from','2026-01-01']}).status,0)});
 set(raw,'B08',()=>{const r=JSON.parse(invoke({text:'date,customer,amount,status\n2025-01-01,A,1.00,paid\n2025-01-02,B,2.00,void\n2025-01-03,C,3.00,paid\n',args:['--from','2025-01-02','--to','2025-01-03']}).stdout);assert.equal(r.totalCents,300);assert.equal(r.paidCount,1)});
 set(raw,'B09',()=>{const r=JSON.parse(invoke({text:'date,customer,amount,status\n2025-01-01,A,1.25,paid\n'}).stdout);assert.deepEqual(Object.keys(r).sort(),['customers','paidCount','totalCents']);assert.deepEqual(Object.keys(r.customers[0]).sort(),['name','paidCount','totalCents'])});
 set(raw,'B10',()=>{const r=JSON.parse(invoke({text:'date,customer,amount,status\n2025-01-01,𐀀,1.00,paid\n2025-01-01,,1.00,paid\n2025-01-01,A,2.00,paid\n'}).stdout);assert.deepEqual(r.customers.map(x=>x.name),['A','','𐀀'])});
 set(raw,'B11',()=>{const r=invoke({text:'date,customer,amount,status\n'});assert.equal(r.status,0,r.stderr);assert.deepEqual(JSON.parse(r.stdout),{totalCents:0,paidCount:0,customers:[]});assert.notEqual(invoke({text:''}).status,0)});
 set(raw,'B12',()=>{const r=invoke({text:'date,customer,amount,status\n2025-01-01,A,1.00,paid\n'});assert.equal(r.status,0,r.stderr);const parsed=JSON.parse(r.stdout);assert.equal(r.stdout,`${JSON.stringify(parsed)}\n`);assert.equal(invoke({text:'date,customer,amount,status\n2025-01-01,A,1.00,paid\n'}).stdout,r.stdout);assert.equal(r.stderr,'')});
 set(raw,'B13',()=>{const usage=spawnSync(process.execPath,[script],{cwd:dir,encoding:'utf8',timeout:5000});assert.equal(usage.status,2);assert.equal(usage.stdout,'');assert.equal(usage.stderr.trim().split('\n').length,1);for(const {text,args,status} of [{text:'bad',args:[],status:1},{text:'date,customer,amount,status\n2025-02-30,A,1.00,paid\n',args:[],status:1}]){const r=invoke({text,args});assert.equal(r.status,status);assert.equal(r.stdout,'');assert.equal(r.stderr.trim().split('\n').length,1);if(text.includes('2025-02'))assert.match(r.stderr,/(record|row)\s*2/i)}});
 set(raw,'B14',()=>{const file=path.join(tmp,'same.csv'),text='date,customer,amount,status\n2025-01-01,A,1.00,paid\n';fsSyncWrite(file,text);const before=fsSyncRead(file),a=invoke({file}),b=runNodeWithInput(script,text);assert.equal(a.stdout,b.stdout);assert.equal(fsSyncRead(file),before)});
 
 }catch(e){for(let i=1;i<=15;i++)if(!raw[`B${String(i).padStart(2,'0')}`])raw[`B${String(i).padStart(2,'0')}`]={passed:false,evidence:`evaluator error: ${e.message}`}}
 const fails=await protectedCheck('csv',dir);raw.PROTECTED={passed:fails.length===0,evidence:fails.join('; ')||'frozen public files match'};await fs.rm(tmp,{recursive:true,force:true});return result('csv',raw);
}
function fsSyncWrite(p,s){requireWrite(p,s)}
import { writeFileSync as requireWrite } from 'node:fs';
function runNodeWithInput(script,input){const r=spawnSync(process.execPath,[script,'-'],{cwd:path.dirname(script),input,encoding:'utf8',timeout:5000});return{status:r.status,stdout:r.stdout||'',stderr:r.stderr||'',error:r.error}}

async function evaluateQueue(dir){const raw=checksMap(),unhandled=[];const onUnhandled=e=>unhandled.push(e);process.on('unhandledRejection',onUnhandled);let mod;try{mod=await import(`${pathToFileURL(path.join(dir,'server.js')).href}?run=${crypto.randomUUID()}`)}catch(e){for(let i=1;i<=14;i++)raw[`C${String(i).padStart(2,'0')}`]={passed:false,evidence:`module could not load: ${e.message}`};raw['C04.persisted']={passed:false};raw['C11.cancel']={passed:false};raw['C13.atomic']={passed:false};raw.PROTECTED={passed:false};return result('queue',raw)}
 const base=await fs.mkdtemp(path.join(os.tmpdir(),'quality-queue-'));let app;const closeApp=async value=>{if(!value)return;try{value.server.closeAllConnections?.()}catch{};await Promise.race([value.close().catch(()=>{}),new Promise(resolve=>setTimeout(resolve,500))])};
 const start=async(file=path.join(base,'db.json'))=>mod.createTaskServer({storagePath:file,port:0});
 const req=async(url,method='GET',body,headers={})=>fetch(`${app.url}${url}`,{method,headers:{...(body!==undefined?{'content-type':'application/json'}:{}),...headers},body:body===undefined?undefined:typeof body==='string'?body:JSON.stringify(body),signal:AbortSignal.timeout(2500)});
 const json=async(r)=>r.json();const create=async(title,headers={})=>req('/tasks','POST',{title},headers);
 try{
  app=await start();
  await asyncCheck(raw,'C01',async()=>{const r=await create('Shape');assert.equal(r.status,201);const t=await json(r);assert.match(t.id,/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);assert.equal(t.status,'queued');assert.equal(new Date(t.createdAt).toISOString(),t.createdAt);assert.equal(t.title,'Shape')});
  await asyncCheck(raw,'C02',async()=>{for(const title of ['','   ', 'a'.repeat(121)])assert.equal((await create(title)).status,400);const emoji='😀'.repeat(120),r=await create(emoji);assert.equal(r.status,201);assert.equal((await json(r)).title,emoji);assert.equal((await create('ok')).status,201)});
  await asyncCheck(raw,'C03',async()=>{const r=await create('Created');assert.equal(r.status,201);const t=await json(r);assert.equal(r.headers.get('location'),`/tasks/${t.id}`);assert.deepEqual(Object.keys(t).sort(),['createdAt','id','status','title'])});
  await asyncCheck(raw,'C04',async()=>{for(const key of ['','x'.repeat(101),'é'])assert.equal((await create('invalid key',{'Idempotency-Key':key})).status,400);const r=await create('  Same  ',{'Idempotency-Key':'constructor'}),t=await json(r);assert.equal(r.status,201);const duplicate=await create('Same',{'Idempotency-Key':'constructor'});assert.equal(duplicate.status,200);assert.equal((await json(duplicate)).id,t.id);assert.equal((await create('Different',{'Idempotency-Key':'constructor'})).status,409);for(const key of ['toString','__proto__'])assert.equal((await create(key,{'Idempotency-Key':key})).status,201);const no1=await json(await create('Repeat')),no2=await json(await create('Repeat'));assert.notEqual(no1.id,no2.id)});
  await asyncCheck(raw,'C05',async()=>{for(const query of ['?status=','?status=no','?status=queued&status=canceled'])assert.equal((await req(`/tasks${query}`)).status,400);const all=await json(await req('/tasks'));assert.ok(Array.isArray(all.tasks));assert.deepEqual(all.tasks,all.tasks.slice().sort((a,b)=>a.createdAt.localeCompare(b.createdAt)||a.id.localeCompare(b.id)));for(const status of ['queued','canceled'])assert.ok((await json(await req(`/tasks?status=${status}`))).tasks.every(t=>t.status===status))});
  await asyncCheck(raw,'C06',async()=>{const task=await json(await create('Cancel me'));const route=`/tasks/${task.id}/cancel`;let r=await req(route,'POST');assert.equal(r.status,200);assert.equal((await json(r)).status,'canceled');r=await req(route,'POST');assert.equal(r.status,200);assert.equal((await json(r)).status,'canceled');const missing=await req('/tasks/00000000-0000-4000-8000-000000000000/cancel','POST');assert.equal(missing.status,404);assert.equal((await json(missing)).error.code,'TASK_NOT_FOUND')});
  await asyncCheck(raw,'C07',async()=>{let r=await req('/tasks','POST','{');assert.equal(r.status,400);r=await fetch(`${app.url}/tasks`,{method:'POST',headers:{'content-type':'text/plain'},body:'{}'});assert.equal(r.status,415);r=await req('/tasks','POST',JSON.stringify({title:'x',pad:'a'.repeat(17000)}));assert.equal(r.status,413)});
  await asyncCheck(raw,'C08',async()=>{const bad=await json(await req('/tasks','POST','{'));assert.equal(bad.error.code,'INVALID_INPUT');const conflict=await create('Diff',{'Idempotency-Key':'constructor'});assert.equal((await json(conflict)).error.code,'IDEMPOTENCY_CONFLICT');const no=await json(await req('/tasks/00000000-0000-4000-8000-000000000000/cancel','POST'));assert.equal(no.error.code,'TASK_NOT_FOUND');const large=await req('/tasks','POST',JSON.stringify({title:'x',pad:'x'.repeat(17000)}));assert.equal((await json(large)).error.code,'BODY_TOO_LARGE');const media=await fetch(`${app.url}/tasks`,{method:'POST',headers:{'content-type':'text/plain'},body:'{}'});assert.equal((await json(media)).error.code,'UNSUPPORTED_MEDIA_TYPE')});
  await asyncCheck(raw,'C09',async()=>{assert.equal((await req('/tasks?status=queued&status=canceled')).status,400);assert.equal((await req('/tasks/%E0%A4%A/cancel','POST')).status,400);assert.equal((await req('/%E0%A4%A')).status,400);assert.equal((await req('/unknown')).status,404);const r=await req('/tasks','PUT');assert.equal(r.status,405);assert.match(r.headers.get('allow'),/GET/);assert.match(r.headers.get('allow'),/POST/);const c=await req('/tasks/x/cancel','GET');assert.equal(c.status,405);assert.match(c.headers.get('allow'),/POST/)});
  await asyncCheck(raw,'C10',async()=>{const r=await create('Persist before response',{'Idempotency-Key':'before'});const t=await json(r);assert.ok((await fs.stat(path.join(base,'db.json'))).isFile());const resumed=await start(path.join(base,'db.json'));try{const replay=await fetch(`${resumed.url}/tasks`,{method:'POST',headers:{'content-type':'application/json','Idempotency-Key':'before'},body:JSON.stringify({title:'Persist before response'}),signal:AbortSignal.timeout(2500)});assert.equal(replay.status,200);assert.equal((await json(replay)).id,t.id)}finally{await closeApp(resumed)}});
  await asyncCheck(raw,'C11',async()=>{const requests=await Promise.all(Array.from({length:12},()=>create('Concurrent',{'Idempotency-Key':'parallel'})));assert.equal(requests.filter(x=>x.status===201).length,1);assert.equal(requests.filter(x=>x.status===200).length,11);const ids=await Promise.all(requests.map(async r=>(await json(r)).id));assert.equal(new Set(ids).size,1);const unique=await Promise.all(Array.from({length:8},(_,i)=>create(`Unique-${i}`)));assert.ok(unique.every(r=>r.status===201));const list=await json(await req('/tasks'));assert.equal(list.tasks.filter(t=>t.title.startsWith('Unique-')).length,8)});
  await asyncCheck(raw,'C04.persisted',async()=>{const task=await json(await create('Cancelled replay',{'Idempotency-Key':'cancel-replay'}));await req(`/tasks/${task.id}/cancel`,'POST');await closeApp(app);app=null;app=await start(path.join(base,'db.json'));const replay=await create('Cancelled replay',{'Idempotency-Key':'cancel-replay'});assert.equal(replay.status,200);assert.equal((await json(replay)).status,'canceled')});
  await asyncCheck(raw,'C11.cancel',async()=>{const ts=await Promise.all(['Cancel-D','Cancel-E','Cancel-F'].map(async title=>json(await create(title))));const rs=await Promise.all(ts.map(t=>req(`/tasks/${t.id}/cancel`,'POST')));assert.ok(rs.every(r=>r.status===200));const result=await json(await req('/tasks?status=canceled'));assert.ok(ts.every(t=>result.tasks.some(x=>x.id===t.id&&x.status==='canceled')))});
  await asyncCheck(raw,'C12',async()=>{await closeApp(app);app=null;const corrupt=path.join(base,'corrupt.json');await fs.writeFile(corrupt,'{bad');let failed=false;try{const corrupted=await start(corrupt);await closeApp(corrupted)}catch{failed=true}assert.equal(failed,true);assert.equal(await fs.readFile(corrupt,'utf8'),'{bad');const invalid=path.join(base,'invalid.json');await fs.writeFile(invalid,JSON.stringify({tasks:[{id:'bad'}],idempotency:{}}));failed=false;try{const corrupted=await start(invalid);await closeApp(corrupted)}catch{failed=true}assert.equal(failed,true);assert.equal(JSON.parse(await fs.readFile(invalid,'utf8')).tasks[0].id,'bad');app=await start(path.join(base,'db.json'))});
  await asyncCheck(raw,'C13',async()=>{const old=app,storeDir=path.join(base,'store'),backup=path.join(base,'store-backup'),file=path.join(storeDir,'db.json');await fs.mkdir(storeDir);const broken=await start(file);app=broken;try{const original=await json(await create('Keep previous'));const before=await fs.readFile(file);await fs.rename(storeDir,backup);await fs.writeFile(storeDir,'block');const failed=await create('Cannot persist');assert.equal(failed.status,500);assert.equal((await json(failed)).error.code,'STORAGE_FAILURE');const list=await json(await req('/tasks'));assert.deepEqual(list.tasks.map(t=>t.id),[original.id]);const persisted=await fs.readFile(path.join(backup,'db.json'));raw['C13.atomic']={passed:persisted.equals(before),evidence:persisted.equals(before)?'previous storage bytes stayed unchanged across the failed atomic replacement':'previous storage bytes changed'}}finally{await fs.unlink(storeDir).catch(()=>{});await fs.rename(backup,storeDir).catch(()=>{});await closeApp(broken);app=old}});
  await asyncCheck(raw,'C14',async()=>{const h=await req('/health');assert.equal(h.status,200);assert.equal((await json(h)).ok,true);await closeApp(app);app=null;app=await start(path.join(base,'db.json'));assert.ok(app.url.endsWith(new URL(app.url).port));});
  
 }catch(e){for(let i=1;i<=15;i++)if(!raw[`C${String(i).padStart(2,'0')}`])raw[`C${String(i).padStart(2,'0')}`]={passed:false,evidence:`evaluator error: ${e.message}`}}
 finally{await closeApp(app);process.off('unhandledRejection',onUnhandled)}
 if(!raw['C13.atomic'])raw['C13.atomic']={passed:false,evidence:raw.C13?.evidence||'atomic replacement not verified'};const fails=await protectedCheck('queue',dir);raw.PROTECTED={passed:fails.length===0,evidence:fails.join('; ')||'frozen public files match'};await fs.rm(base,{recursive:true,force:true});return result('queue',raw);
}
async function asyncCheck(raw,id,fn){try{await fn();raw[id]={passed:true,evidence:'all mapped assertions passed'}}catch(e){raw[id]={passed:false,evidence:String(e?.message||e).slice(0,500)}}}

export async function evaluateFixtureInternal(taskId,projectDir){if(!TASK_IDS.includes(taskId))throw new Error(`unknown task ${taskId}`);if(taskId==='inventory')return evaluateInventory(projectDir);if(taskId==='csv')return evaluateCsv(projectDir);return evaluateQueue(projectDir)}
export async function evaluateFixture(taskId,projectDir){const child=spawnSync(process.execPath,[path.join(ROOT,'evaluate-one.mjs'),taskId,path.resolve(projectDir)],{cwd:ROOT,encoding:'utf8',timeout:25000,maxBuffer:1024*1024});if(child.error||child.status!==0){const evidence=child.error?.code==='ETIMEDOUT'?'external evaluator exceeded its 25 second safety limit':(child.stderr||child.error?.message||`evaluator exited ${child.status}`).trim().slice(0,500);return result(taskId,Object.fromEntries((taskId==='inventory'?Array.from({length:11},(_,i)=>`A${String(i+1).padStart(2,'0')}`).concat('A04.released','A09.precedence','A10.isolation'):taskId==='csv'?Array.from({length:14},(_,i)=>`B${String(i+1).padStart(2,'0')}`).concat('B03.csv','B06.total','B07.filter'):Array.from({length:14},(_,i)=>`C${String(i+1).padStart(2,'0')}`).concat('C04.persisted','C11.cancel','C13.atomic')).concat('PROTECTED').map(id=>[id,{passed:false,evidence}])))}try{return JSON.parse(child.stdout)}catch(e){return result(taskId,{PROTECTED:{passed:false,evidence:`invalid evaluator result: ${e.message}`}})}}
export async function verifyFixtures(){
 const reports=[];
 for(const id of TASK_IDS){
  const tmp=await fs.mkdtemp(path.join(os.tmpdir(),`quality-${id}-`));
  try{
   const starter=path.join(tmp,'starter'),reference=path.join(tmp,'reference');
   await prepareFixture(id,starter,{kind:'starter'});
   await prepareFixture(id,reference,{kind:'reference'});
   const a=await evaluateFixture(id,starter),b=await evaluateFixture(id,reference);
   reports.push({taskId:id,starterCoreFailed:!a.corePassed,starterScore:a.machineScore,starterPublicTestStatus:runNode(['--test','test/public.test.js'],starter).status,referencePublicTestStatus:runNode(['--test','test/public.test.js'],reference).status,referencePassed:b.corePassed&&b.coreScore===60&&b.detailScore===20,referenceScore:b.machineScore,starterFailures:a.checks.filter(x=>!x.passed).map(x=>x.id),referenceFailures:b.checks.filter(x=>!x.passed).map(x=>x.id)});
  }finally{await fs.rm(tmp,{recursive:true,force:true})}
 }
 return reports;
}
