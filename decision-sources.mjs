import {createHash} from 'node:crypto';
import {lstat,realpath} from 'node:fs/promises';
import {basename,isAbsolute,join,parse,resolve,sep} from 'node:path';
import {validateRepo,validateWorker} from './config.mjs';
import {writeJSON} from './listener-state.mjs';
import {localRecord,withWorkerLock} from './worker-state.mjs';

const file='decision-sources.json';
const maxLinks=32;
const windows=process.platform==='win32';
const pathKey=path=>windows?path.toLowerCase():path;
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const homeHint='Use a configured local Dead Drop checkout with the matching saved worker.';
const linkHint='Check the local Dead Drop checkout, its saved mailbox and its worker identity.';
const registryHint='Check runtime/decision-sources.json in the original checkout with its original worker.';

export class DecisionSourceError extends Error {}
function check(ok,message) {
  if(!ok)throw new DecisionSourceError(message);
}
function unrestricted(env) {
  check(env && typeof env==='object' && env.DEAD_DROP_TOOLS===undefined &&
    (!windows || !Object.keys(env).some(key=>key.toUpperCase()==='DEAD_DROP_TOOLS')),
    'Decision sources are unavailable in restricted tool sessions.');
}
function alias(name) {
  check(typeof name==='string' && /^[a-z0-9][a-z0-9_-]{0,31}$/i.test(name) && name.toLowerCase()!=='here',
    'Choose a label other than here. Start with a letter or number and use up to 32 letters, numbers, underscores or hyphens.');
  return name.toLowerCase();
}

// Refuse ambiguous roots before resolve or any filesystem operation. Only the
// operator's add command accepts relative paths. The registry keeps absolute paths.
function localPath(path,relative=false) {
  check(typeof path==='string' && path.trim() && path.isWellFormed() && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(path) &&
    !/^[\\/]{2}|^\\|^[a-z]:(?![\\/])/i.test(path) && (relative||isAbsolute(path)),linkHint);
  if(windows) {
    check(!path.startsWith('/') && !path.replace(/^[a-z]:/i,'').split(/[\\/]/).some(part=>
      /[<>:"|?*]/.test(part) || /^(?:con(?:in\$|out\$)?|prn|aux|nul|clock\$|(?:com|lpt)[0-9¹²³])(?:\.|$)/i.test(part) ||
      (part!=='.' && part!=='..' && /[. ]$/.test(part))),linkHint);
  }
  const absolute=resolve(path);
  check(!windows || /^[a-z]:\\/i.test(absolute),linkHint);
  return absolute;
}

async function localDirectory(path) {
  const absolute=localPath(path);
  // Check each component before traversing it. A realpath check alone would
  // follow a junction, including one that redirects to a network share.
  let current=parse(absolute).root;
  for(const part of absolute.slice(current.length).split(sep)) {
    current=join(current,part);
    check((await lstat(current)).isDirectory(),linkHint);
  }
  const canonical=await realpath(absolute);
  check(pathKey(canonical)===pathKey(absolute),linkHint);
  return canonical;
}

async function identify(name,directory,env) {
  try {
    directory=await localDirectory(directory);
    const config=await localRecord(join(directory,'config.json'));
    const worker=await localRecord(join(directory,'mailbox-worker.json'));
    const repo=(name==='here' && env.AGENT_MAILBOX_REPO)||config?.repo;
    validateRepo(repo);
    validateWorker(worker,repo,worker?.login);
    check(!config||config.repo===repo,linkHint);
    return {name,directory,binding:digest(['dd-source-v1',repo,worker.login,worker.agentId])};
  } catch {throw new DecisionSourceError(name==='here'?homeHint:linkHint);}
}

export async function verifySource(source,env=process.env) {
  unrestricted(env);
  const {name,directory,binding}=source??{};
  check(name==='here'||name===alias(name),linkHint);
  const saved=await identify(name,directory,env);
  check(saved.binding===binding && saved.directory===directory,name==='here'?homeHint:linkHint);
  // Linked workers must always read their own setup, even when the hub
  // receives an explicit mailbox through its shell.
  return {directory,env:name==='here' && env.AGENT_MAILBOX_REPO?{AGENT_MAILBOX_REPO:env.AGENT_MAILBOX_REPO}:{}};
}

const owner=home=>digest(['dd-source-owner-v1',pathKey(home.directory),home.binding]);
function unique(sources,source) {
  check(!sources.some(s=>s.name===source.name),'This label is already registered.');
  check(!sources.some(s=>pathKey(s.directory)===pathKey(source.directory)),'This checkout is already registered.');
  check(!sources.some(s=>s.binding===source.binding),'This worker is already registered.');
}

async function readSources(home) {
  // Never traverse links during registry reads. A missing worker can still
  // be unlinked and must not prevent inspection of other workers.
  const sources=[home];
  try {
    const saved=await localRecord(join(home.directory,file));
    if(!saved)return sources;
    check(Object.keys(saved).length===3 && saved.version===1 && saved.owner===owner(home) &&
      Array.isArray(saved.links) && saved.links.length<=maxLinks,registryHint);
    for(const source of saved.links) {
      const {name,directory,binding}=source;
      check(Object.keys(source).length===3 && name===alias(name) && directory===localPath(directory) &&
        pathKey(basename(directory))==='runtime' && typeof binding==='string' && /^[a-f0-9]{64}$/.test(binding),registryHint);
      unique(sources,source);
      sources.push(source);
    }
    return sources;
  } catch {throw new DecisionSourceError(registryHint);}
}

export async function decisionSources({directory,env=process.env}) {
  unrestricted(env);
  return readSources(await identify('here',directory,env));
}

async function edit(name,{directory,env=process.env},change) {
  unrestricted(env);
  name=alias(name);
  const home=await identify('here',directory,env);
  try {
    return await withWorkerLock(home.directory,async()=>{
      const sources=await readSources(home);
      await change(sources,name);
      await verifySource(home,env);
      await writeJSON(join(home.directory,file),{version:1,owner:owner(home),links:sources.slice(1)});
      return name;
    });
  } catch(error) {
    if(error instanceof DecisionSourceError)throw error;
    throw new DecisionSourceError('Could not update decision sources. Check local file permissions and the worker setup lock.');
  }
}

export async function addSource(name,checkout,options) {
  return edit(name,options,async(sources,label)=>{
    check(sources.length<=maxLinks,'Remove a linked checkout before adding another. Up to 32 links are supported.');
    const source=await identify(label,join(localPath(checkout,true),'runtime'),{});
    unique(sources,source);
    sources.push(source);
  });
}

export async function removeSource(name,options) {
  return edit(name,options,(sources,label)=>{
    const index=sources.findIndex(s=>s.name===label);
    check(index>0,'No registered checkout has this label.');
    sources.splice(index,1);
  });
}
