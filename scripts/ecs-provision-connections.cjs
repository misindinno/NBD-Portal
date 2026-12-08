// Provision the existing FSR integration connections without writing/logging secrets.
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { createDecipheriv, createHmac } = require('node:crypto');
const root = process.argv[2];
if (!root) throw Error('Usage: node ecs-provision-connections.cjs source-project');
process.loadEnvFile(path.join(root, '.env'));
const database = new URL(process.env.DATABASE_URL);
database.pathname = '/prod';
process.env.DATABASE_URL = database.toString();
const { PrismaClient } = createRequire(path.join(root, 'package.json'))('@prisma/client');
const db = new PrismaClient();
let step='read source connections';
(async () => {
  const portals = JSON.parse(fs.readFileSync(path.join(root, 'src/features/queries/lead-portals.json'), 'utf8'));
  const sources = await db.portalSource.findMany({where:{enabled:true},select:{key:true,signingSecretCiphertext:true}});
  const connections = {};
  for (const portal of portals) {
    step='decrypt connection for '+portal.key;
    const source = sources.find(s=>s.key===portal.key);
    if (!source?.signingSecretCiphertext) continue;
    const [version,iv,tag,value] = source.signingSecretCiphertext.split('.');
    if (version !== 'v1') throw Error('Unsupported source encryption version');
    const decrypt = createDecipheriv('aes-256-gcm',Buffer.from(process.env.WEBHOOK_SECRET_ENCRYPTION_KEY,'base64'),Buffer.from(iv,'base64url'));
    decrypt.setAuthTag(Buffer.from(tag,'base64url'));
    connections[portal.key] = Buffer.concat([decrypt.update(Buffer.from(value,'base64url')),decrypt.final()]).toString('utf8');
  }
  const portal=portals.find(p=>p.key==='lq-portal'),timestamp=Math.floor(Date.now()/1000);
  step='provision LQ';
  const payload=JSON.stringify({action:'configureEcsConnections',portalKey:portal.key,connections});
  const signature=createHmac('sha256',connections[portal.key]).update(`ecs-query.v1.${timestamp}.${payload}`).digest('hex');
  let response=await fetch(portal.url+'?webhook=ecs-query&format=json',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({timestamp,payload,signature}),redirect:'manual'});
  if([302,303].includes(response.status)){
    const url=response.headers.get('location');
    if(!url?.startsWith('https://script.googleusercontent.com/'))throw Error('Invalid destination redirect');
    response=await fetch(url,{redirect:'error'});
  }
  const result=await response.json();
  console.log(JSON.stringify({status:response.status,success:result.success,code:typeof result.code==='string'?result.code.replace(/[^A-Z_]/g,'').slice(0,60):null}));
  if(!response.ok||!result.success)throw Error('Provisioning rejected: '+String(result.code||response.status));
  if(JSON.stringify([...result.data.configured].sort())!==JSON.stringify(Object.keys(connections).sort()))throw Error('Incomplete configuration');
  console.log(JSON.stringify({configured:result.data.configured}));
})().catch(e=>{console.error('ECS provisioning failed at '+step+':',e.code||e.name);process.exitCode=1;}).finally(()=>db.$disconnect());
