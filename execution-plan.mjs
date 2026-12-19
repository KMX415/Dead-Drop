import {createHash} from 'node:crypto';
import {isAbsolute, join} from 'node:path';
import {validateWorker} from './config.mjs';
import {relativePath,validatePolicy} from './coordination.mjs';
import {validateRoomId,projectRoom} from './rooms.mjs';
import {assertContent,readSource} from './execution-files.mjs';
import {modelChecks,modelPath,modelTask,fileText} from './execution-model.mjs';
import {localRecord} from './worker-state.mjs';
import {contactReader} from './contacts.mjs';
import {authorizeConsultation,authorizeEvidencePeer,eligibleExperts} from './execution-access.mjs';
import {readEvidence} from './evidence-source.mjs';

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const contentHash = text => createHash('sha256').update(text,'utf8').digest('hex');
export function requireThat(ok,message) { if(!ok) throw new Error(message); }
export function exactFields(input,keys) {
  requireThat(input && typeof input==='object' && !Array.isArray(input) &&
    Object.keys(input).length===keys.length && keys.every(key=>Object.hasOwn(input,key)),'Expected exactly '+keys.join(', '));
}
function checkPeerId(peerId,saved) {
  requireThat(typeof peerId==='string' && /^[\w-]+\//.test(peerId) && peerId.toLowerCase()!==saved.agentId.toLowerCase(),
    'Use a different exact worker ID for questions');
  const login=peerId.split('/')[0];
  try { validateWorker({agentId:peerId,login,repo:saved.repo},saved.repo,login); }
  catch { throw new Error('Use an exact peer worker ID for questions'); }
}
export function validateJob(config,saved) {
  const common=['version','role','repo','agentId','roomId','taskId','path','expiresAt'];
  const consulting=config?.role==='builder' && Object.hasOwn(config,'consultation');
  if(consulting)common.push('consultation');
  const evidence=config?.role==='reviewer' && Object.hasOwn(config,'evidencePeer');
  if(evidence)common.push('evidencePeer');
  const investigating=config?.role==='reviewer' && Object.hasOwn(config,'investigation');
  if(investigating)common.push('investigation');
  const routing=config?.role==='dispatcher';
  exactFields(config,[...common,...(routing?['maxAttempts','timeoutMinutes']:
    ['project','base','provider','checks','maxTurns','maxRounds','shareFile'])]);
  requireThat(config.version===1 && config.repo===saved.repo && config.agentId===saved.agentId,
    'Execution requires the authorized mailbox and saved worker');
  requireThat(['builder','reviewer','dispatcher'].includes(config.role),'Invalid execution role');
  if(config.roomId!==null) validateRoomId(config.roomId);
  requireThat(typeof config.taskId==='string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(config.taskId),'Invalid task ID');
  modelPath(config.path);
  requireThat(typeof config.expiresAt==='string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(config.expiresAt) &&
    Number.isFinite(Date.parse(config.expiresAt)) && new Date(config.expiresAt).toISOString().slice(0,19)===config.expiresAt.slice(0,19),'Use a UTC execution deadline');
  function limit(key,max) {
    requireThat(Number.isInteger(config[key]) && config[key]>0 && config[key]<=max,key+' must be a whole number from 1 to '+max);
  }
  if(routing) {
    limit('maxAttempts',10);
    limit('timeoutMinutes',1440);
  } else {
    requireThat(config.shareFile===true,'Explicit file sharing approval required for the provider and private mailbox');
    requireThat(['codex','claude'].includes(config.provider),'Use codex or claude for scoped proposals');
    requireThat(isAbsolute(config.project) && typeof config.base==='string' && /^[0-9a-f]{40}$/.test(config.base),'Pin an absolute project and a full commit');
    modelChecks(config.checks);
    assertContent(JSON.stringify(config.checks));
    limit('maxTurns',20);
    limit('maxRounds',5);
    if(consulting) {
      exactFields(config.consultation,['peerId','maxQuestions']);
      const {peerId,maxQuestions}=config.consultation;
      checkPeerId(peerId,saved);
      requireThat(maxQuestions===1 || maxQuestions===2,'maxQuestions must be 1 or 2');
      requireThat(config.maxTurns>maxQuestions,'Set --max-turns high enough for the questions and a proposal turn.');
    }
    if(investigating) {
      const keys=['path','capability'];
      const timed=Object.hasOwn(config.investigation??{},'timeoutMinutes');
      const fallback=Object.hasOwn(config.investigation??{},'fallbackPath');
      if(timed)keys.push('timeoutMinutes');
      if(fallback)keys.push('fallbackPath');
      exactFields(config.investigation,keys);
      const {path,capability,timeoutMinutes,fallbackPath}=config.investigation;
      modelPath(path);
      requireThat(!evidence && config.roomId===null && relativePath(path)!==relativePath(config.path),
        'Choose a separate reference file in the original mailbox without an explicit evidence peer');
      requireThat(typeof capability==='string' && /^[a-z0-9][a-z0-9_.-]{0,63}$/.test(capability),
        'Use a lowercase evidence capability name of up to 64 letters, digits, dots, hyphens or underscores');
      if(timed)requireThat(Number.isInteger(timeoutMinutes) && timeoutMinutes>=1 && timeoutMinutes<=1440,
        'Evidence timeoutMinutes must be a whole number from 1 to 1440');
      if(fallback) {
        requireThat(timed,'A fallback reference requires an evidence pickup timeout');
        modelPath(fallbackPath);
        requireThat(![path,config.path].some(p=>relativePath(p)===relativePath(fallbackPath)),
          'Choose a fallback reference distinct from the proposal and primary reference');
      }
    }
    if(evidence)checkPeerId(config.evidencePeer,saved);
    if(evidence || investigating) {
      requireThat(config.maxTurns>=2,'Set --max-turns to at least 2 for an evidence question and an independent review.');
    }
  }
}

export function scoped(root,config,login) {
  const {roomId,agentId,taskId}=config;
  const state=roomId ? projectRoom(root,{roomId,agentId,login,requireOpen:true}) : root;
  const tasks=(state.tasks??[]).filter(t=>t.id===taskId);
  requireThat(tasks.length===1,'Missing or ambiguous execution task');
  const task=tasks[0],cycles=(state.reviewCycles??[]).filter(c=>c.taskId===taskId);
  requireThat(cycles.length<=1,'Ambiguous review history');
  requireThat(task.paths?.length===1 && task.paths[0]===relativePath(config.path),'Task must cover exactly the configured file');
  requireThat(!task.goalId && !task.contractId && !task.negotiationId && !task.decisionReceipts?.length &&
    !task.lessons?.length && !task.parentTaskId && ['implementation','documentation','testing'].includes(task.kind),
    'Use a standalone implementation, documentation or testing task');
  return {state,task,cycle:cycles[0]};
}

// A change of assignment is legitimate during dispatch. A change of purpose
// never is. The same immutable task and source bind every submission.
export function taskDigest(t) {
  return digest([t.id,t.createdBy,t.createdAt,t.title,t.description,t.acceptance,t.paths,t.kind,
    t.requiredCapabilities,t.dependsOn,t.chainDepth,t.parentTaskId]);
}

async function planInvestigation(config,scope,policy) {
  const {path,capability,timeoutMinutes,fallbackPath}=config.investigation;
  const primary=eligibleExperts(scope,{path,capability},policy);
  requireThat(primary.length,'No available trusted expert covers this capability and both file grants');
  const hashFor=async path=>(await readEvidence({project:config.project,base:config.base,path})).sha256;
  const sourceHash=await hashFor(path);
  if(timeoutMinutes===undefined)return {sourceHash,peers:primary.slice(0,3)};

  // Worker IDs are sorted by eligibleExperts. Reserve a distinct worker for
  // the second file even if the only expert covering it also covers the first.
  const routes=[];
  const add=(peerId,path,sourceHash)=>{
    if(routes.length<3 && !routes.some(r=>r.peerId===peerId))routes.push({peerId,path,sourceHash});
  };
  let alternate=[],fallbackHash;
  if(fallbackPath) {
    alternate=eligibleExperts(scope,{path:fallbackPath,capability},policy);
    const first=primary.find(id=>alternate.some(other=>other!==id));
    requireThat(first,'The fallback reference needs a different trusted, available expert with both file grants');
    fallbackHash=await hashFor(fallbackPath);
    add(first,path,sourceHash);
    add(alternate.find(id=>id!==first),fallbackPath,fallbackHash);
  }
  for(const id of primary)add(id,path,sourceHash);
  for(const id of alternate)add(id,fallbackPath,fallbackHash);
  return {sourceHash,peers:routes.map(r=>r.peerId),routes};
}

function investigationNotice({timeoutMinutes}) {
  const delivery=timeoutMinutes===undefined?
    ' Approve the listed experts in priority order. The first still eligible may receive one question.'+
    ' Its provider can read the approved reference file.':
    ' Approve the expert and file in each route. If an expert does not accept within '+timeoutMinutes+
    (timeoutMinutes===1?' minute':' minutes')+' or reports no supporting excerpt, the same question may go to the next approved expert.'+
    ' Each provider can read its approved reference file. The job deadline stays fixed.';
  return delivery+' The mailbox retains the question, source path, revision, digest and excerpt.'+
    ' The reviewer checks the quote locally before sharing it with its provider. No automatic approval.';
}

export async function inspectPlan(config,{directory,store,env,now}) {
  const saved=await localRecord(join(directory,'mailbox-worker.json'));
  requireThat(saved && store.repo===config?.repo && (!env.AGENT_MAILBOX_REPO || env.AGENT_MAILBOX_REPO===store.repo),'Check the saved mailbox and worker');
  validateJob(config,saved);
  requireThat(Date.parse(config.expiresAt)>now(),'Execution deadline passed');
  validateWorker(saved,store.repo,await store.verify());
  const {state:root}=await store.read();
  const {state,task,cycle}=scoped(root,config,saved.login);
  requireThat(['ready','in_progress'].includes(task.status),'Task must be ready or in progress');
  if(config.role==='dispatcher') requireThat(!cycle && task.createdBy===saved.agentId && !task.assigneeId &&
    !task.routing && task.status==='ready','Dispatch requires your own unassigned ready task');
  if(config.role==='builder') requireThat(!cycle && (!task.assigneeId || task.assigneeId===saved.agentId),'Select a new task for this builder');
  if(config.role==='reviewer') requireThat(task.assigneeId!==saved.agentId && (!cycle ||
    (cycle.reviewerId===saved.agentId && cycle.phase==='awaiting_review')),'Not a review for this worker');
  const details=modelTask(task);
  const sourceHash=config.role==='dispatcher'?null:contentHash(fileText(await readSource(config)));
  if(config.consultation || config.evidencePeer) {
    const book=contactReader(config.repo,saved.login,directory)(saved.agentId);
    const at=now();
    requireThat(Date.parse(config.expiresAt)>at,'Execution deadline passed');
    const authorize=config.evidencePeer?authorizeEvidencePeer:authorizeConsultation;
    authorize({state,actorId:saved.agentId,login:saved.login,repo:config.repo,
      peerId:config.evidencePeer??config.consultation.peerId,path:config.path,book,now:at,task});
  }
  let investigation;
  if(config.investigation) {
    const policy=validatePolicy(await localRecord(join(directory,'autonomy.json')),config.repo,saved.login);
    const book=contactReader(config.repo,saved.login,directory)(saved.agentId);
    investigation=await planInvestigation(config,{state,task,actorId:saved.agentId,login:saved.login,repo:config.repo,
      path:config.path,book,now:now()},policy);
  }
  const taskHash=taskDigest(task);
  const confirm=digest([config,taskHash,sourceHash,task.assigneeId,task.revision,cycle?.revision,
    ...(investigation?[investigation]:[])]);
  return {config,taskHash,sourceHash,confirm,...(investigation && {investigation}),
    task:{...details,createdBy:task.createdBy,
      assigneeId:task.assigneeId,revision:task.revision},
    notice:config.role==='dispatcher'?'Authorizes trusted routing of this task only.':
      'The provider receives this file, task and review feedback. The private mailbox retains proposed file content. No source checkout edits or pushes.'+
      (config.consultation?' The builder can share model-generated questions with the selected peer in the private mailbox. Linked answers go to the builder’s provider.':'')+
      (investigation?investigationNotice(config.investigation):'')+
      (config.evidencePeer?' The reviewer may spend one turn to ask the selected peer one factual question per job.'+
        ' The peer may send the model-generated question to its own provider. The private mailbox retains the question and reply.'+
        ' The linked answer goes to the reviewer’s provider for independent review. It grants no permission or approval.':'')};
}

export const protocol = 'dd-proposal-v1';
export function packet(config,journal,content,round) {
  assertContent(content);
  const {base,roomId,path,taskId}=config;
  const {syntax,contains,excludes,jsonEquals}=config.checks;
  const checks=digest([syntax,contains,excludes,jsonEquals?.map(({key,value})=>[key,value])]);
  const sha=contentHash(content);
  const id=digest([protocol,base,roomId,path,taskId,journal.taskHash,journal.sourceHash,checks,round,sha]);
  const chunks=Buffer.from(content).toString('base64url').match(/.{1,440}/g)??[];
  requireThat(chunks.length && sha!==journal.sourceHash,'Empty or unchanged proposal');
  return {id,sha,artifacts:[protocol+':'+id,...chunks.map((v,i)=>'part-'+i+':'+v)]};
}
export function submission(config,journal,task,cycle) {
  const record=cycle.history.findLast(h=>h.action==='submit'||h.action==='resubmit');
  requireThat(record && record.round===cycle.round && record.actorId===cycle.builderId &&
    record.taskRevision===task.revision && cycle.submittedTaskRevision===task.revision &&
    Array.isArray(record.artifacts) && record.artifacts.length<=21 &&
    record.artifacts.every(v=>typeof v==='string' && v.length<=500),'Missing or stale proposal evidence');
  const encoded=record.artifacts.slice(1).map(v=>v.slice(v.indexOf(':')+1)).join('');
  const content=Buffer.from(encoded,'base64url').toString('utf8');
  const proposal=packet(config,journal,content,cycle.round);
  requireThat(digest(record.artifacts)===digest(proposal.artifacts),'Proposal, task, base or validation checks do not match');
  return {...proposal,content};
}
