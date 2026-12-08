'use strict';
// Local development preview: real dialog/CSS with sample data, no Google APIs.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = name => fs.readFileSync(path.join(root, 'src', name), 'utf8');
const port = Number(process.env.LEAD_PREVIEW_PORT || 8770);
function shell() {
  const shared = read('LeadFormShared.html').split('function buildLeadFormHTML')[0];
  const followups = read('Followups.html');
  const history = followups.slice(followups.indexOf('function _followupHistoryTable('), followups.indexOf('function _activityLogTable('));
  const utils = read('AppUtils.html');
  const icons = utils.slice(utils.indexOf('function icon('), utils.indexOf('// Page-matched loading skeletons.'));
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>NBD — Lead detail development preview</title>
${read('CSS.html')}<style>body{font-family:Arial,sans-serif;background:#f5f7fa}.preview-toolbar{padding:24px;display:flex;align-items:center;gap:16px;flex-wrap:wrap}.preview-toolbar p{margin:0;color:#64748b}.modal-overlay{padding:20px}.modal{max-height:90vh;overflow:auto}</style></head><body>
<div class="preview-toolbar"><strong>Development preview · Sample data</strong><button class="btn btn-primary" onclick="openPreview()">Open lead detail</button><button class="btn btn-outlined" onclick="openFollowupPreview()">Open follow-up dialog</button><button class="btn btn-outlined" onclick="openFollowupPreview('add')">Add follow-up dialog</button><button class="btn btn-outlined" onclick="openPreview(true)">Preview zero calls</button></div>
<script src="https://unpkg.com/lucide@0.468.0"></script>
<script>
const escapeHtml=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const lead={'Lead ID':'preview-lead','Company Name':'Sample Industries','Contact Person':'Demo Contact','Stage ID':'qualified','Priority':'High','City':'Chandigarh','State':'Chandigarh','Source':'Website'};
let sampleHistory=[];
const App={config:{stages:[{'Stage ID':'qualified','Stage Name':'Qualified',Color:'#16a34a'}],leadFields:[],followupTypes:['Call','WhatsApp'],followupFields:[]},user:{role:'VIEWER'}};
const _fuPageSnapshot={leads:[lead],followups:[{'Follow-up ID':'preview-followup','Lead ID':'preview-lead','Planned Date':'2026-12-03',Discussion:'Discuss product requirements.'}],includeHistory:true,followupHistory:[]};
const AppCache={getRows:()=>[],isLoaded:()=>false},PagePreview={generation:()=>1,get:async()=>null};
const api={getLeadFieldValues:async()=>({lead}),getFollowupHistory:async()=>sampleHistory,getLeadActivityLogs:async()=>[]};
const hasModule=name=>name==='Followups',_configOptionsMap=()=>({}),_buildFollowupContext=()=>({stageMap:{qualified:App.config.stages[0]},userMap:{demo:'Demo User'}});
const safeColor=value=>value,leadPriorityLabel=value=>value,buildLeadCustomFieldSummary=()=>'',_isNBDPortal=()=>true,_isArchivedLeadForUI=()=>false,_nbdEscalateBtn=()=>'';
const initLeadCustomFields=()=>{},_initStateCityDropdowns=()=>{};
${icons}
const buildLeadFormHTML=()=>'<p style="padding:20px;color:#64748b">Editing is unavailable in this sample preview.</p>';
const formatDate=value=>escapeHtml(value||''),formatDateTime=formatDate,_followupTimeValue=value=>Date.parse(value)||0,_callRemarkHtml=row=>escapeHtml(row.Remark||'');
const _activityLogTable=()=>'<p style="padding:20px;color:#64748b">No sample activity logs.</p>';
function showModal(html){const overlay=document.createElement('div');overlay.className='modal-overlay';overlay.innerHTML='<div class="modal">'+html+'</div>';document.body.append(overlay);renderIcons(overlay);overlay.addEventListener('submit',event=>event.preventDefault());return overlay;}
function _mountFsrVisitHistory(overlay){overlay.querySelector('[data-fsr-history-panel]').textContent='No sample FSR visits.';}
function _mountCallsView(host){host.textContent='This preview uses sample follow-up history.';}
${history}
</script>${shared}</script>${read('LeadDetail.html')}${read('FollowupForms.html')}${read('FollowupVisitRemark.html')}
<script>
const localDateInputValue=()=> '2026-12-03',_getFollowupDialogSnapshot=async()=>_fuPageSnapshot,_getFollowupFormData=async()=>_fuPageSnapshot;
const _decorateFollowup=row=>row,_fuIsFinalStage=()=>false,_fuPlannedDate=row=>row['Planned Date'],remarkHtml=escapeHtml;
const el=id=>document.getElementById(id),_fuLeadLabel=row=>row['Company Name'],_initCfMultiselects=()=>{};
const AuthToken={get:()=> 'preview'},toast=message=>window.alert(String(message));
const _makeValidator=()=>({addField(){return this;},onSuccess(){return this;}});
api._authedRead=async()=>({types:['Office','Factory'],today:'2026-12-03'});
async function openFollowupPreview(kind='done'){
  document.querySelectorAll('.modal-overlay').forEach(node=>node.remove());
  if(kind==='add'){App.user.role='ADMIN';try{await openFollowupForm(lead['Lead ID'],lead['Company Name']);}finally{App.user.role='VIEWER';}}
  else await openMarkFollowupDoneForm('preview-followup');
}
function openPreview(empty=false){
  document.querySelectorAll('.modal-overlay').forEach(node=>node.remove());
  sampleHistory=empty?[]:['Call Connected','Not Picked','Call Connected','Not Picked','Call Connected','WhatsApp Chat'].map((mode,i)=>({'History ID':'sample-'+i,'Lead ID':lead['Lead ID'],'Contact Mode':mode,'Created At':'2026-12-02 '+String(10+i).padStart(2,'0')+':00:00','Done Date':'2026-12-02','Done By':'demo','Stage ID':'qualified',Remark:mode==='Not Picked'?'No answer; follow up later.':mode==='WhatsApp Chat'?'Shared product information.':'Discussed requirements.'}));
  _fuPageSnapshot.followupHistory=sampleHistory;
  return openLeadDetail(lead['Lead ID']);
}
openPreview().catch(error=>{document.body.append(document.createTextNode(error.stack));});
</script></body></html>`;
}
http.createServer((req,res)=>{
  if(req.method!=='GET'||req.url!=='/'){res.writeHead(404);return res.end('Not found');}
  res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});
  res.end(shell());
}).listen(port,'127.0.0.1',()=>console.log('Lead detail development preview: http://127.0.0.1:'+port));
