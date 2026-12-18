import {createHash} from 'node:crypto';
import {readdir} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {validateWorker} from './config.mjs';
import {connectionExchange} from './connection-exchange.mjs';
import {contactReader} from './contacts.mjs';
import {accessDiagnostic, GitHubStore} from './github.mjs';
import {connectionInvitation, parseInvitation} from './invitations.mjs';
import {acquireListener, listenerOwner} from './listener-state.mjs';
import {parseNativeOptions, validateNativeConfig} from './native-config.mjs';
import {providerAvailability} from './native-provider.mjs';
import {allowsWake, nativeSummary, readNative} from './native-wake.mjs';
import {matchesVerification} from './verify-connection.mjs';
import {localRecord, saveNew, withWorkerLock} from './worker-state.mjs';

const runtime = fileURLToPath(new URL('./runtime/', import.meta.url));
const usage = 'Preview with node wake.mjs plan --invite LOCATOR --provider PROVIDER [--reply]. Repeat those options with configure and --confirm CODE.';
const mismatch = 'Check the saved worker, mailbox, account and original invitation. Do not join again.';
const stale = 'Approval expired or the plan changed. Review a new wake plan before configuring.';
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function options(action, args) {
  const string = {type:'string'}, flag = {type:'boolean'};
  try {
    const {values, tokens} = parseArgs({args, tokens:true, options:{
      invite:string, provider:string, reply:flag, 'acknowledge-cursor-access':flag,
      'acknowledge-hermes-access':flag, 'hermes-port':string, confirm:string,
    }});
    if (!values.invite || !['codex','claude','cursor','hermes'].includes(values.provider) ||
        tokens.length !== Object.keys(values).length ||
        (action === 'plan' ? values.confirm !== undefined :
          action !== 'configure' || !/^\d{1,16}\.\d{1,16}\.[a-f0-9]{64}$/.test(values.confirm))) throw Error();
    return values;
  } catch { throw new Error(usage); }
}

async function localWorker(directory, repo, env) {
  if (env.DEAD_DROP_TOOLS !== undefined) throw new Error('Use an unrestricted local setup session for invitation checks.');
  const [config, saved, pending, authorization, journal] = await Promise.all([
    'config.json','mailbox-worker.json','invite-pending.json','native-wake.json','native-wake-state.json',
  ].map(name => localRecord(join(directory, name))));
  if (!!authorization !== !!journal) throw new Error('Incomplete wake records. Inspect the original authorization and journal. Do not reset the turn history.');
  if (authorization) throw new Error('Inspect wake status and retire the existing authorization before making another plan.');
  if (pending || !saved || (config && config.repo !== repo) ||
      (env.AGENT_MAILBOX_REPO && env.AGENT_MAILBOX_REPO !== repo) ||
      (!config && env.AGENT_MAILBOX_REPO !== repo)) throw new Error(mismatch);
  validateWorker(saved, repo, saved.login);
  return saved;
}

// Re-read the pair, linked exchange and both receipts. Never print private
// message bodies or trust a peer-provided provider, command or local setting.
function verifiedPair(state, invite, saved, now) {
  if (![1,2].includes(state?.version)) throw new Error('Check mailbox storage compatibility.');
  let invitation, role;
  try { ({invitation, role} = connectionInvitation(state, invite, {...saved, now})); }
  catch { throw new Error(mismatch); }
  if (invitation.expiresAt <= now) throw new Error('The invitation has expired. Use a current invitation.');
  if (connectionExchange(state.messages, invitation, role, now).status !== 'verified') {
    throw new Error('Finish the linked exchange and both receipts first. Check node connect.mjs --invite LOCATOR.');
  }
  const peerId = role === 'inviter' ? invitation.acceptedBy : invitation.inviterId;
  const question = state.messages.find(m => m.requestId === 'connection-question-' + invitation.id);
  const answer = state.messages.find(m => m.replyTo === question.id);
  return {invitation, peerId, role, question, answer};
}

async function archive(directory) {
  // Retirement changes this generation, invalidating any unexpired previews.
  try { return (await readdir(join(directory, 'native-archive'))).sort(); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return []; }
}

export async function manageConsultation(action, args, {
  directory = runtime, env = process.env, store, now = Date.now, availability = providerAvailability,
} = {}) {
  const flags = options(action, args);
  const {invite, provider, confirm} = flags;
  const {repo} = parseInvitation(invite);
  const issued = confirm ? Number(confirm.split('.')[0]) : now();
  const checkTime = deadline => {
    const time = now();
    if (!Number.isSafeInteger(issued) || !Number.isSafeInteger(time) ||
        issued < 0 || time < issued || time >= deadline) throw new Error(stale);
    return time;
  };
  const reviewEnd = issued + 300000;
  checkTime(reviewEnd);
  store ??= new GitHubStore(repo);
  if (store.repo !== repo) throw new Error(mismatch);
  const saved = await localWorker(directory, repo, env);
  if ((await listenerOwner(directory))?.running) throw new Error('Inspect the running listener before planning a consultation.');

  // The last mailbox snapshot defines the boundary for new arrivals. Do
  // provider discovery first so mail queued while locating a CLI is excluded.
  if (await availability(provider, undefined, env) !== 'available') {
    throw new Error(provider === 'hermes' ? 'Check DEAD_DROP_HERMES_KEY for the dedicated local gateway.' :
      'Provider unavailable. Check npm run hosts and the provider installation in this environment.');
  }
  const review = () => reviewPair({directory, env, store, saved, flags, issued, reviewEnd, checkTime, now});
  if (!confirm) return review();
  return withWorkerLock(directory, async () => {
    const lock = await acquireListener(directory);
    try { return await review(); }
    finally { await lock.release(); }
  });
}

async function reviewPair({directory, env, store, saved, flags, issued, reviewEnd, checkTime, now}) {
  const {invite, provider, confirm} = flags;
  const {repo} = saved;
  let state, revision;
  try {
    validateWorker(saved, repo, await store.verify());
    revision = (await store.probeRevision?.())?.revision;
    ({state} = await store.read(revision));
  } catch (error) {
    throw new Error(accessDiagnostic(error) ?? 'Check the GitHub account and private mailbox access with npm run doctor.');
  }
  const {invitation, peerId, role, question, answer} = verifiedPair(state, invite, saved, checkTime(reviewEnd));
  const evidence = hash([question,answer]);
  const prefix = join(directory,'verification-' + invitation.id + '-');
  const nativeArgs = ['--provider',provider,'--peer',peerId,'--hours','1','--max-turns','1'];
  for (const name of ['reply','acknowledge-cursor-access','acknowledge-hermes-access']) {
    if (flags[name]) nativeArgs.push('--' + name);
  }
  if (flags['hermes-port'] !== undefined) nativeArgs.push('--hermes-port=' + flags['hermes-port']);
  const config = parseNativeOptions(saved, nativeArgs, issued, undefined, env);
  let afterSequence = 0;
  for (const message of state.messages) {
    if (!Number.isSafeInteger(message.sequence) || message.sequence <= afterSequence) {
      throw new Error('Check the mailbox message sequence before enabling a consultation.');
    }
    afterSequence = message.sequence;
  }
  // Allow unrelated mail to arrive after preview, but never authorize from
  // an older snapshot or a replaced tail. Keep message contents private.
  const floor = confirm ? Number(confirm.split('.')[1]) : afterSequence;
  const anchor = state.messages.find(m => m.sequence === floor);
  if (!anchor) throw new Error(stale);

  // Bind approval to this checkout and exact local grant. The confirmation is
  // a stale-preview check, never a credential or a grant on the peer's host.
  async function inspect() {
    if (!await matchesVerification(prefix,role,saved.agentId,question,answer)) {
      throw new Error('The exchange no longer matches the local verification receipts. Inspect both histories.');
    }
    const worker = await localWorker(directory, repo, env);
    if (worker.agentId !== saved.agentId || worker.login !== saved.login) throw new Error(mismatch);
    const history = await archive(directory);
    const book = contactReader(repo, saved.login, directory)(saved.agentId);
    const contact = book?.contacts.find(c => c.peerId === peerId);
    if (!allowsWake(book, {peer:peerId,kind:'question'}, state, now())) {
      throw new Error('Check the local contact. This exact peer needs an active wake grant for questions.');
    }
    const end = Math.min(Date.parse(config.expiresAt), invitation.expiresAt, contact?.expiresAt ?? Infinity);
    const deadline = Math.min(reviewEnd, end);
    const confirmation = issued + '.' + floor + '.' + hash(['consultation-v1',resolve(directory),state.version,
      invitation.digest,invitation.acceptedAt,evidence,anchor.id,config,book?.revision,contact,history,end]);
    if (confirm && confirm !== confirmation) throw new Error(stale);
    return {confirmation, deadline, expiresAt:new Date(end).toISOString(), requiresContacts:!!book, time:checkTime(deadline)};
  }
  const pair = {repo, workerId:saved.agentId, peerId, modelCalled:false, monitoring:false};
  if (!confirm) {
    const {confirmation, deadline, expiresAt, requiresContacts} = await inspect();
    return {status:'preview', ...pair, provider, kinds:config.kinds, maxTurns:config.maxTurns, reply:config.reply,
      timeoutSeconds:config.timeoutSeconds, expiresAt, requiresContacts, confirmBy:new Date(deadline).toISOString(), confirmation,
      ...(provider === 'hermes' && {hermesPort:config.hermesPort}),
      ...(provider === 'cursor' && {access:'Cursor may access local files and profile tools including MCP. Use an isolated profile.'}),
      sharing:'Starting the listener can send the next new direct question to the selected provider.',
      delivery:config.reply ? 'Permit a linked answer and receipt in the private mailbox.' : 'Keep the result local.',
      next:'After local approval use wake.mjs configure with the same options and --confirm CODE. Check and start separately.'};
  }

  const {time, expiresAt, requiresContacts} = await inspect();
  const grant = validateNativeConfig({...config, startsAt:new Date(time).toISOString(), expiresAt,
    consultation:{afterSequence, requiresContacts}}, saved);
  await saveNew(join(directory, 'native-wake.json'), grant, {async beforePublish() {
    // A large segmented read may take long enough for a new question to land.
    // Refuse a mixed boundary instead of dispatching from the older snapshot.
    if (revision !== undefined) {
      let current;
      try { current = (await store.probeRevision()).revision; }
      catch { throw new Error('Cannot verify the mailbox revision. Check access and retry before confirmBy.'); }
      if (current !== revision) throw new Error('Mail arrived or the mailbox changed. Retry the same configuration before confirmBy.');
    }
    await inspect();
  }});
  const record = await readNative(directory, saved, {initialize:true});
  return {...pair, ...nativeSummary(record, now()), next:'Run node wake.mjs check before node wake.mjs start.'};
}
