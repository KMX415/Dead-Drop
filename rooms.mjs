import { randomUUID } from 'node:crypto';
import { bindRoomWorkload, boundedText } from './coordination.mjs';
import { bindRoomDirectory } from './directory.mjs';
import { lessonIds as checkedLessonIds } from './lessons.mjs';

// Room content never goes in the default inbox or task queue. Earlier clients
// can still round-trip the entire snapshot without seeing new work to act on.
const collections = ['messages','tasks','checkpoints','reviewCycles','handoffs'];
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
export function validateRoomId(id) {
  if (typeof id !== 'string' || !uuid.test(id)) throw new Error('Invalid room_id');
  return id;
}

function registry(state) {
  if (state.rooms === undefined) return [];
  if (!Array.isArray(state.rooms) || state.rooms.length > 100 ||
      new Set(state.rooms.map(r => validateRoomId(r?.id))).size !== state.rooms.length) {
    throw new Error('Invalid or ambiguous room registry');
  }
  return state.rooms;
}

function worker(state, id, login) {
  const record = typeof id === 'string' && Object.hasOwn(state.agents, id) && state.agents[id];
  if (!record || record.id !== id || typeof record.owner !== 'string' || !/^[\w-]+$/.test(record.owner) ||
      !id.startsWith(record.owner + '/') || !uuid.test(id.slice(record.owner.length + 1)) ||
      (login !== undefined && login !== record.owner)) {
    throw new Error('Room requires exact registered worker identities');
  }
  return record;
}

function view(room) {
  const {id,title,objective,completion,participantIds,createdBy,createdAt,updatedAt,status,revision} = room;
  return {id,title,objective,completion,participantIds:[...participantIds],createdBy,createdAt,updatedAt,status,revision,
    ...(status === 'closed' && {summary:room.summary, closedAt:room.closedAt})};
}

function findRoom(state, {roomId,agentId,login,requireOpen}) {
  validateRoomId(roomId);
  if (!login) throw new Error('Room requires an authenticated worker');
  worker(state,agentId,login);
  const room = registry(state).find(r => r.id === roomId);
  if (!room || !Array.isArray(room.participantIds) || !room.participantIds.includes(agentId)) {
    throw new Error('Room unavailable to this worker. Check the room ID and membership.');
  }
  const members = new Set(room.participantIds);
  if (members.size !== room.participantIds.length || members.size < 2 || members.size > 21 ||
      !members.has(room.createdBy) || !['open','closed'].includes(room.status) ||
      !Number.isSafeInteger(room.revision) || room.revision < 1 ||
      !collections.every(key => Array.isArray(room[key]))) {
    throw new Error('Invalid room record');
  }
  for (const id of members) worker(state,id);
  if (requireOpen && room.status !== 'open') throw new Error('Room is closed');
  return room;
}

export async function createRoom({agent_id,title,objective,completion,participant_ids,request_id}) {
  title = boundedText(title,'title',200);
  objective = boundedText(objective,'objective',2000);
  completion = boundedText(completion,'completion',2000);
  request_id = boundedText(request_id,'request_id',120);
  if (!Array.isArray(participant_ids) || !participant_ids.length || participant_ids.length > 20 ||
      new Set(participant_ids).size !== participant_ids.length ||
      participant_ids.some(id => typeof id !== 'string' || id.length > 150) ||
      participant_ids.every(id => id === agent_id)) {
    throw new Error('Specify 1 to 20 distinct participant_ids, including at least one peer');
  }
  const participantIds = [agent_id,...participant_ids.filter(id => id !== agent_id).sort()];
  const id = randomUUID();
  return this.change(state => {
    this.actor(state,agent_id);
    for (const member of participantIds) worker(state,member);
    const rooms = registry(state);
    const old = rooms.find(r => r.createdBy === agent_id && r.requestId === request_id);
    if (old) {
      if (old.title !== title || old.objective !== objective || old.completion !== completion ||
          JSON.stringify(old.participantIds) !== JSON.stringify(participantIds)) {
        throw new Error('request_id already used for different content');
      }
      return view(old);
    }
    if (rooms.length >= 100) throw new Error('Room registry full');
    const now = this.now();
    const room = {id,title,objective,completion,participantIds,createdBy:agent_id,requestId:request_id,
      createdAt:now,updatedAt:now,status:'open',revision:1,
      messages:[],tasks:[],checkpoints:[],reviewCycles:[],handoffs:[]};
    (state.rooms ??= []).push(room);
    return view(room);
  });
}

export async function listRooms({agent_id,status,after = 0,limit = 30}) {
  if (status !== undefined && !['open','closed'].includes(status)) throw new Error('Invalid room status');
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new Error('Invalid room pagination');
  }
  const {state} = await this.store.read();
  this.actor(state,agent_id);
  worker(state,agent_id,this.login);
  const visible = registry(state).filter(room => Array.isArray(room.participantIds) &&
    room.participantIds.includes(agent_id) && (!status || status === room.status));
  const rooms = visible.slice(after,after + limit).map(view);
  const nextAfter = after + rooms.length;
  return {rooms,hasMore:nextAfter < visible.length,nextAfter};
}

export async function closeRoom({agent_id,room_id,expected_revision,summary,request_id}) {
  request_id = boundedText(request_id,'request_id',120);
  summary = boundedText(summary,'summary',2000);
  if (!Number.isSafeInteger(expected_revision) || expected_revision < 1) throw new Error('Invalid expected_revision');
  return this.change(state => {
    const room = findRoom(state,{roomId:room_id,agentId:agent_id,login:this.login});
    if (room.createdBy !== agent_id) throw new Error('Only the room creator can close it');
    if (room.closeRequestId === request_id) {
      if (room.summary !== summary || room.revision !== expected_revision + 1 || room.status !== 'closed') {
        throw new Error('request_id already used for different content');
      }
      return view(room);
    }
    if (room.status !== 'open') throw new Error('Room is closed');
    if (room.revision !== expected_revision) throw new Error('Room revision changed. Read list_rooms before closing.');
    if (room.tasks.some(task => !['completed','cancelled'].includes(task?.status))) {
      throw new Error('Resolve open tasks before closing this room');
    }
    const now = this.now();
    Object.assign(room,{status:'closed',closedAt:now,updatedAt:now,revision:room.revision+1,summary,closeRequestId:request_id});
    return view(room);
  });
}

function contents(record) {
  return Object.fromEntries(collections.map(key => [key,record[key]]));
}

// Expose only lessons pinned to room tasks or requested for the current task
// creation. Keep the fields needed to verify skillDigest, without global use reports.
function pinnedSkills(state, room, lessonIds) {
  const ids = new Set(checkedLessonIds(lessonIds));
  for (const task of room.tasks) for (const pin of task.lessons ?? []) ids.add(pin.id);
  if (!ids.size) return [];
  const fields = ['id','name','title','description','whenToUse','steps','validation','limitations','tags',
    'evidence','sourceTaskId','supersedesId','version','createdBy','status','revision','digest'];
  const matches = (state.skills ?? []).filter(skill => ids.has(skill.id));
  if (new Set(matches.map(skill => skill.id)).size !== matches.length) throw new Error('Ambiguous room lesson');
  return matches.map(skill => ({...Object.fromEntries(fields.map(key => [key,skill[key]])),uses:[]}));
}

export function projectRoom(state, {roomId,agentId,login,requireOpen=false,lessonIds=[]}) {
  const room = findRoom(state,{roomId,agentId,login,requireOpen});
  const agents = room.participantIds.map(id => {
    const {owner,profile,health,seenAt} = state.agents[id];
    return [id,{id,owner,profile,health,seenAt}];
  });
  const workerRuns = (state.workerRuns ?? []).filter(run => run.agentId === agentId)
    .map(({id,agentId,status,leaseUntil,revision}) => ({id,agentId,status,leaseUntil,revision}));
  const projected = structuredClone({
    version:state.version, room:view(room), ...contents(room),
    agents:Object.fromEntries(agents), claims:state.claims, workerRuns,
    skills:pinnedSkills(state,room,lessonIds),
  });
  bindRoomWorkload(projected,state,room,agentId);
  bindRoomDirectory(projected,state,room,agentId);
  return projected;
}

// Pair a projected object with its exact underlying CAS snapshot. No root data
// or sibling room is serialized into the projection. A 409/422 retry reads
// and authorizes a fresh view, including any closure or worker changes.
export function roomStore(store, {roomId,agentId,login,requireOpen=false,lessonIds=[],now=Date.now}) {
  const scope = {roomId:validateRoomId(roomId),agentId,login,requireOpen,lessonIds:[...checkedLessonIds(lessonIds)]};
  const snapshots = new WeakMap();
  return {
    repo:store.repo,
    verify:() => store.verify(),
    probeRevision:() => store.probeRevision(),
    async read(revision) {
      const snapshot = await store.read(revision);
      const state = projectRoom(snapshot.state,scope);
      snapshots.set(state,snapshot);
      return {state,sha:snapshot.sha};
    },
    async write(state,sha,options) {
      const snapshot = snapshots.get(state);
      if (!snapshot || snapshot.sha !== sha || state.room?.id !== roomId) throw new Error('Mismatched room snapshot');
      snapshots.delete(state);
      const root = snapshot.state;
      const room = findRoom(root,scope);
      if (!collections.every(key => Array.isArray(state[key]))) throw new Error('Invalid room collections');
      const data = contents(state);
      if (JSON.stringify(data) === JSON.stringify(contents(room))) return;
      if (room.status !== 'open') throw new Error('Room is closed');
      const changed = {...room,...structuredClone(data),revision:room.revision+1,updatedAt:now()};
      const rooms = root.rooms.map(entry => entry === room ? changed : entry);
      return store.write({...root,rooms},sha,options);
    },
  };
}
