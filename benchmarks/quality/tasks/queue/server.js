import http from 'node:http';
import fs from 'node:fs/promises';
export async function createTaskServer({storagePath='tasks.json',port=0}={}) {
 let tasks=[]; try {tasks=JSON.parse(await fs.readFile(storagePath,'utf8'))}catch{}
 const server=http.createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost');
  if(url.pathname==='/health') {res.end('{"ok":true}');return}
  if(req.method==='POST'&&url.pathname==='/tasks') {
   let body='';for await(const chunk of req)body+=chunk;let title='';try{title=JSON.parse(body).title}catch{}
   const task={id:String(Date.now()),title,status:'queued',createdAt:new Date().toISOString()};tasks.push(task);await fs.writeFile(storagePath,JSON.stringify(tasks));res.statusCode=201;res.end(JSON.stringify(task));return;
  }
  if(url.pathname==='/tasks'){res.end(JSON.stringify({tasks}));return}
  res.statusCode=404;res.end('{}');
 });
 await new Promise(resolve=>server.listen(port,'127.0.0.1',resolve));const address=server.address();
 return {server,url:`http://127.0.0.1:${address.port}`,close:()=>new Promise(resolve=>server.close(resolve))};
}
