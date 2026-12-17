import { spawn } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, dirname, resolve } from 'node:path';

const maximum=6000;
export function safePath(value) {
  if(typeof value!=='string'||value.length>300||!value||value.startsWith('/')||/[\\:\x00-\x20\x7f]/.test(value)||value.split('/').some(p=>!p||p==='.'||p==='..'||p.endsWith('.')||p.startsWith('-')))throw new Error('Invalid exact repository-relative path');
  if(value.split('/').some(p=>/^\.|^(?:runtime|node_modules|credentials?|secrets?|tokens?|keys?|id_rsa|id_ed25519)(?:[._-]|$)|\.(?:pem|key|p12|pfx|keystore)$/i.test(p)))throw new Error('Sensitive or unsupported path');
  return value;
}
export function assertContent(content) {
  if(typeof content!=='string'||Buffer.byteLength(content,'utf8')>maximum||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(content)||Buffer.from(content,'utf8').toString('utf8')!==content)throw new Error('Content must be safe UTF-8 text of at most 6000 bytes');
  if(/-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{16,}|AKIA[A-Z0-9]{16})\b|\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|token|credentials?|authorization)\s*[=:]\s*["']?[^\s"',;}]{6,}|https?:\/\/[^\s/]+:[^\s/]+@/i.test(content))throw new Error('Sensitive data is not permitted');
  return content;
}
export function assertChecks(checks) {
  if(!checks||typeof checks!=='object'||Array.isArray(checks)||!['contains,excludes,syntax','contains,excludes,jsonEquals,syntax'].includes(Object.keys(checks).sort().join(','))||!['javascript','json','text'].includes(checks.syntax))throw new Error('Invalid deterministic checks');
  for(const key of ['contains','excludes'])if(!Array.isArray(checks[key])||checks[key].length>20||checks[key].some(s=>typeof s!=='string'||!s.trim()||Buffer.byteLength(s)>500))throw new Error('Invalid '+key+' assertions');
  if(checks.syntax==='text'&&!checks.contains.length&&!checks.excludes.length)throw new Error('Text requires at least one assertion');
  if(Object.hasOwn(checks,'jsonEquals')) {
    if(checks.syntax!=='json'||!Array.isArray(checks.jsonEquals)||checks.jsonEquals.length>20)throw new Error('Invalid jsonEquals assertions');
    for(const entry of checks.jsonEquals) {
      if(!entry||typeof entry!=='object'||Array.isArray(entry)||Object.keys(entry).sort().join(',')!=='key,value'||typeof entry.key!=='string'||!entry.key.length||Buffer.byteLength(entry.key)>500||!(entry.value===null||typeof entry.value==='boolean'||typeof entry.value==='number'&&Number.isFinite(entry.value)||typeof entry.value==='string'&&Buffer.byteLength(entry.value)<=500))throw new Error('Invalid jsonEquals scalar assertion');
    }
  }
}
function environment() {
  const allowed=new Set(['PATH','PATHEXT','SYSTEMROOT','WINDIR','TEMP','TMP']);
  return {...Object.fromEntries(Object.entries(process.env).filter(([k])=>allowed.has(k.toUpperCase()))),GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null',GIT_TERMINAL_PROMPT:'0',GIT_NO_REPLACE_OBJECTS:'1',GIT_NO_LAZY_FETCH:'1',GIT_OPTIONAL_LOCKS:'0',LC_ALL:'C'};
}
function command(executable,args,cwd,input='',limit=1024*1024) {
  return new Promise((resolveResult,reject)=>{
    const child=spawn(executable,args,{cwd,env:environment(),shell:false,windowsHide:true,stdio:['pipe','pipe','pipe']});
    let chunks=[],size=0,failed=false;
    const timer=setTimeout(()=>{failed=true;child.kill();},10000);
    child.on('error',()=>{clearTimeout(timer);reject(new Error('Local validation command unavailable'));});
    child.stdout.on('data',chunk=>{size+=chunk.length;if(size>limit){failed=true;child.kill();}else chunks.push(chunk);});
    child.stderr.on('data',()=>{});
    child.stdin.on('error',()=>{});child.stdin.end(input);
    child.on('close',code=>{clearTimeout(timer);if(failed)reject(new Error('Local validation exceeded limits'));else resolveResult({ok:code===0,bytes:Buffer.concat(chunks)});});
  });
}
async function projectReader(project) {
  if(typeof project!=='string'||!isAbsolute(project)||resolve(project)!==project)throw new Error('Require a canonical absolute project path');
  for(let current=project;;current=dirname(current)){if((await lstat(current)).isSymbolicLink())throw new Error('Linked project paths are unsupported');if(dirname(current)===current)break;}
  if(await realpath(project)!==project||!(await lstat(project)).isDirectory())throw new Error('Project must be a canonical directory');
  const git=async args=>{
    const result=await command('git',['--no-optional-locks','-c',`safe.directory=${project}`,'-c','core.fsmonitor=false','-c','core.hooksPath=/dev/null',...args],project);
    if(!result.ok)throw new Error('Cannot inspect pinned Git source');return result.bytes;
  };
  if((await git(['rev-parse','--show-toplevel'])).toString().trim().replaceAll('\\','/')!==project.replaceAll('\\','/'))throw new Error('Project must be repository root');
  return git;
}

// Only the CLI resolves the fixed HEAD shorthand. Saved plans always pin a commit.
export async function resolveHead(project) {
  const git=await projectReader(project);
  const sha=(await git(['rev-parse','--verify','HEAD^{commit}'])).toString().trim();
  if(!/^[a-f0-9]{40}$/.test(sha))throw new Error('Cannot pin the current commit');
  return sha;
}

export async function readSource({project,base,path}) {
  safePath(path);
  if(typeof base!=='string'||!/^[a-f0-9]{40}$/.test(base))throw new Error('Require a full lowercase commit SHA');
  const git=await projectReader(project);
  if((await git(['cat-file','-t',base])).toString().trim()!=='commit')throw new Error('Base must identify a commit');
  const entries=(await git(['ls-tree','-rz','--full-tree',base])).toString('utf8').split('\0').filter(Boolean);
  let blob;
  for(const entry of entries){const tab=entry.indexOf('\t'),[mode,type,sha]=entry.slice(0,tab).split(' ');if(mode==='120000'||mode==='160000')throw new Error('Symlinks and submodules are unsupported');if(entry.slice(tab+1)===path){if(!['100644','100755'].includes(mode)||type!=='blob')throw new Error('Source must be a regular file');blob=sha;}}
  if(!blob)throw new Error('Exact source file is missing');
  const size=Number((await git(['cat-file','-s',blob])).toString().trim());if(!Number.isSafeInteger(size)||size>maximum)throw new Error('Source exceeds 6000 bytes');
  const bytes=await git(['cat-file','blob',blob]);
  let content;try{content=new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{throw new Error('Source is not UTF-8');}
  return assertContent(content);
}
export async function validateCandidate({path,checks},content) {
  safePath(path);assertChecks(checks);assertContent(content);
  const failures=[];
  if(checks.syntax==='json'){
    try {
      const parsed=JSON.parse(content);
      for(const {key,value} of checks.jsonEquals??[])if(parsed===null||typeof parsed!=='object'||Array.isArray(parsed)||!Object.hasOwn(parsed,key)||parsed[key]!==value)failures.push('JSON top-level value does not match');
    }catch{failures.push('Invalid JSON syntax');}
  }
  if(checks.syntax==='javascript'){
    const result=await command(process.execPath,['--check','--input-type=module'],undefined,content,6000);
    if(!result.ok)failures.push('Invalid JavaScript module syntax');
  }
  for(const item of checks.contains)if(!content.includes(item))failures.push('Missing required text');
  for(const item of checks.excludes)if(content.includes(item))failures.push('Contains excluded text');
  return {passed:failures.length===0,failures};
}
