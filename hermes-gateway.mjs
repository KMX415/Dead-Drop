import { createHash, randomUUID } from 'node:crypto';
import { request } from 'node:http';

const errors = {
  ACCESS: 'Confirm a dedicated, tool-free local Hermes gateway before enabling wake-ups.',
  AUTH: 'Check DEAD_DROP_HERMES_KEY against the approved gateway and its API_SERVER_KEY.',
  UNAVAILABLE: 'Check the local Hermes gateway, its port and API server configuration.',
  TOOL: 'Disable tools, MCP and plugins on the dedicated Hermes profile before using it.',
  SESSION: 'Check the dedicated Hermes session and its history before resuming.',
  OUTPUT: 'Hermes returned an incomplete or unexpected result.',
  TIMEOUT: 'Hermes timed out. Inspect the gateway before retrying.',
  ABORTED: 'Hermes request cancelled.',
};
function failure(reason) {
  return Object.assign(new Error(errors[reason]), {code:'PROVIDER_' + reason});
}

// Bind approval to a specific local gateway credential without storing the bearer token.
export function gatewayFingerprint(env) {
  const key = env.DEAD_DROP_HERMES_KEY;
  if (typeof key === 'string' && /^[!-~]{32,512}$/.test(key)) {
    return createHash('sha256').update(key).digest('hex');
  }
}

function exchange(port, path, headers, signal, body) {
  // A literal IPv4 loopback address, fixed routes, no shared proxy agent or redirects.
  return new Promise((resolve, reject) => {
    const req = request({hostname:'127.0.0.1', port, path, agent:false, signal,
      method:body ? 'POST' : 'GET', headers}, async res => {
      if (res.statusCode !== 200) {
        res.destroy();
        return reject(failure([401,403].includes(res.statusCode) ? 'AUTH' : 'UNAVAILABLE'));
      }
      const chunks = [];
      let size = 0;
      try {
        if (!/^application\/json(?:;|$)/i.test(res.headers['content-type'])) throw failure('OUTPUT');
        for await (const chunk of res) {
          size += chunk.length;
          if (size > 1_000_000) throw failure('OUTPUT');
          chunks.push(chunk);
        }
        const text = new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks));
        resolve({data:JSON.parse(text), headers:res.headers});
      } catch {
        res.destroy();
        reject(failure('OUTPUT'));
      }
    });
    req.on('error', () => reject(failure('UNAVAILABLE')));
    req.end(body);
  });
}

function credentials(config, env) {
  const port = config?.hermesPort;
  if (config?.provider !== 'hermes' || config.acknowledgeHermesAccess !== true ||
      !Number.isInteger(port) || port < 1024 || port > 65535) throw failure('ACCESS');
  const hash = gatewayFingerprint(env);
  if (!hash || hash !== config.hermesKeyHash) throw failure('AUTH');
  return {port, auth:{Authorization:'Bearer ' + env.DEAD_DROP_HERMES_KEY}};
}

export async function checkGateway(config, env, signal = AbortSignal.timeout(10000)) {
  const {port, auth} = credentials(config,env);
  // Prove authentication is required before disclosing the key or any peer data.
  try {
    await exchange(port,'/v1/toolsets',{},signal);
    throw failure('ACCESS');
  } catch (error) {
    if (error.code !== 'PROVIDER_AUTH') throw error;
  }
  // This inventory excludes some integrations, including default MCP servers.
  // Also require independent approval of a dedicated profile.
  const {data} = await exchange(port,'/v1/toolsets',auth,signal);
  if (data?.object !== 'list' || data.platform !== 'api_server' ||
      !Array.isArray(data.data) || !data.data.length ||
      data.data.some(row => row?.enabled !== false)) throw failure('TOOL');
}

export async function invokeGateway({config, env, sessionId, messageCount, prompt, timeoutMs, signal, beforeDispatch}) {
  const {port, auth} = credentials(config,env);
  const key = env.DEAD_DROP_HERMES_KEY;
  const deadline = AbortSignal.timeout(timeoutMs);
  const abort = signal ? AbortSignal.any([signal,deadline]) : deadline;
  const id = sessionId ?? randomUUID();
  const get = async path => (await exchange(port,path,auth,abort)).data;
  const checkSession = async () => {
    const info = await get('/api/sessions/' + id);
    const s = info?.session;
    if (info?.object !== 'hermes.session' || s?.id !== id || !Number.isSafeInteger(s.message_count) ||
        s.message_count < 2 || s.archived || s.parent_session_id) throw failure('SESSION');
    if (s.tool_call_count !== 0) throw failure('TOOL');
    return s.message_count;
  };
  try {
    await checkGateway(config,env,abort);
    if (sessionId && await checkSession() !== messageCount) throw failure('SESSION');
    abort.throwIfAborted();
    await beforeDispatch?.();
    abort.throwIfAborted();
    const {headers, data} = await exchange(port, '/v1/chat/completions', {
      ...auth, 'Content-Type':'application/json', 'X-Hermes-Session-Id':id,
      'Idempotency-Key':randomUUID(),
    },abort,JSON.stringify({model:'hermes-agent',stream:false,messages:[{role:'user',content:prompt}]}));
    if (headers['x-hermes-session-id'] !== id) throw failure('SESSION');
    const choice = data?.choices?.[0];
    const answer = choice?.message;
    if (answer?.tool_calls?.length || answer?.function_call) throw failure('TOOL');
    if (data?.object !== 'chat.completion' || !Array.isArray(data.choices) || data.choices.length !== 1 ||
        data.error || headers['x-hermes-error'] || data.hermes?.failed || data.hermes?.partial ||
        data.hermes?.error || data.hermes?.error_code || data.hermes?.completed === false ||
        choice?.finish_reason !== 'stop' || answer?.role !== 'assistant' ||
        typeof answer.content !== 'string' || !answer.content.trim() || answer.content.includes(key)) throw failure('OUTPUT');
    const count = await checkSession();
    // The first exchange can include one system message. Never adopt a
    // transcript that grew outside this worker's recorded turns.
    if (sessionId ? count !== messageCount + 2 : count > 3) throw failure('SESSION');
    return {sessionId:id, messageCount:count, text:answer.content.trim()};
  } catch (error) {
    if (signal?.aborted) throw failure('ABORTED');
    if (deadline.aborted) throw failure('TIMEOUT');
    if (error?.code?.startsWith('PROVIDER_')) throw error;
    throw failure('UNAVAILABLE');
  }
}
