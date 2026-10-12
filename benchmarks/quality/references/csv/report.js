import fs from 'node:fs';
function fail(message, status = 1) { process.stderr.write(`${message}\n`); process.exit(status); }
function csvRecords(input) {
  const rows=[]; let row=[], field='', quoted=false, afterQuote=false, record=1;
  for(let i=0;i<input.length;i++) {
    const c=input[i];
    if(quoted) {
      if(c==='"' && input[i+1]==='"'){field+='"';i++;}
      else if(c==='"'){quoted=false;afterQuote=true;}
      else field+=c;
      continue;
    }
    if(c==='"') { if(field || afterQuote) throw Error(`record ${record}: unexpected quote`); quoted=true; }
    else if(c===','){row.push(field);field='';afterQuote=false;}
    else if(c==='\n' || c==='\r') {
      if(c==='\r' && input[i+1]==='\n')i++;
      row.push(field); field=''; afterQuote=false;
      if(row.some(x=>x!=='')){rows.push({row,record});record++;}
      row=[];
    } else { if(afterQuote) throw Error(`record ${record}: unexpected data after quote`); field+=c; }
  }
  if(quoted) throw Error(`record ${record}: unterminated quoted field`);
  if(field || row.length){row.push(field);if(row.some(x=>x!==''))rows.push({row,record});}
  return rows;
}
function dateValue(s, label) {
 if(!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw Error(`${label} must be YYYY-MM-DD`);
 const d=new Date(`${s}T00:00:00.000Z`);
 if(Number.isNaN(d.valueOf())||d.toISOString().slice(0,10)!==s)throw Error(`${label} is not a real date`);
 return s;
}
function main() {
 const argv=process.argv.slice(2); if(!argv.length)fail('usage: node report.js <file|-> [--from date] [--to date]',2);
 const file=argv.shift(); let from=null,to=null;
 while(argv.length){const flag=argv.shift(),value=argv.shift();if(!value||!['--from','--to'].includes(flag))fail('invalid arguments',2);if(flag==='--from'){if(from)fail('duplicate --from',2);try{from=dateValue(value,'--from')}catch(e){fail(e.message,2)}}else{if(to)fail('duplicate --to',2);try{to=dateValue(value,'--to')}catch(e){fail(e.message,2)}}}
 if(from&&to&&from>to)fail('date range is reversed',2);
 let input;try{input=(file==='-'?fs.readFileSync(0,'utf8'):fs.readFileSync(file,'utf8')).replace(/^\uFEFF/,'')}catch{fail('could not read input',1)}
 let records;try{records=csvRecords(input)}catch(e){fail(e.message,1)}
 if(!records.length)fail('missing header record',1);
 const headers=records.shift().row; const required=['date','customer','amount','status'];
 for(const h of required)if(headers.filter(x=>x===h).length!==1)fail(`header must contain ${h} exactly once`,1);
 const ix=Object.fromEntries(required.map(h=>[h,headers.indexOf(h)])); let grand=0,count=0;const customers=new Map();
 for(const {row,record} of records){
  if(row.length!==headers.length)fail(`record ${record}: wrong number of columns`,1);
  const date=row[ix.date],name=row[ix.customer].trim(),amount=row[ix.amount],status=row[ix.status];
  try{dateValue(date,`record ${record} date`)}catch(e){fail(e.message,1)}
  if(!name)fail(`record ${record}: customer is empty`,1);
  if(!/^\d+\.\d{2}$/.test(amount))fail(`record ${record}: invalid amount`,1);
  const cents=Number(amount.replace('.',''));if(!Number.isSafeInteger(cents))fail(`record ${record}: amount is unsafe`,1);
  if(status!=='paid'&&status!=='void')fail(`record ${record}: invalid status`,1);
  if(status!=='paid'||(from&&date<from)||(to&&date>to))continue;
  grand+=cents;if(!Number.isSafeInteger(grand))fail(`record ${record}: total is unsafe`,1);count++;
  const old=customers.get(name)||{name,totalCents:0,paidCount:0};old.totalCents+=cents;if(!Number.isSafeInteger(old.totalCents))fail(`record ${record}: customer total is unsafe`,1);old.paidCount++;customers.set(name,old);
 }
 const compareCodePoints=(a,b)=>{const x=Array.from(a,c=>c.codePointAt(0)),y=Array.from(b,c=>c.codePointAt(0));for(let i=0;i<Math.min(x.length,y.length);i++)if(x[i]!==y[i])return x[i]-y[i];return x.length-y.length};
 const items=[...customers.values()].sort((a,b)=>b.totalCents-a.totalCents||compareCodePoints(a.name,b.name));
 process.stdout.write(`${JSON.stringify({totalCents:grand,paidCount:count,customers:items})}\n`);
}
main();
