import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const errorCodes = { INVALID_INPUT:'INVALID_INPUT', IDEMPOTENCY_CONFLICT:'IDEMPOTENCY_CONFLICT', TASK_NOT_FOUND:'TASK_NOT_FOUND', BODY_TOO_LARGE:'BODY_TOO_LARGE', UNSUPPORTED_MEDIA_TYPE:'UNSUPPORTED_MEDIA_TYPE', STORAGE_FAILURE:'STORAGE_FAILURE', NOT_FOUND:'NOT_FOUND', METHOD_NOT_ALLOWED:'METHOD_NOT_ALLOWED' };
const response = (res,status,body,headers={}) => { res.writeHead(status,{'content-type':'application/json; charset=utf-8',...headers}); res.end(JSON.stringify(body)); };
const error = (res,status,code,message,headers={}) => response(res,status,{error:{code,message}},headers);

export async function createTaskServer({ storagePath=process.env.TASK_QUEUE_FILE||'tasks.json', port=0, host='127.0.0.1' }={}) {
 let state={tasks:[],idempotency:{}};
 try {
  state=JSON.parse(await fs.readFile(storagePath,'utf8'));
  if(!state||!Array.isArray(state.tasks)||!state.idempotency||typeof state.idempotency!=='object'||Array.isArray(state.idempotency)||state.tasks.some(t=>!t||typeof t.id!=='string'||typeof t.title!=='string'||!['queued','canceled'].includes(t.status)||typeof t.createdAt!=='string'||Number.isNaN(Date.parse(t.createdAt)))||Object.values(state.idempotency).some(v=>!v||typeof v.title!=='string'||typeof v.taskId!=='string'||!state.tasks.some(t=>t.id===v.taskId))) throw new Error('corrupt task queue storage');
 } catch(e) { if(e.code!=='ENOENT') throw e; }
 let mutation=Promise.resolve();
 async function persist(next) {
  const temp=`${storagePath}.${process.pid}.${randomUUID()}.tmp`;
  try { await fs.mkdir(path.dirname(path.resolve(storagePath)),{recursive:true}); await fs.writeFile(temp,JSON.stringify(next)); await fs.rename(temp,storagePath); state=next; }
  catch(e) { try{await fs.unlink(temp)}catch{}; throw e; }
 }
 const server=http.createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost'), route=url.pathname;
  if(route==='/health'&&req.method==='GET') return response(res,200,{ok:true});
  if(route==='/tasks'&&req.method==='GET') {
   const values=url.searchParams.getAll('status');if(values.length>1)return error(res,400,errorCodes.INVALID_INPUT,'status may appear only once');
   const status=values[0];if(values.length===1&&status!== 'queued'&&status!=='canceled')return error(res,400,errorCodes.INVALID_INPUT,'status must be queued or canceled');
   const tasks=state.tasks.filter(t=>!status||t.status===status).slice().sort((a,b)=>a.createdAt.localeCompare(b.createdAt)||a.id.localeCompare(b.id));
   return response(res,200,{tasks});
  }
  if(route==='/tasks'&&req.method==='POST') {
   if(!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']||''))return error(res,415,errorCodes.UNSUPPORTED_MEDIA_TYPE,'application/json required');
   const chunks=[];let size=0,tooLarge=false;
   for await(const chunk of req){size+=chunk.length;if(size>16384)tooLarge=true;else if(!tooLarge)chunks.push(chunk)}
   if(tooLarge)return error(res,413,errorCodes.BODY_TOO_LARGE,'body exceeds 16 KiB')
   let body;try{body=JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{return error(res,400,errorCodes.INVALID_INPUT,'malformed JSON')}
   const title=typeof body?.title==='string'?body.title.trim():'';const length=[...title].length;
   if(length<1||length>120)return error(res,400,errorCodes.INVALID_INPUT,'title must contain 1 to 120 characters');
   const key=req.headers['idempotency-key'];if(key!==undefined&&(!key||key.length>100||!Array.from(key).every(ch=>ch.charCodeAt(0)<=127)))return error(res,400,errorCodes.INVALID_INPUT,'invalid idempotency key');
   let result;
   mutation=mutation.then(async()=>{
    if(key!==undefined&&Object.hasOwn(state.idempotency,key)){
     const entry=state.idempotency[key];if(entry.title!==title){result={status:409,body:{error:{code:errorCodes.IDEMPOTENCY_CONFLICT,message:'idempotency key already used'}}};return}
     result={status:200,body:state.tasks.find(t=>t.id===entry.taskId)};return;
    }
    const task={id:randomUUID(),title,status:'queued',createdAt:new Date().toISOString()};const mappings={...state.idempotency};if(key!==undefined)Object.defineProperty(mappings,key,{value:{title,taskId:task.id},enumerable:true,writable:true,configurable:true});const next={tasks:[...state.tasks,task],idempotency:mappings};
    try{await persist(next);result={status:201,body:task,headers:{Location:`/tasks/${task.id}`}}}catch{result={status:500,body:{error:{code:errorCodes.STORAGE_FAILURE,message:'could not persist task'}}}}
   });await mutation;return response(res,result.status,result.body,result.headers);
  }
  try{decodeURIComponent(route)}catch{return error(res,400,errorCodes.INVALID_INPUT,'malformed path encoding')}
  const cancelMatch=route.match(/^\/tasks\/([^/]*)\/cancel$/);
  if(cancelMatch&&req.method==='POST') {
   let id;try{id=decodeURIComponent(cancelMatch[1])}catch{return error(res,400,errorCodes.INVALID_INPUT,'malformed path encoding')}
   let result;
   mutation=mutation.then(async()=>{
    const task=state.tasks.find(t=>t.id===id);if(!task){result={status:404,body:{error:{code:errorCodes.TASK_NOT_FOUND,message:'task not found'}}};return}
    if(task.status==='canceled'){result={status:200,body:task};return}
    const changed={...task,status:'canceled'},next={...state,tasks:state.tasks.map(t=>t.id===id?changed:t)};
    try{await persist(next);result={status:200,body:changed}}catch{result={status:500,body:{error:{code:errorCodes.STORAGE_FAILURE,message:'could not persist task'}}}}
   });await mutation;return response(res,result.status,result.body);
  }
  if(route==='/tasks'||route==='/tasks/'||cancelMatch||route.startsWith('/tasks/'))return error(res,405,errorCodes.METHOD_NOT_ALLOWED,'method not allowed',{Allow:route==='/tasks'||route==='/tasks/'?'GET, POST':'POST'});
  return error(res,404,errorCodes.NOT_FOUND,'route not found');
 });
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,host,resolve)});
 const address=server.address();return {server,url:`http://${host}:${address.port}`,close:()=>new Promise((resolve,reject)=>server.close(e=>e?reject(e):resolve()))};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){let app;createTaskServer().then(instance=>{app=instance;console.log(app.url);const stop=()=>app?.close().then(()=>process.exit(0));process.once('SIGINT',stop);process.once('SIGTERM',stop)}).catch(e=>{console.error(e.message);process.exitCode=1})}
