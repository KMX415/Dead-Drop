import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { GitHubStore, run } from './github.mjs';
import { worker, workerPath } from './cli.mjs';
import { configuredRepo, configPath } from './config.mjs';
import { register, serverName } from './register.mjs';
import { normalizeAllowedTools } from './tool-access.mjs';

export function parseSetupArgs(argv) {
  let allowedTools=null;
  let repo, initialize=false, mcp=true, codex=true, claude=false, cursor=false, hermes=false;
  for(let i=0;i<argv.length;i++) {
    const arg=argv[i];
    if(arg==='--repo' && argv[i+1]) repo=argv[++i];
    else if(arg==='--tools' && argv[i+1]) { if(allowedTools!==null)throw new Error('Duplicate --tools');allowedTools=normalizeAllowedTools(argv[++i]); }
    else if(arg==='--initialize') initialize=true;
    else if(arg==='--no-mcp') mcp=false;
    else if(arg==='--claude') claude=true;
    else if(arg==='--hermes') hermes=true;
    else if(arg==='--cursor') cursor=true;
    else if(arg==='--no-codex') codex=false;
    else throw new Error('Usage: node setup.mjs [--repo OWNER/REPO] [--initialize] [--no-mcp] [--claude] [--cursor] [--hermes] [--no-codex]');
  }
  if(allowedTools && (!mcp || !hermes || codex || claude || cursor))throw new Error('--tools requires --hermes --no-codex without other clients');
  const clients=mcp?[codex&&'codex',claude&&'claude',cursor&&'cursor',hermes&&'hermes'].filter(Boolean):[];
  return {repo,initialize,allowedTools,clients};
}

export function setupNextSteps(clients) {
  const steps=clients.length ? [
    'Local setup saved. Verify the connection.',
    '1. Restart the selected client’s MCP connection, then run npm run smoke.',
    '2. Follow your client guide in docs/DEV-COORDINATION.md (Codex), docs/CLAUDE-CODE.md, docs/CURSOR.md, or docs/HERMES.md.',
    '3. Verify an addressed exchange with your peer, then configure authorized wake-ups on each host.',
  ] : [
    'CLI setup saved. This run skipped MCP client registration.',
    '1. Run npm run smoke to check the local MCP transport and read team status without writing to the mailbox.',
    '2. To invite a peer, follow docs/CONNECTIONS.md. Keep the original invitation locator.',
    '3. After acceptance, both workers can run node connect.mjs --invite LOCATOR. Get approval before sending a test.',
  ];
  return [...steps,'Setup does not enable scheduled wakes. The optional viewer is not required for collaboration.'].join('\n');
}

if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const {repo=configuredRepo(),initialize,allowedTools,clients}=parseSetupArgs(process.argv.slice(2));
  const store=new GitHubStore(repo), login=await store.verify();
  try {
    const saved=JSON.parse(await readFile(workerPath,'utf8'));
    if(saved.repo!==repo || saved.login!==login) throw new Error('This checkout belongs to another mailbox/account. Use a separate clone.');
  } catch(error) { if(error.code!=='ENOENT') throw error; }
  if(initialize) console.log(await store.initialize()); else await store.read();
  const saved=await worker(store,login);
  await mkdir(new URL('./runtime/',import.meta.url),{recursive:true});
  await writeFile(configPath,JSON.stringify({repo},null,2)+'\n');
  const server=fileURLToPath(new URL('./server.mjs',import.meta.url));
  const name=serverName(repo);
  for(const line of await register(run,clients,{name,repo,node:process.execPath,server,allowedTools})) console.log(line);
  console.log(JSON.stringify({repo,login,workerAgentId:saved.agentId,server,mcpName:clients.length?name:null,mcpClients:clients},null,2));
  console.log('\n'+setupNextSteps(clients));
}
