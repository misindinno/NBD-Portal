const path=require('node:path'),{createRequire}=require('node:module');
const root=process.argv[2];process.loadEnvFile(path.join(root,'.env'));
const {PrismaClient}=createRequire(path.join(root,'package.json'))('@prisma/client');
const url=new URL(process.env.DATABASE_URL);url.pathname='/admin';
const db=new PrismaClient({datasources:{db:{url:url.toString()}}});
db.$runCommandRaw({listDatabases:1,nameOnly:true,authorizedDatabases:true}).then(r=>console.log(JSON.stringify({databaseNames:(r.databases||[]).map(d=>d.name)}))).catch(e=>{console.error(e.code||e.name);process.exitCode=1;}).finally(()=>db.$disconnect());
