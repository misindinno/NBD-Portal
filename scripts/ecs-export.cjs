// Read-only FSR ECS snapshot. Credentials never leave the source environment.
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const root = process.argv[2], output = process.argv[3];
if (!root || !output) throw new Error('Usage: node ecs-export.cjs source-project output-file');
process.loadEnvFile(path.join(root, '.env'));
if(process.argv[4]){const url=new URL(process.env.DATABASE_URL);url.pathname='/'+process.argv[4];process.env.DATABASE_URL=url.toString();}
const { PrismaClient } = createRequire(path.join(root, 'package.json'))('@prisma/client');
const db = new PrismaClient();
(async () => {
  const queries = await db.clientQuery.findMany({ orderBy: { id: 'asc' } });
  const activities = await db.queryActivity.findMany({ orderBy: { id: 'asc' } });
  const ids = [...new Set(queries.map(q => q.clientId).filter(Boolean))];
  const clients = await db.sourceClient.findMany({ where: { id: { in: ids } }, select: {
    id:true,sourceKey:true,sourceName:true,sourceRecordId:true,sourceClientId:true,name:true,contact:true,phone:true,address:true,city:true,state:true,isActive:true
  } });
  const snapshot = { exportedAt:new Date().toISOString(),queries,activities,clients };
  fs.writeFileSync(output, JSON.stringify(snapshot));
  console.log(JSON.stringify({databaseName:new URL(process.env.DATABASE_URL).pathname,sourceClientCount:await db.sourceClient.count(),queries:queries.length,activities:activities.length,clients:clients.length,
    missingClientLinks:ids.filter(id=>!clients.some(c=>c.id===id)).length,
    orphanActivities:activities.filter(a=>!queries.some(q=>q.id===a.queryId)).length,
    statuses:queries.reduce((a,q)=>(a[q.status]=(a[q.status]||0)+1,a),{}),
    assignedEmails:[...new Set(queries.map(q=>q.assignedTo).filter(Boolean))]
  }));
})().catch(e=>{console.error('ECS export failed:',e.code||e.name);process.exitCode=1;}).finally(()=>db.$disconnect());
