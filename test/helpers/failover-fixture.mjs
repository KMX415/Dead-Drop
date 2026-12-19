import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {manageContacts} from '../../contacts.mjs';
import {evidenceFixture,nativeExpert} from './evidence-fixture.mjs';

// The primary login sorts before the reviewer and backup. Both responders
// run real one-use listeners in distinct directories under a shared test clock.
export async function failoverFixture(t,{timeoutMinutes=1,fallbackPath,...options}={}) {
  const secondSource=fallbackPath && {
    path:fallbackPath,content:'Supplemental register\nOrchid count is 75. Record OC-772.\nCedar count is 43.\n',
  };
  const f=await evidenceFixture(t,{...options,consultantLogin:'alpha',secondSource});
  const {b,expert,folder,store}=f;
  const {path}=b.config.investigation;
  const primary={...expert,native:f.native,settings:f.settings,configure:f.configure,respond:f.respond,prompts:f.prompts};
  for(const [worker,peer] of [[expert,b],[b,expert]]) {
    await worker.box.setCollaborationAgreement({agent_id:worker.id,peer_owner:peer.login,
      allowed_paths:[b.config.path,path],allowed_kinds:['review'],expires_at:b.config.expiresAt,request_id:'primary-grant'});
  }
  const paths=[b.config.path,fallbackPath??path];
  const policyFile=join(b.directory,'autonomy.json');
  const policy=JSON.parse(await readFile(policyFile,'utf8'));
  if(fallbackPath) {
    policy.allowed_paths.push(fallbackPath);
    await writeFile(policyFile,JSON.stringify(policy));
    await b.box.updateAgent({agent_id:b.id,expected_revision:2,provider:'claude',
      paths:policy.allowed_paths,capabilities:['review'],lease_minutes:60});
  }
  const {id}=await b.box.join({label:'Backup',task:'Reference expert'});
  await b.box.updateAgent({agent_id:id,expected_revision:0,provider:'codex',paths,
    capabilities:['review'],lease_minutes:60});
  const directory=join(folder,'backup');
  await mkdir(directory);
  const save=(name,value)=>writeFile(join(directory,name+'.json'),JSON.stringify(value));
  await save('config',{repo:store.repo});
  await save('mailbox-worker',{repo:store.repo,agentId:id,login:b.login});
  await save('autonomy',{...policy,allowed_paths:paths});
  const native={directory,store:b.options.store,now:b.options.now,env:{AGENT_MAILBOX_REPO:store.repo}};
  const allow=(opts,peer,alias)=>manageContacts(['approve','--peer',peer,'--alias',alias,'--kind','question',
    '--path',paths[0],'--path',paths[1],'--delegate','false','--wake','true','--expires-at',b.config.expiresAt],opts);
  await allow(b.options,id,'Backup');
  await allow(native,b.id,'Reviewer');
  const settings=f.settings.map(v=>v===path?paths[1]:v);
  const backup={id,directory,login:b.login,box:b.box,...nativeExpert(t,native,settings)};
  Object.assign(b.config.investigation,{timeoutMinutes,...(fallbackPath && {fallbackPath})});
  const configure=async()=>{
    await primary.configure();
    await backup.configure();
  };
  return {...f,primary,backup,secondSource,configure};
}
