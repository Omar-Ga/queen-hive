import { verifyFixtures } from './fixture.js';
const reports=await verifyFixtures();
process.stdout.write(`${JSON.stringify(reports,null,2)}\n`);
if(reports.some(r=>!r.starterCoreFailed||!r.referencePassed||r.referencePublicTestStatus!==0))process.exitCode=1;
