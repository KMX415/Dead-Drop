import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {digest,requireThat} from './execution-plan.mjs';

const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

// Save only identifiers and fingerprints. The mailbox gets the commitment,
// never the local nonce. A pickup alone (including a legacy one) is not proof
// that an earlier process stopped before calling the provider.
export function preparePickup(binding,turn,by,at) {
  const {id,key,evidence} = turn;
  const intent = {id,key,nonce:randomUUID(),evidence:{...evidence,pickup:{id:randomUUID(),by,at}}};
  return {...intent,proof:digest([binding,intent])};
}

export function validPreparation(journal,config) {
  if (journal.prepared === undefined) return true;
  if (!config.evidence || journal.turns.length || !journal.prepared) return false;
  const {id,key,nonce,evidence,proof} = journal.prepared;
  const {binding,question,deadline,pickupBy,pickup} = evidence ?? {};
  const {id:token,by,at} = pickup ?? {};
  return uuid(id) && hash(key) && uuid(nonce) && hash(binding) && hash(question) &&
    uuid(token) && by === config.agentId && Number.isSafeInteger(at) &&
    at >= Date.parse(config.startsAt) && at < Date.parse(config.expiresAt) &&
    Number.isSafeInteger(deadline) && Number.isSafeInteger(pickupBy) && at < pickupBy && pickupBy <= deadline &&
    same(evidence,{binding,question,deadline,pickupBy,pickup:{id:token,by,at}}) &&
    same(journal.prepared,{id,key,nonce,evidence,proof}) &&
    proof === digest([journal.binding,{id,key,nonce,evidence}]);
}

// A different token AND a different commitment identify a competing
// reservation. A partial match could be damage to our own receipt.
export function anotherPickup(q,intent) {
  return uuid(q?.evidencePickup?.id) && q.evidencePickup.id !== intent.evidence.pickup.id &&
    q.evidenceDispatch?.prepared !== intent.proof;
}

export function checkUnlaunched(q,intent) {
  if (!same(q?.evidencePickup,intent.evidence.pickup) || !same(q?.evidenceDispatch,{prepared:intent.proof})) {
    const message = 'Cannot confirm an unlaunched pickup. Inspect the expert journal and provider. No automatic replay.';
    throw Object.assign(new Error(message),{providerHint:message});
  }
}

// Read the current head, not a historical receipt. GitHub can briefly serve
// the unchanged pre-write head even after a successful or uncertain write.
async function readBack(store,sha,retry,now,deadline) {
  let observed = await store.read();
  const previous = sha?.head ?? sha;
  for (const delay of [200,400,800]) {
    if (!retry || previous == null || (observed.sha?.head ?? observed.sha) !== previous || now() >= deadline) break;
    await new Promise(resolve=>setTimeout(resolve,delay));
    observed = await store.read();
  }
  return observed;
}

// Both pickup and dispatch compete on the mailbox revision. Two hosts with
// identical copies of a prepared journal still draw distinct launch IDs.
export async function reserveEvidence(store,turn,intent,now,guard) {
  const {evidence,proof} = intent;
  const {pickup,pickupBy,deadline} = evidence;
  // Carry the verified head into the next conditional write. Reading the
  // branch again here can regress to a pre-pickup snapshot on GitHub.
  let current = await store.read();
  for (const launch of [undefined,randomUUID()]) {
    const dispatch = launch ? {prepared:proof,launch} : {prepared:proof};
    const reserved = {...turn,evidence:{...evidence,dispatch}};
    for (let attempt = 0; ; attempt++) {
      const {state,sha} = current;
      const q = state.messages.find(m => m.id === turn.id);
      requireThat(q,'The original evidence question is missing.');
      if (launch || q.evidencePickup !== undefined) {
        if (!launch && anotherPickup(q,intent)) return 'lost';
        checkUnlaunched(q,intent);
        if (!launch) break;
      } else {
        requireThat(q.evidenceDispatch === undefined,'Unexpected dispatch without a pickup.');
        if (q.evidenceClosed !== undefined) return 'lost';
        if (now() >= pickupBy) return 'expired';
        q.evidencePickup = {...pickup};
      }
      q.evidenceDispatch = {...dispatch};
      const expired = new Error('The evidence window closed.');
      const beforeWrite = async () => {
        await guard(state,reserved);
        if (now() >= (launch ? deadline : pickupBy)) throw expired;
      };
      let failure, written;
      try {
        await beforeWrite();
        written = await store.write(state,sha,{beforeWrite});
      } catch (error) { failure = error; }
      current = await readBack(store,sha,written?.head || failure?.uncertain,now,deadline);
      const latest = current.state;
      const original = latest.messages.find(m => m.id === turn.id);
      if (same(original?.evidencePickup,pickup) && same(original.evidenceDispatch,dispatch)) {
        await guard(latest,reserved);
        if (launch) turn.evidence = reserved.evidence;
        break;
      }
      if (!launch && (anotherPickup(original,intent) || (original?.evidenceClosed && !original.evidencePickup))) return 'lost';
      if (launch || original?.evidencePickup !== undefined || original?.evidenceDispatch !== undefined) {
        checkUnlaunched(original,intent);
      } else if (failure === expired) return 'expired';
      if (![409,422].includes(failure?.status) || attempt===4)
        throw failure ?? new Error('Could not verify the committed evidence reservation.');
    }
  }
  return 'launched';
}
