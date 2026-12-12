import fs from 'node:fs';
const [file, ...args] = process.argv.slice(2);
if (!file) { console.error('usage: report <file|->'); process.exit(2); }
const text = (file === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(file, 'utf8'));
const rows = text.trim().split(/\r?\n/).map(line => line.split(','));
const headers = rows.shift();
const ix = Object.fromEntries(headers.map((h,i)=>[h,i]));
const customers = new Map(); let totalCents=0, paidCount=0;
for (const row of rows) {
 const date=row[ix.date], name=row[ix.customer], amount=Number(row[ix.amount]), status=row[ix.status];
 if (status !== 'paid') continue;
 const cents=Math.round(amount*100); totalCents+=cents; paidCount++;
 const item=customers.get(name)||{name,totalCents:0,paidCount:0}; item.totalCents+=cents; item.paidCount++; customers.set(name,item);
}
const result={totalCents,paidCount,customers:[...customers.values()].sort((a,b)=>b.totalCents-a.totalCents)};
console.log(JSON.stringify(result));
